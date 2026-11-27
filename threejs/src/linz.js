// LINZ data layer for the three.js proof of concept.
// Endpoints, key scheme, terrain-RGB decode, MVT reader and LiDAR building heights
// follow the Ātārangi SPEC (§4, §7.1–7.3) so both builds read the same data the same way.

export const LINZ = 'https://basemaps.linz.govt.nz/v1/tiles'
export const TZ = 'Pacific/Auckland'
export const DEG = Math.PI / 180

/* ---------------- LINZ API key ('c' + ULID, shared with the main app via localStorage) ---------------- */
const A32 = '0123456789abcdefghjkmnpqrstvwxyz'
function newUlidKey() {
  let t = Date.now(), s = ''
  for (let i = 0; i < 10; i++) { s = A32[t % 32] + s; t = Math.floor(t / 32) }
  for (const b of crypto.getRandomValues(new Uint8Array(16))) s += A32[b % 32]
  return 'c' + s
}
function ulidTime(k) { let t = 0; for (const ch of k.slice(1, 11)) t = t * 32 + A32.indexOf(ch); return t }
export function loadKey() {
  let k = null
  try { k = localStorage.getItem('atarangi.linzKey') } catch (e) {}
  if (k && k.startsWith('c') && k.length === 27 && Date.now() - ulidTime(k) > 30 * 86400000) k = null
  if (!k) { k = newUlidKey(); try { localStorage.setItem('atarangi.linzKey', k) } catch (e) {} }
  return k
}
export const net = { key: loadKey(), ok: 0, fails: 0, onFail: null, onStatus: null, onQueue: null }

/* ---------------- NZ time + NOAA sun (for readouts and sunrise/sunset) ---------------- */
const fmtParts = new Intl.DateTimeFormat('en-NZ', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
function tzOffsetMs(ms) {
  const p = {}; for (const x of fmtParts.formatToParts(new Date(ms))) p[x.type] = x.value
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000
}
export function nzToUtc(y, mo, d, mins) {
  const guess = Date.UTC(y, mo - 1, d, 0, mins)
  const off = tzOffsetMs(guess); let utc = guess - off
  const off2 = tzOffsetMs(utc); if (off2 !== off) utc = guess - off2
  return new Date(utc)
}
export function nzToday() {
  const p = {}; for (const x of fmtParts.formatToParts(new Date())) p[x.type] = x.value
  return { y: +p.year, mo: +p.month, d: +p.day, mins: (+p.hour % 24) * 60 + +p.minute }
}
const fmtHM = new Intl.DateTimeFormat('en-NZ', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const fmtTZ = new Intl.DateTimeFormat('en-NZ', { timeZone: TZ, timeZoneName: 'short' })
export const hm = (date) => (date ? fmtHM.format(date) : '—')
export const tzName = (date) => (fmtTZ.formatToParts(date).find((p) => p.type === 'timeZoneName') || {}).value || ''

export function solar(date, lat, lon) {
  const jd = date.getTime() / 86400000 + 2440587.5, T = (jd - 2451545) / 36525
  const L0 = ((280.46646 + T * (36000.76983 + T * 0.0003032)) % 360 + 360) % 360
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T), e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T)
  const Mr = M * DEG
  const C = Math.sin(Mr) * (1.914602 - T * (0.004817 + 0.000014 * T)) + Math.sin(2 * Mr) * (0.019993 - 0.000101 * T) + Math.sin(3 * Mr) * 0.000289
  const omega = 125.04 - 1934.136 * T
  const lambda = (L0 + C - 0.00569 - 0.00478 * Math.sin(omega * DEG)) * DEG
  const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60
  const eps = (eps0 + 0.00256 * Math.cos(omega * DEG)) * DEG
  const decl = Math.asin(Math.sin(eps) * Math.sin(lambda))
  const yy = Math.tan(eps / 2) ** 2, L0r = L0 * DEG
  const eqt = 4 / DEG * (yy * Math.sin(2 * L0r) - 2 * e * Math.sin(Mr) + 4 * e * yy * Math.sin(Mr) * Math.cos(2 * L0r) - 0.5 * yy * yy * Math.sin(4 * L0r) - 1.25 * e * e * Math.sin(2 * Mr))
  const utcMin = ((date.getTime() / 60000) % 1440 + 1440) % 1440
  const ha = ((utcMin + eqt + 4 * lon) / 4 - 180) * DEG, la = lat * DEG
  const cosZ = Math.min(1, Math.max(-1, Math.sin(la) * Math.sin(decl) + Math.cos(la) * Math.cos(decl) * Math.cos(ha)))
  const el = 90 - Math.acos(cosZ) / DEG
  const az = ((Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(la) - Math.tan(decl) * Math.cos(la)) / DEG) + 180 + 360) % 360
  return { el, az }
}
export function sunDay(y, mo, d, lat, lon) {
  const start = nzToUtc(y, mo, d, 0).getTime(), end = nzToUtc(y, mo, d + 1, 0).getTime()
  let prev = null, rise = null, set = null
  for (let t = start; t <= end; t += 60000) {
    const el = solar(new Date(t), lat, lon).el + 0.833
    if (prev) {
      if (prev.el < 0 && el >= 0 && !rise) rise = new Date(prev.t + (t - prev.t) * (-prev.el / (el - prev.el)))
      if (prev.el >= 0 && el < 0) set = new Date(prev.t + (t - prev.t) * (prev.el / (prev.el - el)))
    }
    prev = { t, el }
  }
  return { rise, set, start }
}

/* ---------------- Request queue ---------------- */
let inflight = 0
const queued = []
const MAX_FETCH = 10
const report = () => net.onQueue && net.onQueue(inflight + queued.length)
export function limited(fn) { return new Promise((res, rej) => { queued.push({ fn, res, rej }); pump() }) }
function pump() {
  while (inflight < MAX_FETCH && queued.length) {
    const { fn, res, rej } = queued.shift(); inflight++
    Promise.resolve().then(fn).then(res, rej).finally(() => { inflight--; pump() })
  }
  report()
}
async function linzFetch(url) {
  let r
  try { r = await fetch(url, { mode: 'cors' }) } catch (e) { net.fails++; net.onFail && net.onFail(); return null }
  net.ok++
  if (r.status === 204 || r.status === 404) return null
  if (!r.ok) { net.onStatus && net.onStatus(r.status); return null }
  return r
}

/* ---------------- Web Mercator helpers ---------------- */
export const mercX = (lon, n) => (lon + 180) / 360 * n
export const mercY = (lat, n) => { const s = Math.sin(lat * DEG); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n }
export const tileLon = (x, z) => x / 2 ** z * 360 - 180
export const tileLat = (y, z) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / 2 ** z))) / DEG

/* ---------------- Elevation tiles (terrain-RGB) ---------------- */
const tileCache = new Map()
export const tileReady = new Map()
async function fetchRgbTile(set, z, x, y) {
  const r = await linzFetch(`${LINZ}/${set}/WebMercatorQuad/${z}/${x}/${y}.png?api=${net.key}&pipeline=terrain-rgb`)
  if (!r) return null
  const bmp = await createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
  const size = bmp.width
  const cv = new OffscreenCanvas(size, size), ctx = cv.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(bmp, 0, 0); bmp.close()
  const px = ctx.getImageData(0, 0, size, size).data, h = new Float32Array(size * size)
  for (let i = 0, j = 0; i < h.length; i++, j += 4) h[i] = px[j + 3] === 0 ? NaN : -10000 + (px[j] * 65536 + px[j + 1] * 256 + px[j + 2]) * 0.1
  return { size, h }
}
/** DEM: no-data (sea) → 0 m. DSM: no-data filled from DEM. */
export function getTile(src, z, x, y) {
  const key = `${src}/${z}/${x}/${y}`
  let p = tileCache.get(key)
  if (p) return p
  if (src === 'elevation-dsm') {
    p = Promise.all([limited(() => fetchRgbTile('elevation-dsm', z, x, y)).catch(() => null), getTile('elevation', z, x, y)])
      .then(([dsm, dem]) => {
        if (!dsm) return dem
        if (dem && dem.size === dsm.size) for (let i = 0; i < dsm.h.length; i++) if (Number.isNaN(dsm.h[i])) dsm.h[i] = dem.h[i]
        return dsm
      })
  } else {
    p = limited(() => fetchRgbTile(src, z, x, y)).catch(() => null).then((t) => {
      if (t) { t.sea = new Uint8Array(t.h.length); for (let i = 0; i < t.h.length; i++) if (Number.isNaN(t.h[i])) { t.h[i] = 0; t.sea[i] = 1 } }
      return t
    })
  }
  p = p.then((v) => { tileReady.set(key, v); return v })
  tileCache.set(key, p)
  return p
}
/** Bilinear sample inside one tile; u, v in [0, 1] across the tile. */
export function sampleTile(t, u, v, seaH) {
  if (!t) return seaH ?? 0
  const s = t.size
  const fx = Math.min(s - 1, Math.max(0, u * s - 0.5)), fy = Math.min(s - 1, Math.max(0, v * s - 0.5))
  const ix = Math.min(s - 2, Math.floor(fx)), iy = Math.min(s - 2, Math.floor(fy)), tx = fx - ix, ty = fy - iy
  const h = t.h, i = iy * s + ix
  if (seaH !== undefined && t.sea) {
    const g = (j) => (t.sea[j] ? seaH : h[j])
    return (g(i) * (1 - tx) + g(i + 1) * tx) * (1 - ty) + (g(i + s) * (1 - tx) + g(i + s + 1) * tx) * ty
  }
  return (h[i] * (1 - tx) + h[i + 1] * tx) * (1 - ty) + (h[i + s] * (1 - tx) + h[i + s + 1] * tx) * ty
}
/** Sample at lon/lat from whatever is loaded at zoom z (0 if missing). */
export function sampleAt(src, lon, lat, z) {
  const n = 2 ** z, fx = mercX(lon, n), fy = mercY(lat, n), x = Math.floor(fx), y = Math.floor(fy)
  return sampleTile(tileReady.get(`${src}/${z}/${x}/${y}`), fx - x, fy - y)
}
export function groundAt(lon, lat, surface) {
  if (surface) {
    const n = 2 ** 16, t = tileReady.get(`elevation-dsm/16/${Math.floor(mercX(lon, n))}/${Math.floor(mercY(lat, n))}`)
    if (t) return sampleAt('elevation-dsm', lon, lat, 16)
  }
  for (const z of [16, 14, 12]) {
    const n = 2 ** z, t = tileReady.get(`elevation/${z}/${Math.floor(mercX(lon, n))}/${Math.floor(mercY(lat, n))}`)
    if (t) return sampleAt('elevation', lon, lat, z)
  }
  return 0
}

/* ---------------- Aerial imagery ---------------- */
async function fetchImagery(z, x, y) {
  const r = await linzFetch(`${LINZ}/aerial/WebMercatorQuad/${z}/${x}/${y}.webp?api=${net.key}`)
  if (!r) return null
  try { return await createImageBitmap(await r.blob()) } catch (e) { return null }
}
/** Composite the imagery under tile (z, x, y) at zoom imgZ into one canvas. */
export async function imageryCanvas(z, x, y, imgZ) {
  const k = 2 ** (imgZ - z), size = 256 * k
  const cv = document.createElement('canvas'); cv.width = cv.height = size
  const ctx = cv.getContext('2d')
  ctx.fillStyle = '#5d6450'; ctx.fillRect(0, 0, size, size)
  const jobs = []
  for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) {
    jobs.push(limited(() => fetchImagery(imgZ, x * k + i, y * k + j)).then((b) => { if (b) { ctx.drawImage(b, i * 256, j * 256); b.close() } }).catch(() => {}))
  }
  await Promise.all(jobs)
  return cv
}

/* ---------------- Mapbox Vector Tiles (buildings layer) ---------------- */
const utf8 = new TextDecoder()
function pbVarint(r) { let v = 0, m = 1, b; do { b = r.b[r.p++]; v += (b & 0x7f) * m; m *= 128 } while (b & 0x80); return v }
function pbSkip(r, wt) {
  if (wt === 0) pbVarint(r); else if (wt === 1) r.p += 8; else if (wt === 5) r.p += 4
  else if (wt === 2) { const l = pbVarint(r); r.p += l } else throw new Error(`Unsupported wire type ${wt}`)
}
function pbString(r) { const l = pbVarint(r), v = utf8.decode(r.b.subarray(r.p, r.p + l)); r.p += l; return v }
function mvtLayer(u8, wanted) {
  const r = { b: u8, p: 0 }
  while (r.p < u8.length) {
    const tag = pbVarint(r), f = tag >> 3, wt = tag & 7
    if (f === 3 && wt === 2) { const len = pbVarint(r), end = r.p + len, L = mvtReadLayer(u8, r.p, end); r.p = end; if (L.name === wanted) return L }
    else pbSkip(r, wt)
  }
  return null
}
function mvtReadLayer(u8, start, end) {
  const r = { b: u8, p: start }, L = { name: '', extent: 4096, keys: [], values: [], features: [] }
  while (r.p < end) {
    const tag = pbVarint(r), f = tag >> 3, wt = tag & 7
    if (f === 1) L.name = pbString(r)
    else if (f === 2) { const l = pbVarint(r); L.features.push([r.p, r.p + l]); r.p += l }
    else if (f === 3) L.keys.push(pbString(r))
    else if (f === 4) { const l = pbVarint(r); L.values.push(mvtValue(u8, r.p, r.p + l)); r.p += l }
    else if (f === 5) L.extent = pbVarint(r)
    else pbSkip(r, wt)
  }
  return L
}
function mvtValue(u8, start, end) {
  const r = { b: u8, p: start }; let v = null
  while (r.p < end) {
    const tag = pbVarint(r), f = tag >> 3, wt = tag & 7
    if (f === 1) v = pbString(r)
    else if (f === 2) { v = new DataView(u8.buffer, u8.byteOffset + r.p, 4).getFloat32(0, true); r.p += 4 }
    else if (f === 3) { v = new DataView(u8.buffer, u8.byteOffset + r.p, 8).getFloat64(0, true); r.p += 8 }
    else if (f === 4 || f === 5) v = pbVarint(r)
    else if (f === 6) { const z = pbVarint(r); v = z % 2 ? -(z + 1) / 2 : z / 2 }
    else if (f === 7) v = !!pbVarint(r)
    else pbSkip(r, wt)
  }
  return v
}
function mvtFeature(L, u8, [start, end]) {
  const r = { b: u8, p: start }, props = {}; let type = 0, geom = []
  while (r.p < end) {
    const tag = pbVarint(r), f = tag >> 3, wt = tag & 7
    if ((f === 2 || f === 4) && wt === 2) {
      const l = pbVarint(r), e = r.p + l, arr = []
      while (r.p < e) arr.push(pbVarint(r))
      if (f === 2) { for (let i = 0; i + 1 < arr.length; i += 2) props[L.keys[arr[i]]] = L.values[arr[i + 1]] } else geom = arr
    } else if (f === 3) type = pbVarint(r)
    else pbSkip(r, wt)
  }
  return { props, type, geom }
}
function mvtRings(cmds) {
  const rings = []; let x = 0, y = 0, ring = null, i = 0
  while (i < cmds.length) {
    const c = cmds[i++], id = c & 7, n = c >>> 3
    if (id === 1 || id === 2) {
      for (let k = 0; k < n; k++) {
        const dx = cmds[i++], dy = cmds[i++]
        x += (dx >>> 1) ^ -(dx & 1); y += (dy >>> 1) ^ -(dy & 1)
        if (id === 1) { ring = [[x, y]]; rings.push(ring) } else if (ring) ring.push([x, y])
      }
    }
  }
  return rings
}
export function ringArea(r) { let a = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += r[j][0] * r[i][1] - r[i][0] * r[j][1]; return a / 2 }
function mvtPolygons(rings) {
  const polys = []
  for (const r of rings) { const a = ringArea(r); if (a === 0) continue; if (a > 0 || !polys.length) polys.push([r]); else polys[polys.length - 1].push(r) }
  return polys
}
function clipEdges(E) {
  return [
    [(p) => p[0] >= 0, (a, b) => [0, a[1] + (0 - a[0]) / (b[0] - a[0]) * (b[1] - a[1])]],
    [(p) => p[0] <= E, (a, b) => [E, a[1] + (E - a[0]) / (b[0] - a[0]) * (b[1] - a[1])]],
    [(p) => p[1] >= 0, (a, b) => [a[0] + (0 - a[1]) / (b[1] - a[1]) * (b[0] - a[0]), 0]],
    [(p) => p[1] <= E, (a, b) => [a[0] + (E - a[1]) / (b[1] - a[1]) * (b[0] - a[0]), E]],
  ]
}
function clipRing(ring, edges) {
  let pts = ring.slice()
  const f = pts[0], l = pts[pts.length - 1]
  if (pts.length > 1 && f[0] === l[0] && f[1] === l[1]) pts.pop()
  for (const [inside, cross] of edges) {
    if (pts.length < 3) return []
    const out = []
    for (let i = 0; i < pts.length; i++) {
      const cur = pts[i], prev = pts[(i + pts.length - 1) % pts.length], ci = inside(cur), pi = inside(prev)
      if (ci) { if (!pi) out.push(cross(prev, cur)); out.push(cur) } else if (pi) out.push(cross(prev, cur))
    }
    pts = out
  }
  return pts
}
function cleanRing(pts) {
  const out = []
  for (const p of pts) { const q = out[out.length - 1]; if (!q || Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) > 0.5) out.push(p) }
  while (out.length > 2 && Math.abs(out[0][0] - out[out.length - 1][0]) + Math.abs(out[0][1] - out[out.length - 1][1]) <= 0.5) out.pop()
  return out.length >= 3 && Math.abs(ringArea(out)) >= 20 ? out : null
}
export function inPoly(rings, lon, lat) {
  let inside = false
  for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j]
    if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside
  }
  return inside
}
const quantile = (arr, q) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.max(0, Math.round(q * (a.length - 1))))] }
const BZ = 15, BH_Z = 16, DEFAULT_H = 4
/** Height from LiDAR: 80th percentile of (DSM − DEM) inside the footprint (SPEC §7.3). */
function bldHeights(rings) {
  const ext = rings[0]
  let w = Infinity, e = -Infinity, s = Infinity, n = -Infinity
  for (const [lo, la] of ext) { if (lo < w) w = lo; if (lo > e) e = lo; if (la < s) s = la; if (la > n) n = la }
  const cosL = Math.cos((s + n) / 2 * DEG), wM = (e - w) * 111320 * cosL, hM = (n - s) * 111320
  const nx = Math.min(24, Math.max(1, Math.ceil(wM / 1.5))), ny = Math.min(24, Math.max(1, Math.ceil(hM / 1.5)))
  const diffs = [], ground = []
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const lo = w + (i + 0.5) / nx * (e - w), la = s + (j + 0.5) / ny * (n - s)
    if (!inPoly(rings, lo, la)) continue
    const dem = sampleAt('elevation', lo, la, BH_Z)
    ground.push(dem); diffs.push(sampleAt('elevation-dsm', lo, la, BH_Z) - dem)
  }
  if (!diffs.length) {
    let lo = 0, la = 0; for (const p of ext) { lo += p[0]; la += p[1] } lo /= ext.length; la /= ext.length
    const dem = sampleAt('elevation', lo, la, BH_Z)
    ground.push(dem); diffs.push(sampleAt('elevation-dsm', lo, la, BH_Z) - dem)
  }
  const edgeGround = ext.map(([lo, la]) => sampleAt('elevation', lo, la, BH_Z))
  const h = quantile(diffs, 0.8), est = !(h >= 1.5)
  const height = est ? DEFAULT_H : Math.min(330, h), g = quantile(ground, 0.5)
  return { base: Math.min(...edgeGround, ...ground) - 1, top: g + height, height, est, bbox: [w, s, e, n] }
}
const bldCache = new Map()
/** Buildings of one z15 tile, with LiDAR heights. Resolves to [] on any failure. */
export function buildingTile(x, y) {
  const key = `${x}/${y}`
  if (bldCache.has(key)) return bldCache.get(key)
  const p = (async () => {
    let u8 = await limited(async () => {
      const r = await linzFetch(`${LINZ}/topographic-v2/3857/${BZ}/${x}/${y}.pbf?api=${net.key}`)
      return r ? new Uint8Array(await r.arrayBuffer()) : new Uint8Array(0)
    })
    if (u8.length > 2 && u8[0] === 0x1f && u8[1] === 0x8b) u8 = new Uint8Array(await new Response(new Response(u8).body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
    const L = u8.length ? mvtLayer(u8, 'buildings') : null
    if (!L || !L.features.length) return []
    const E = L.extent, edges = clipEdges(E), out = []
    const ll = (px, py) => [tileLon(x + px / E, BZ), tileLat(y + py / E, BZ)]
    for (const fr of L.features) {
      const f = mvtFeature(L, u8, fr)
      if (f.type !== 3) continue
      for (const poly of mvtPolygons(mvtRings(f.geom))) {
        const ext = cleanRing(clipRing(poly[0], edges))
        if (!ext) continue
        const holes = poly.slice(1).map((r) => cleanRing(clipRing(r, edges))).filter(Boolean)
        out.push({ rings: [ext, ...holes].map((r) => r.map(([px, py]) => ll(px, py))) })
      }
    }
    const jobs = []
    for (const src of ['elevation', 'elevation-dsm']) for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) jobs.push(getTile(src, BH_Z, 2 * x + dx, 2 * y + dy))
    await Promise.all(jobs)
    return out.map((b) => Object.assign(b, bldHeights(b.rings)))
  })().catch((e) => { console.warn('buildings', key, e); return [] })
  bldCache.set(key, p)
  return p
}
