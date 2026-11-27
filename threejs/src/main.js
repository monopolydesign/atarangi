import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import earcut from 'earcut'
import {
  EffectComposer, RenderPass, EffectPass, NormalPass, Effect, BlendFunction,
  ToneMappingEffect, ToneMappingMode, SMAAEffect, SMAAPreset, BloomEffect,
} from 'postprocessing'
import {
  AerialPerspectiveEffect, PrecomputedTexturesGenerator, SunDirectionalLight, SkyLightProbe,
  SkyMaterial, getSunDirectionECEF, getMoonDirectionECEF,
} from '@takram/three-atmosphere'
import { CloudsEffect, CLOUD_SHAPE_TEXTURE_SIZE, CLOUD_SHAPE_DETAIL_TEXTURE_SIZE } from '@takram/three-clouds'
import { Ellipsoid, Geodetic, DataTextureLoader, parseUint8Array, STBNLoader, DEFAULT_STBN_URL } from '@takram/three-geospatial'
import {
  DEG, net, nzToUtc, nzToday, hm, tzName, solar, sunDay, getTile, sampleTile, tileReady, groundAt,
  imageryCanvas, buildingTile, inPoly, ringArea, mercX, mercY, tileLon, tileLat,
} from './linz.js'

const $ = (id) => document.getElementById(id)

/* ================= Configuration ================= */
const SUMMIT = { lat: -41.29606, lon: 174.79440, h: 196 } // Mt Victoria / Matairangi lookout
const CLOUD_ASSETS = 'https://cdn.jsdelivr.net/npm/@takram/three-clouds@0.7.6/assets/'
const QUALITY = {
  high: { dpr: 2, segA: 128, shadow: 4096, clouds: 'high', msaa: 4, imgBoost: 1 },
  balanced: { dpr: 1.5, segA: 96, shadow: 4096, clouds: 'medium', msaa: 0, imgBoost: 1 },
  battery: { dpr: 1, segA: 64, shadow: 2048, clouds: 'low', msaa: 0, imgBoost: 0 },
}
let qName = 'balanced'
try { qName = localStorage.getItem('atarangi.three.quality') || 'balanced' } catch (e) {}
const autoQ = matchMedia('(pointer: coarse)').matches ? 'battery' : (navigator.hardwareConcurrency >= 8 ? 'high' : 'balanced')
const qParam = new URLSearchParams(location.search).get('q')
if (qParam && QUALITY[qParam]) qName = qParam
const Q = QUALITY[qName === 'auto' ? autoQ : qName] || QUALITY.balanced

/* ================= Local frame: X east, Y up, Z south, metres from the summit ================= */
const R_E = 6371008.8, cosLat0 = Math.cos(SUMMIT.lat * DEG)
function toLocal(lon, lat, h, out = new THREE.Vector3()) {
  const e = (lon - SUMMIT.lon) * DEG * R_E * cosLat0, n = (lat - SUMMIT.lat) * DEG * R_E
  return out.set(e, h - (e * e + n * n) / (2 * R_E), -n) // Earth curvature drop keeps the far horizon honest
}
const toLonLat = (x, z) => [SUMMIT.lon + x / (R_E * cosLat0) / DEG, SUMMIT.lat - z / R_E / DEG]
const originECEF = new Geodetic(SUMMIT.lon * DEG, SUMMIT.lat * DEG, 0).toECEF()
const worldToECEF = new THREE.Matrix4()
{
  const e = new THREE.Vector3(), n = new THREE.Vector3(), u = new THREE.Vector3()
  Ellipsoid.WGS84.getEastNorthUpVectors(originECEF, e, n, u)
  worldToECEF.makeBasis(e, u, n.clone().negate()).setPosition(originECEF)
}
const ecefToWorldRot = new THREE.Matrix3().setFromMatrix4(worldToECEF).transpose()

/* ================= Renderer, scene, camera ================= */
const canvas = $('scene')
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, depth: false, stencil: false, logarithmicDepthBuffer: true, powerPreference: 'high-performance' })
renderer.setPixelRatio(Math.min(devicePixelRatio, Q.dpr))
renderer.setSize(innerWidth, innerHeight)
renderer.shadowMap.enabled = true
renderer.shadowMap.type = THREE.PCFShadowMap
renderer.shadowMap.autoUpdate = false
const scene = new THREE.Scene()
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 1, 2e6)
const BLD_LAYER = 5, MASK_LAYER = 11
camera.layers.enable(BLD_LAYER)
const controls = new OrbitControls(camera, canvas)
controls.enableDamping = true
controls.dampingFactor = 0.08
controls.minDistance = 20
controls.maxDistance = 40000
controls.maxPolarAngle = 89 * DEG
controls.zoomToCursor = true

/* ================= Atmosphere: precomputed textures, sun and sky ================= */
const generator = new PrecomputedTexturesGenerator(renderer)
const atmos = generator.textures
const sunECEF = new THREE.Vector3(), moonECEF = new THREE.Vector3(), sunWorld = new THREE.Vector3()

// Sun: lights the water (light-source lighting) and owns the near shadow map (terrain + buildings).
const sunLight = new SunDirectionalLight({ distance: 6000 })
sunLight.transmittanceTexture = atmos.transmittanceTexture
sunLight.worldToECEFMatrix.copy(worldToECEF)
sunLight.castShadow = true
sunLight.shadow.mapSize.set(Q.shadow, Q.shadow)
sunLight.shadow.bias = -0.00004 // depth units over ~8 km ≈ 0.3 m
sunLight.shadow.normalBias = 1.2
sunLight.shadow.radius = 2
sunLight.shadow.camera.layers.enable(BLD_LAYER)
sunLight.target.position.set(0, 0, 0)
scene.add(sunLight, sunLight.target)
// Far shadow light: zero intensity, terrain-only caster for hills further out (long sunset shadows).
const farLight = new THREE.DirectionalLight(0xffffff, 0)
farLight.castShadow = true
farLight.shadow.mapSize.set(Q.shadow, Q.shadow)
farLight.shadow.bias = -0.00005
farLight.shadow.normalBias = 4
farLight.shadow.radius = 1.5
farLight.shadow.camera.layers.enable(6) // any non-default layer makes three use this camera's layers: terrain only
scene.add(farLight, farLight.target)
const skyLight = new SkyLightProbe()
skyLight.irradianceTexture = atmos.irradianceTexture
skyLight.worldToECEFMatrix.copy(worldToECEF)
skyLight.position.set(0, 200, 0)
scene.add(skyLight)

// Sky environment for water reflections: render the sky into a cube map, prefilter with PMREM.
const envScene = new THREE.Scene()
const skyMat = new SkyMaterial()
Object.assign(skyMat, atmos)
skyMat.worldToECEFMatrix.copy(worldToECEF)
skyMat.sun = false // the sun glint comes from the directional light; a disc here doubles it
skyMat.moon = false // a near-point moon in the reflection map sparkles as single hot pixels at night
const skyMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), skyMat)
skyMesh.frustumCulled = false
envScene.add(skyMesh)
const cubeRT = new THREE.WebGLCubeRenderTarget(128, { type: THREE.HalfFloatType })
const cubeCam = new THREE.CubeCamera(1, 10, cubeRT)
cubeCam.position.set(0, 30, 0)
const pmrem = new THREE.PMREMGenerator(renderer)
let envRT = null, envDirty = true
function updateEnv() {
  cubeCam.update(renderer, envScene)
  const next = pmrem.fromCubemap(cubeRT.texture, envRT || undefined)
  envRT = next
  water.material.envMap = next.texture
  envDirty = false
}

/* ================= Materials ================= */
// Land and roofs are "albedo + sun visibility": RGB = surface albedo, A = shadow-map visibility.
// AerialPerspectiveEffect does the physically based sun/sky lighting in post and is patched below
// to multiply the sun term by A, so terrain and buildings cast shadows inside its lighting model.
const SHADOW_OUT = `#include <dithering_fragment>
  gl_FragColor = vec4(diffuseColor.rgb, getShadowMask());`
function albedoMaterial(opts, extra) {
  const m = new THREE.MeshLambertMaterial(opts)
  m.onBeforeCompile = (s) => {
    s.fragmentShader = s.fragmentShader
      .replace('#include <shadowmap_pars_fragment>', '#include <shadowmap_pars_fragment>\n#include <shadowmask_pars_fragment>')
      .replace('#include <dithering_fragment>', SHADOW_OUT)
    if (extra) extra(s)
  }
  m.customProgramCacheKey = () => (extra ? 'walls' : 'land') + (opts.map ? 'm' : '')
  return m
}
const placeholderTex = new THREE.DataTexture(new Uint8Array([93, 100, 80, 255]), 1, 1)
placeholderTex.colorSpace = THREE.SRGBColorSpace
placeholderTex.needsUpdate = true
// Walls: vertex colour + procedural floors/windows + contact darkening. facade = (along, up, height).
const wallMaterial = albedoMaterial({ vertexColors: true }, (s) => {
  s.vertexShader = s.vertexShader
    .replace('#include <common>', '#include <common>\nattribute vec3 facade;\nvarying vec3 vFacade;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvFacade = facade;')
  s.fragmentShader = s.fragmentShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vFacade;')
    .replace('#include <color_fragment>', `#include <color_fragment>
      {
        float H = vFacade.z, tall = step(9.0, H);
        float fl = mix(2.9, 3.4, tall), bay = mix(3.6, 2.6, tall);
        vec2 c = vec2(fract(vFacade.x / bay), fract(vFacade.y / fl));
        float w = step(mix(0.3, 0.12, tall), c.x) * step(c.x, mix(0.7, 0.88, tall)) * step(0.32, c.y) * step(c.y, mix(0.78, 0.9, tall));
        w *= step(0.8, vFacade.y) * step(vFacade.y, H - 0.6);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.03, 0.04, 0.05), w * mix(0.55, 0.85, tall));
        diffuseColor.rgb *= mix(0.55, 1.0, smoothstep(0.0, 2.2, vFacade.y)) * mix(0.82, 1.0, smoothstep(0.0, 0.5, H - vFacade.y));
      }`)
})

// Water: analytic ripples evaluated per pixel in world space. Each wave fades out once it is smaller than
// the pixel footprint, and the lost detail is handed to roughness instead, so distant water turns into a
// soft sheen rather than aliasing into streaks (no tiled texture, no mip-level seams).
const waterTime = { value: 0 }
const water = (() => {
  const g = new THREE.PlaneGeometry(90000, 90000, 180, 180)
  g.rotateX(-Math.PI / 2)
  const p = g.attributes.position
  for (let i = 0; i < p.count; i++) { const x = p.getX(i), z = p.getZ(i); p.setY(i, 0.35 - (x * x + z * z) / (2 * R_E)) }
  g.computeVertexNormals()
  const m = new THREE.MeshPhysicalMaterial({ color: 0x0b1e24, roughness: 0.06, metalness: 0, ior: 1.333, envMapIntensity: 1 })
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = waterTime
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWPos;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;')
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vWPos;
        uniform float uTime;`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
      {
        float fp = max(length(fwidth(vWPos.xz)), 1e-3); // metres per pixel
        // slow domain warp breaks the lattice that a handful of sines otherwise forms
        vec2 P = vWPos.xz + vec2(7.0 * sin(vWPos.z * 0.021 + uTime * 0.11) + 3.0 * sin(vWPos.z * 0.067 - uTime * 0.07),
                                 7.0 * cos(vWPos.x * 0.018 - uTime * 0.09) + 3.0 * cos(vWPos.x * 0.059 + uTime * 0.13));
        vec2 slope = vec2(0.0); float lost = 0.0, total = 0.0;
        for (int i = 0; i < 16; i++) {
          float fi = float(i);
          float h1 = fract(sin(fi * 12.9898) * 43758.545), h2 = fract(sin(fi * 78.233) * 24634.634), h3 = fract(sin(fi * 39.425) * 11813.27);
          float lambda = 0.6 * pow(1.27, fi) * (0.8 + 0.4 * h1);      // ~0.6 m … 25 m, irregular spacing
          float ang = -0.45 + (h2 - 0.5) * 2.4;                        // spread around a north-westerly
          vec2 dir = vec2(cos(ang), sin(ang));
          float k = 6.2832 / lambda;
          float w = sqrt(9.81 * k);                                     // deep-water dispersion
          float steep = 0.075 * (0.45 + h3) * mix(1.0, 0.35, fi / 15.0); // long swells gentler than chop
          float vis = 1.0 - smoothstep(0.18, 0.5, fp / lambda);        // fade once under ~3 px per wavelength
          float ph = k * dot(dir, P) - w * uTime + h1 * 6.2832;
          slope += dir * steep * cos(ph) * vis;
          lost += steep * (1.0 - vis); total += steep;
        }
        vec3 nW = normalize(vec3(-slope.x, 1.0, -slope.y));
        normal = normalize((viewMatrix * vec4(nW, 0.0)).xyz);
        roughnessFactor = clamp(mix(roughnessFactor, 0.32, lost / total), 0.04, 1.0);
      }`)
      .replace('#include <dithering_fragment>', '#include <dithering_fragment>\n  gl_FragColor.a = -1.0; // tells the aerial-perspective pass this pixel is already lit')
  }
  m.customProgramCacheKey = () => 'water-v2'
  const mesh = new THREE.Mesh(g, m)
  mesh.receiveShadow = true
  mesh.renderOrder = -1
  return mesh
})()
scene.add(water)

/* ================= Terrain + buildings ================= */
const terrain = new THREE.Group(); scene.add(terrain)
const buildings = new THREE.Group(); scene.add(buildings)
// At a 2–3° sun one shadow texel spans ~45 m of depth, so a sea floor 0.35 m under the water self-shadows it.
const SEABED = -60
const nTiles = { a: 0, aDone: 0, total: 0, done: 0, bld: 0 }
const tmpV = new THREE.Vector3()

function tileTexture(cv) {
  const t = new THREE.CanvasTexture(cv)
  t.colorSpace = THREE.SRGBColorSpace
  t.anisotropy = renderer.capabilities.getMaxAnisotropy()
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping
  return t
}
/** Height grid for a web-mercator tile, optional canopy from DSM − DEM outside building footprints. */
function terrainGeometry(z, x, y, segs, dem, dsm, blds, skirt) {
  const n = segs + 1, grid = n * n, edge = 4 * segs
  const pos = new Float32Array((grid + edge) * 3), uv = new Float32Array((grid + edge) * 2)
  const pad = 2.5 / 111320
  const boxes = blds ? blds.map((b) => [b.bbox[0] - pad / cosLat0, b.bbox[1] - pad, b.bbox[2] + pad / cosLat0, b.bbox[3] + pad, b.rings]) : null
  const inBld = (lo, la) => {
    for (const [w, s, e, nn, rings] of boxes) {
      if (lo < w || lo > e || la < s || la > nn) continue
      if (inPoly(rings, lo, la) || inPoly(rings, lo + pad / cosLat0, la) || inPoly(rings, lo - pad / cosLat0, la) || inPoly(rings, lo, la + pad) || inPoly(rings, lo, la - pad)) return true
    }
    return false
  }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const u = i / segs, v = j / segs, lon = tileLon(x + u, z), lat = tileLat(y + v, z)
    let h = sampleTile(dem, u, v, SEABED)
    if (dsm && boxes) {
      const veg = sampleTile(dsm, u, v) - h
      if (veg > 1.8 && !inBld(lon, lat)) h += Math.min(veg, 45) * 0.92
    }
    toLocal(lon, lat, h, tmpV)
    const k = j * n + i
    pos[k * 3] = tmpV.x; pos[k * 3 + 1] = tmpV.y; pos[k * 3 + 2] = tmpV.z
    uv[k * 2] = u; uv[k * 2 + 1] = 1 - v
  }
  const idx = []
  for (let j = 0; j < segs; j++) for (let i = 0; i < segs; i++) {
    const a = j * n + i, b = a + 1, c = a + n, d = c + 1
    idx.push(a, c, b, b, c, d)
  }
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(pos.subarray(0, grid * 3), 3))
  g.setIndex(idx)
  g.computeVertexNormals()
  const gridNormals = g.attributes.normal.array
  // Skirts: a second copy of the edge loop dropped by `skirt` metres hides cracks between tiles.
  const loop = []
  for (let i = 0; i < segs; i++) loop.push(i)
  for (let j = 0; j < segs; j++) loop.push(j * n + segs)
  for (let i = segs; i > 0; i--) loop.push(segs * n + i)
  for (let j = segs; j > 0; j--) loop.push(j * n)
  const nor = new Float32Array((grid + edge) * 3); nor.set(gridNormals)
  loop.forEach((k, m) => {
    const s = grid + m
    pos[s * 3] = pos[k * 3]; pos[s * 3 + 1] = pos[k * 3 + 1] - skirt; pos[s * 3 + 2] = pos[k * 3 + 2]
    uv[s * 2] = uv[k * 2]; uv[s * 2 + 1] = uv[k * 2 + 1]
    nor[s * 3] = nor[k * 3]; nor[s * 3 + 1] = nor[k * 3 + 1]; nor[s * 3 + 2] = nor[k * 3 + 2]
  })
  for (let m = 0; m < loop.length; m++) {
    const a = loop[m], b = loop[(m + 1) % loop.length], sa = grid + m, sb = grid + (m + 1) % loop.length
    idx.push(a, b, sa, b, sb, sa, a, sa, b, b, sa, sb)
  }
  const out = new THREE.BufferGeometry()
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3))
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2))
  out.setIndex(idx)
  out.computeBoundingSphere()
  return out
}

const WALL_PALETTE = {
  house: ['#e9e4d8', '#f1ede4', '#d8d2c2', '#c9d3d6', '#e6d7b8', '#b9c7b4', '#d9c3b0', '#a8b6c4', '#efe6cf', '#c4b49a'],
  tall: ['#c9c6bf', '#b8b5ae', '#d6d2c8', '#9fa6ab', '#a99f92', '#cfc8b8', '#8e979c'],
}
const hash = (n) => { n = Math.sin(n * 127.1) * 43758.5453; return n - Math.floor(n) }
/** Roofs (imagery-textured, shared with the tile) and walls (vertex colour + facade attribute). */
function buildingGeometries(list, z, x, y) {
  const n2 = 2 ** z, rp = [], ruv = [], ri = [], wp = [], wn = [], wc = [], wf = [], wi = []
  const col = new THREE.Color()
  list.forEach((b, bi) => {
    const rings = b.rings.map((r) => r.map(([lo, la]) => ({ lo, la, p: toLocal(lo, la, 0) })))
    // orient: exterior counter-clockwise in (east, north), holes clockwise
    rings.forEach((r, k) => { const a = ringArea(r.map((q) => [q.p.x, -q.p.z])); if ((k === 0) !== (a > 0)) r.reverse() })
    const top = b.top, base = b.base, H = top - base
    const pal = b.height >= 9 ? WALL_PALETTE.tall : WALL_PALETTE.house
    col.set(pal[Math.floor(hash(bi + b.top * 13.7) * pal.length)]).convertSRGBToLinear()
    if (b.est) col.multiplyScalar(0.96)
    // roof
    const flat = [], holes = [], start = rp.length / 3
    rings.forEach((r, k) => {
      if (k > 0) holes.push(flat.length / 2)
      for (const q of r) {
        flat.push(q.p.x, q.p.z)
        rp.push(q.p.x, top + q.p.y, q.p.z)
        ruv.push(Math.min(1, Math.max(0, mercX(q.lo, n2) - x)), 1 - Math.min(1, Math.max(0, mercY(q.la, n2) - y)))
      }
    })
    const tri = earcut(flat, holes.length ? holes : null, 2)
    for (let t = 0; t < tri.length; t += 3) {
      const a = tri[t], bb = tri[t + 1], c = tri[t + 2]
      const ax = flat[a * 2], az = flat[a * 2 + 1], bx = flat[bb * 2], bz = flat[bb * 2 + 1], cx = flat[c * 2], cz = flat[c * 2 + 1]
      const area = (bx - ax) * (-(cz - az)) - (-(bz - az)) * (cx - ax) // in (east, north)
      if (area >= 0) ri.push(start + a, start + bb, start + c); else ri.push(start + a, start + c, start + bb)
    }
    // walls
    for (const r of rings) {
      let along = hash(bi) * 7
      for (let k = 0; k < r.length; k++) {
        const A = r[k].p, B = r[(k + 1) % r.length].p
        const dx = B.x - A.x, dz = B.z - A.z, len = Math.hypot(dx, dz)
        if (len < 0.05) continue
        // outward normal = right of travel for CCW in (east,north) → world (−dz?, ...) computed directly:
        const nx = -dz / len, nz = dx / len
        const v0 = wp.length / 3, yA = A.y, yB = B.y
        wp.push(A.x, base + yA, A.z, B.x, base + yB, B.z, B.x, top + yB, B.z, A.x, top + yA, A.z)
        for (let q = 0; q < 4; q++) { wn.push(nx, 0, nz); wc.push(col.r, col.g, col.b) }
        wf.push(along, 0, H, along + len, 0, H, along + len, H, H, along, H, H)
        wi.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3)
        along += len
      }
    }
  })
  const roof = new THREE.BufferGeometry()
  roof.setAttribute('position', new THREE.Float32BufferAttribute(rp, 3))
  roof.setAttribute('uv', new THREE.Float32BufferAttribute(ruv, 2))
  roof.setIndex(ri); roof.computeVertexNormals()
  const walls = new THREE.BufferGeometry()
  walls.setAttribute('position', new THREE.Float32BufferAttribute(wp, 3))
  walls.setAttribute('normal', new THREE.Float32BufferAttribute(wn, 3))
  walls.setAttribute('color', new THREE.Float32BufferAttribute(wc, 3))
  walls.setAttribute('facade', new THREE.Float32BufferAttribute(wf, 3))
  walls.setIndex(wi)
  return { roof, walls }
}

/* ---- Level layout: A (z16, buildings + canopy), B (z14), C (z12), nested without overlap ---- */
const f14x = mercX(SUMMIT.lon, 2 ** 14), f14y = mercY(SUMMIT.lat, 2 ** 14)
const ax0 = Math.round(f14x) - 1, ay0 = Math.round(f14y) - 1 // A = 2×2 z14 block around the summit
const cx12 = Math.floor((ax0 + 1) / 4), cy12 = Math.floor((ay0 + 1) / 4) // B = 3×3 z12 block, C = 7×7 z12 ring
const levelA = [], levelB = [], levelC = []
const sumX16 = mercX(SUMMIT.lon, 2 ** 16), sumY16 = mercY(SUMMIT.lat, 2 ** 16)
for (let y = ay0 * 4; y < ay0 * 4 + 8; y++) for (let x = ax0 * 4; x < ax0 * 4 + 8; x++) {
  const d = Math.hypot(x + 0.5 - sumX16, y + 0.5 - sumY16)
  levelA.push({ z: 16, x, y, d, img: 17 + (Q.imgBoost && d < 1.6 ? 1 : 0) - (Q.imgBoost ? 0 : 1) })
}
for (let y = cy12 * 4 - 4; y < cy12 * 4 + 8; y++) for (let x = cx12 * 4 - 4; x < cx12 * 4 + 8; x++) {
  if (x >= ax0 && x < ax0 + 2 && y >= ay0 && y < ay0 + 2) continue
  const ring = Math.max(ax0 - x, x - ax0 - 1, ay0 - y, y - ay0 - 1)
  levelB.push({ z: 14, x, y, d: Math.hypot(x + 0.5 - f14x, y + 0.5 - f14y), img: ring <= 1 ? 15 : 14 })
}
for (let y = cy12 - 3; y <= cy12 + 3; y++) for (let x = cx12 - 3; x <= cx12 + 3; x++) {
  if (Math.abs(x - cx12) <= 1 && Math.abs(y - cy12) <= 1) continue
  levelC.push({ z: 12, x, y, d: Math.hypot(x - cx12, y - cy12), img: Q.imgBoost ? 13 : 12 })
}
for (const L of [levelA, levelB, levelC]) L.sort((a, b) => a.d - b.d)
nTiles.a = levelA.length; nTiles.total = levelA.length + levelB.length + levelC.length
const boundsA = (() => {
  const w = tileLon(ax0 * 4, 16), e = tileLon(ax0 * 4 + 8, 16), n = tileLat(ay0 * 4, 16), s = tileLat(ay0 * 4 + 8, 16)
  const p0 = toLocal(w, n, 0), p1 = toLocal(e, s, 0)
  return { x0: p0.x, x1: p1.x, z0: p0.z, z1: p1.z }
})()
const boundsB = (() => {
  const p0 = toLocal(tileLon(cx12 * 4 - 4, 14), tileLat(cy12 * 4 - 4, 14), 0), p1 = toLocal(tileLon(cx12 * 4 + 8, 14), tileLat(cy12 * 4 + 8, 14), 0)
  return { x0: p0.x, x1: p1.x, z0: p0.z, z1: p1.z }
})()

function addChunk(t, geo, cv) {
  const mat = albedoMaterial({ map: cv ? tileTexture(cv) : placeholderTex })
  const mesh = new THREE.Mesh(geo, mat)
  mesh.castShadow = mesh.receiveShadow = true
  terrain.add(mesh)
  shadowsDirty = true
  return mesh
}
async function loadChunk(t, segs, skirt, withDetail) {
  const demP = getTile('elevation', t.z, t.x, t.y)
  const dsmP = withDetail ? getTile('elevation-dsm', t.z, t.x, t.y) : null
  const bldP = withDetail ? buildingTile(t.x >> 1, t.y >> 1) : null
  const imgP = imageryCanvas(t.z, t.x, t.y, t.img)
  const [dem, dsm, bldAll] = await Promise.all([demP, dsmP, bldP])
  let blds = null
  if (bldAll) {
    const n2 = 2 ** t.z
    blds = bldAll.filter((b) => { const c = b.rings[0][0]; return Math.floor(mercX(c[0], n2)) === t.x && Math.floor(mercY(c[1], n2)) === t.y })
  }
  // canopy mask uses every building of the parent z15 tile so neighbouring footprints are respected
  const geo = terrainGeometry(t.z, t.x, t.y, segs, dem, dsm, bldAll, skirt)
  const mesh = addChunk(t, geo, null)
  let bmesh = null
  if (blds && blds.length && bldOn) {
    const { roof, walls } = buildingGeometries(blds, t.z, t.x, t.y)
    const roofMat = albedoMaterial({ map: placeholderTex })
    const rm = new THREE.Mesh(roof, roofMat), wm = new THREE.Mesh(walls, wallMaterial)
    bmesh = new THREE.Group(); bmesh.add(rm, wm)
    for (const m of [rm, wm]) { m.castShadow = m.receiveShadow = true; m.layers.set(BLD_LAYER) }
    buildings.add(bmesh)
    nTiles.bld += blds.length
  }
  nTiles.done++
  if (t.z === 16) nTiles.aDone++
  updateStatus()
  const cv = await imgP
  const tex = tileTexture(cv)
  mesh.material.map = tex; mesh.material.needsUpdate = true
  if (bmesh) { bmesh.children[0].material.map = tex; bmesh.children[0].material.needsUpdate = true }
}
let bldOn = true
async function loadAll() {
  const jobs = []
  for (const t of levelA) jobs.push(loadChunk(t, Q.segA, 25, true))
  for (const t of levelB) jobs.push(loadChunk(t, 64, 60, false))
  for (const t of levelC) jobs.push(loadChunk(t, 32, 250, false))
  await Promise.allSettled(jobs)
  shadowsDirty = true
  updateStatus()
}

/* ================= Post-processing ================= */
const composer = new EffectComposer(renderer, { frameBufferType: THREE.HalfFloatType, multisampling: Q.msaa })
const renderPass = new RenderPass(scene, camera)
const normalPass = new NormalPass(scene, camera)
normalPass.renderTarget.texture.type = THREE.HalfFloatType // full-precision normals avoid banding in post lighting

const aerial = new AerialPerspectiveEffect(camera, { sky: true, sun: true, moon: true, sunLight: true, skyLight: true, albedoScale: 1 })
Object.assign(aerial, atmos)
aerial.normalBuffer = normalPass.texture
aerial.worldToECEFMatrix.copy(worldToECEF)
{ // let the alpha channel (shadow-map visibility) gate the direct sun term
  let fs = aerial.getFragmentShader()
  const before = fs
  fs = fs.replace(/#ifdef HAS_SHADOW\s*sunIrradiance \*= sunTransmittance;\s*#endif[^\n]*/, 'sunIrradiance *= sunTransmittance;')
    .replace('sunTransmittance = exp(-opticalDepth);', 'sunTransmittance = exp(-opticalDepth) * inputColor.a;')
    .replace('if (!degenerateNormal) {', 'if (!degenerateNormal && inputColor.a > -0.5) {')
    .replace('float sunTransmittance = 1.0;', 'float sunTransmittance = inputColor.a;')
    .replace('outputColor = vec4(radiance, inputColor.a);', /[?&]debug=shadow/.test(location.search) ? 'outputColor = vec4(vec3(inputColor.a) * 0.03, 1.0);' : 'outputColor = vec4(radiance, 1.0);')
  if (fs === before || !fs.includes('* inputColor.a;') || !fs.includes('inputColor.a > -0.5')) console.warn('Ātārangi: aerial perspective shadow patch did not apply')
  aerial.setFragmentShader(fs)
}

class ExposureEffect extends Effect {
  constructor() {
    super('ExposureEffect', 'uniform float exposure;\nuniform float cap;\nvoid mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) { vec3 c = inputColor.rgb; if (any(isnan(c)) || any(isinf(c))) c = vec3(0.0); c = max(c * exposure, 0.0); float l = max(max(c.r, c.g), c.b); c *= min(1.0, cap / max(l, 1e-6)); outputColor = vec4(c, inputColor.a); }',
      { blendFunction: BlendFunction.SRC, uniforms: new Map([['exposure', new THREE.Uniform(10)], ['cap', new THREE.Uniform(1e4)]]) })
  }
}
const exposure = new ExposureEffect()

const clouds = new CloudsEffect(camera)
Object.assign(clouds, atmos)
clouds.worldToECEFMatrix.copy(worldToECEF)
clouds.qualityPreset = Q.clouds
clouds.coverage = 0.34
clouds.localWeatherVelocity.set(0.0006, 0.0002)
clouds.events.addEventListener('change', linkClouds)
function linkClouds() {
  aerial.overlay = cloudsOn ? clouds.atmosphereOverlay : null
  aerial.shadow = cloudsOn ? clouds.atmosphereShadow : null
  aerial.shadowLength = cloudsOn ? clouds.atmosphereShadowLength : null
}
const texLoader = new THREE.TextureLoader()
function loadCloudTex(name) {
  return texLoader.load(CLOUD_ASSETS + name, (t) => {
    t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.NoColorSpace; t.needsUpdate = true
  }, undefined, () => toast('Cloud textures could not load; clouds are off.'))
}
function load3D(name, size) {
  return new DataTextureLoader(THREE.Data3DTexture, parseUint8Array, {
    width: size, height: size, depth: size, format: THREE.RedFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping, wrapR: THREE.RepeatWrapping, colorSpace: THREE.NoColorSpace,
  }).load(CLOUD_ASSETS + name)
}
clouds.localWeatherTexture = loadCloudTex('local_weather.png')
clouds.turbulenceTexture = loadCloudTex('turbulence.png')
clouds.shapeTexture = load3D('shape.bin', CLOUD_SHAPE_TEXTURE_SIZE)
clouds.shapeDetailTexture = load3D('shape_detail.bin', CLOUD_SHAPE_DETAIL_TEXTURE_SIZE)
function noiseSTBN() { // fallback when the blue-noise texture can't be fetched: white noise still converges with TAA
  const d = new Uint8Array(128 * 128 * 64); crypto.getRandomValues(d.subarray(0, 65536))
  for (let i = 65536; i < d.length; i += 65536) crypto.getRandomValues(d.subarray(i, i + 65536))
  const t = new THREE.Data3DTexture(d, 128, 128, 64)
  t.format = THREE.RedFormat; t.minFilter = t.magFilter = THREE.NearestFilter
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping; t.needsUpdate = true
  return t
}
{
  const stbn = new STBNLoader().load(DEFAULT_STBN_URL, undefined, undefined, () => { const t = noiseSTBN(); clouds.stbnTexture = t; aerial.stbnTexture = t })
  clouds.stbnTexture = stbn; aerial.stbnTexture = stbn
}

const bloom = new BloomEffect({ mipmapBlur: true, intensity: 0.32, luminanceThreshold: 1.1, luminanceSmoothing: 0.35, radius: 0.7 })
const toneMap = new ToneMappingEffect({ mode: ToneMappingMode.AGX })
const smaa = new SMAAEffect({ preset: SMAAPreset.HIGH })
let cloudsOn = true
let atmoPass = new EffectPass(camera, clouds, aerial, exposure)
const finishPass = new EffectPass(camera, bloom, toneMap)
const aaPass = new EffectPass(camera, smaa)
aaPass.dithering = true
composer.addPass(renderPass)
composer.addPass(normalPass)
composer.addPass(atmoPass)
composer.addPass(finishPass)
composer.addPass(aaPass)
function setClouds(on) {
  if (on === cloudsOn) return
  cloudsOn = on
  const i = composer.passes.indexOf(atmoPass)
  composer.removePass(atmoPass)
  atmoPass = on ? new EffectPass(camera, clouds, aerial, exposure) : new EffectPass(camera, aerial, exposure)
  composer.addPass(atmoPass, i)
  linkClouds()
}

/* ================= Time, sun, exposure ================= */
const state = { ...nzToday(), playing: false, speed: 10, ev: 0 }
const sunTimes = () => sunDay(state.y, state.mo, state.d, SUMMIT.lat, SUMMIT.lon)
let shadowsDirty = true, lastSunKey = ''
function currentDate() { return nzToUtc(state.y, state.mo, state.d, state.mins) }

/** Fit an orthographic shadow camera to a box seen from the sun, reaching `reach` metres towards it. */
function fitShadow(light, b, yMin, yMax, reach) {
  const cx = (b.x0 + b.x1) / 2, cz = (b.z0 + b.z1) / 2
  light.target.position.set(cx, 0, cz)
  light.position.copy(sunWorld).multiplyScalar(reach).add(light.target.position)
  light.updateMatrixWorld(); light.target.updateMatrixWorld()
  const cam = light.shadow.camera
  cam.position.copy(light.position); cam.lookAt(light.target.position); cam.updateMatrixWorld()
  const inv = cam.matrixWorldInverse
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, zf = 0
  for (const x of [b.x0, b.x1]) for (const z of [b.z0, b.z1]) for (const y of [yMin, yMax]) {
    tmpV.set(x, y, z).applyMatrix4(inv)
    x0 = Math.min(x0, tmpV.x); x1 = Math.max(x1, tmpV.x); y0 = Math.min(y0, tmpV.y); y1 = Math.max(y1, tmpV.y); zf = Math.max(zf, -tmpV.z)
  }
  Object.assign(cam, { left: x0, right: x1, bottom: y0, top: y1, near: 1, far: zf + 50 })
  cam.updateProjectionMatrix()
}
function applySun() {
  const date = currentDate()
  getSunDirectionECEF(date, sunECEF)
  getMoonDirectionECEF(date, moonECEF)
  sunWorld.copy(sunECEF).applyMatrix3(ecefToWorldRot).normalize()
  for (const o of [aerial, clouds, skyMat]) o.sunDirection.copy(sunECEF)
  aerial.moonDirection.copy(moonECEF); skyMat.moonDirection.copy(moonECEF)
  sunLight.sunDirection.copy(sunECEF); skyLight.sunDirection.copy(sunECEF)
  sunLight.update(); skyLight.update()
  const up = Math.max(0.02, sunWorld.y)
  sunLight.visible = sunWorld.y > -0.02
  if (sunLight.visible) {
    fitShadow(sunLight, boundsA, -30, 520, 6000)
    fitShadow(farLight, boundsB, -30, 900, 30000)
  }
  farLight.castShadow = sunLight.visible
  void up
  shadowsDirty = true; envDirty = true
  updateExposure()
  updateReadouts(date)
}
function updateExposure() {
  const el = Math.asin(Math.max(-1, Math.min(1, sunWorld.y))) / DEG
  // physically-scaled radiance: brighten progressively through golden hour and twilight
  const auto = el > 12 ? 10 : el > 0 ? 10 * Math.pow(2, (12 - el) / 7) : 10 * Math.pow(2, 12 / 7 + Math.min(10, -el) / 1.6)
  exposure.uniforms.get('exposure').value = auto * Math.pow(2, state.ev)
  // With the sun up, keep its disc bright for bloom; after sunset clamp stray specular sparkles
  exposure.uniforms.get('cap').value = el > -1 ? 1e4 : 6
}

/* ================= UI ================= */
const toast = (msg) => { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 6000) }
net.onQueue = (n) => { const el = $('loading'); el.hidden = n === 0; el.textContent = `Loading tiles · ${n}` }
net.onStatus = (s) => {
  if ((s === 400 || s === 403) && !net.warned) { net.warned = true; toast('LINZ rejected the API key. Paste a valid key under Data, then Apply.') }
  if (s === 429) toast('LINZ rate limit reached. Give it a minute.')
}
net.onFail = () => {
  if (net.fails === 6 && net.ok === 0) {
    $('blocker-h').textContent = "This page can't reach LINZ Basemaps from here."
    $('blocker-p').textContent = 'Some previews block outside map servers. Save the file and open it in Chrome, Edge, Firefox or Safari, or serve it from GitHub Pages.'
    $('blocker').hidden = false
  }
}
function updateStatus() {
  $('status').textContent = nTiles.done < nTiles.total
    ? `Terrain ${nTiles.done}/${nTiles.total} tiles · ${nTiles.bld.toLocaleString()} buildings`
    : `${nTiles.bld.toLocaleString()} buildings · LiDAR heights · ${Math.round((boundsB.x1 - boundsB.x0) / 1000)} km terrain`
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const compass = (az) => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(az / 22.5) % 16]
function updateReadouts(date) {
  const s = solar(date, SUMMIT.lat, SUMMIT.lon), d = sunTimes()
  $('clock').textContent = hm(date)
  $('tz').textContent = tzName(date)
  $('dateLbl').textContent = `${state.d} ${MONTHS[state.mo - 1]} ${state.y}`
  $('sunAlt').textContent = `${s.el.toFixed(1)}°`
  $('sunAz').textContent = `${Math.round(s.az)}° ${compass(s.az)}`
  $('sunset').textContent = hm(d.set)
  $('sunrise').textContent = hm(d.rise)
  $('time').value = state.mins
  const dEl = $('date'); const iso = `${state.y}-${String(state.mo).padStart(2, '0')}-${String(state.d).padStart(2, '0')}`
  if (dEl.value !== iso) dEl.value = iso
  paintTrack(d)
}
function paintTrack(d) {
  const stops = []
  for (let m = 0; m <= 1440; m += 30) {
    const el = solar(nzToUtc(state.y, state.mo, state.d, m), SUMMIT.lat, SUMMIT.lon).el
    const c = el < -6 ? '#1b2238' : el < 0 ? '#5a4a7a' : el < 8 ? '#e8954a' : '#f3d27a'
    stops.push(`${c} ${(m / 1440 * 100).toFixed(1)}%`)
  }
  $('time').style.setProperty('--track', `linear-gradient(90deg, ${stops.join(',')})`)
  if (d.set) { const p = ((d.set - d.start) / 60000) / 1440 * 100; $('setMark').style.left = `${p}%` }
}
function setTime(mins) { state.mins = ((Math.round(mins) % 1440) + 1440) % 1440; applySun() }
function goSunset(offset) { const d = sunTimes(); if (d.set) setTime((d.set - d.start) / 60000 + offset) }
$('time').addEventListener('input', (e) => setTime(+e.target.value))
$('date').addEventListener('change', (e) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(e.target.value); if (!m) return
  state.y = +m[1]; state.mo = +m[2]; state.d = +m[3]; applySun()
})
$('btnSunset').onclick = () => goSunset(-20)
$('btnGolden').onclick = () => goSunset(-50)
$('btnDusk').onclick = () => goSunset(18)
$('btnNow').onclick = () => { Object.assign(state, nzToday()); applySun() }
$('btnPlay').onclick = () => { state.playing = !state.playing; $('btnPlay').textContent = state.playing ? 'Pause' : 'Play'; $('btnPlay').setAttribute('aria-pressed', state.playing) }
$('cloudsOn').addEventListener('change', (e) => setClouds(e.target.checked))
$('coverage').addEventListener('input', (e) => { clouds.coverage = +e.target.value; $('covVal').textContent = `${Math.round(+e.target.value * 100)}%` })
$('ev').addEventListener('input', (e) => { state.ev = +e.target.value; $('evVal').textContent = `${state.ev > 0 ? '+' : ''}${state.ev.toFixed(1)} EV`; updateExposure() })
$('bldOn').addEventListener('change', (e) => { buildings.visible = e.target.checked; shadowsDirty = true })
$('quality').value = qName
$('quality').addEventListener('change', (e) => { try { localStorage.setItem('atarangi.three.quality', e.target.value) } catch (x) {} location.reload() })
$('keyApply').onclick = () => {
  const k = $('keyIn').value.trim(); if (!k) return
  try { localStorage.setItem('atarangi.linzKey', k) } catch (x) {}
  location.reload()
}
$('collapse').onclick = () => { const p = $('panel'); const c = p.classList.toggle('collapsed'); $('collapse').textContent = c ? 'More' : 'Less'; $('collapse').setAttribute('aria-expanded', !c) }

/* ---- Views (bearing° from the summit, distance m, camera height m, target) ---- */
const S = new THREE.Vector3(0, SUMMIT.h, 0)
function bearingPoint(brg, dist, h) { return new THREE.Vector3(Math.sin(brg * DEG) * dist, h, -Math.cos(brg * DEG) * dist) }
const VIEWS = {
  harbour: () => ({ pos: bearingPoint(298, 2300, 430), target: S.clone().setY(150) }),
  evans: () => ({ pos: bearingPoint(112, 2600, 240), target: S.clone().setY(180) }),
  lookout: () => ({ pos: new THREE.Vector3(0, SUMMIT.h + 24, 0), target: bearingPoint(sunAzimuth(), 1400, 60) }),
  city: () => ({ pos: bearingPoint(20, 3800, 900), target: bearingPoint(285, 1300, 40) }),
  overhead: () => ({ pos: new THREE.Vector3(250, 3600, 1400), target: S.clone().setY(0) }),
}
function sunAzimuth() { return solar(currentDate(), SUMMIT.lat, SUMMIT.lon).az }
let flight = null
function flyTo(name, instant) {
  const v = VIEWS[name](); document.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === name))
  if (instant) { camera.position.copy(v.pos); controls.target.copy(v.target); controls.update(); return }
  flight = { t: 0, p0: camera.position.clone(), t0: controls.target.clone(), ...v }
}
document.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => flyTo(b.dataset.view)))

/* ================= Loop ================= */
function resize() {
  const w = innerWidth, h = innerHeight
  renderer.setSize(w, h); composer.setSize(w, h)
  camera.aspect = w / h; camera.updateProjectionMatrix()
}
addEventListener('resize', resize)
const clock = new THREE.Clock()
let playCarry = 0, frames = 0
function keepAboveGround() {
  const [lon, lat] = toLonLat(camera.position.x, camera.position.z)
  const g = toLocal(lon, lat, groundAt(lon, lat, true), tmpV).y + 8
  if (camera.position.y < g) camera.position.y = g
}
function frame() {
  const dt = Math.min(0.1, clock.getDelta())
  if (state.playing) { playCarry += state.speed * dt; const step = Math.floor(playCarry); if (step) { playCarry -= step; setTime(state.mins + step) } }
  if (flight) {
    flight.t = Math.min(1, flight.t + dt / 2.2)
    const k = flight.t < 0.5 ? 4 * flight.t ** 3 : 1 - (-2 * flight.t + 2) ** 3 / 2
    camera.position.lerpVectors(flight.p0, flight.pos, k); controls.target.lerpVectors(flight.t0, flight.target, k)
    if (flight.t >= 1) flight = null
  }
  controls.update()
  keepAboveGround()
  if (envDirty && frames > 2) updateEnv()
  if (shadowsDirty) { renderer.shadowMap.needsUpdate = true; shadowsDirty = false }
  waterTime.value += dt
  composer.render(dt)
  frames++
  requestAnimationFrame(frame)
}

/* ================= Start ================= */
try {
  if (!renderer.capabilities.isWebGL2) throw new Error('WebGL 2 is required.')
  $('status').textContent = 'Computing the atmosphere…'
  goSunset(-20)
  flyTo('harbour', true)
  loadAll()
  // The generator runs in idle callbacks, so it gets the main thread before the render loop starts.
  generator.update().catch((e) => console.error(e)).then(() => {
    applySun(); updateStatus(); window.__atmoReady = performance.now()
    requestAnimationFrame(frame)
  })
  window.__atarangi = { sunWorld, farLight, generator, atmos, sunLight, skyLight, water, terrain, buildings, exposure, THREE, scene, camera, controls, composer, clouds, aerial, state, setTime, flyTo, nTiles, renderer }
} catch (e) {
  console.error(e)
  $('blocker-h').textContent = 'This device could not start the 3D scene.'
  $('blocker-p').textContent = String(e.message || e)
  $('blocker').hidden = false
}
