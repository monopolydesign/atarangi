# Ātārangi — Technical Specification

Ātārangi ("shadow" in te reo Māori) is a browser-based 3D viewer for Aotearoa New Zealand that simulates the shadows cast by terrain and buildings for any place, date and time. This document describes the app's structure, design and architecture in enough detail for another developer to rebuild it.

Two builds share one design and most of their code:

| Build | Path | 3D engine | Status |
|---|---|---|---|
| Open-source (primary) | `/index.html` | CesiumJS 1.121.0 | Live at `monopolydesign.github.io/atarangi/` |
| ArcGIS | `/arcgis/index.html` | ArcGIS Maps SDK for JavaScript 5.1 | Live at `monopolydesign.github.io/atarangi/arcgis/` |

---

## 1. Goals and scope

**The user can:**
- explore all of mainland New Zealand and Rakiura/Stewart Island in 3D on LINZ imagery and elevation
- set any date (1950–2100) and time of day in NZ time (NZST/NZDT handled automatically) and see the shadows cast by terrain and buildings
- play the day forward at an adjustable speed
- pick any point (by clicking, searching for an address or place, or typing coordinates) and get a precise sun or shade answer, direct-sun hours for the day, and a sun-path chart
- use it on desktop, tablet and phone

**Non-goals:** server-side processing, user accounts, saved data (apart from a few browser-local preferences), and real forecast weather.

**Key principles**
- Single self-contained HTML file per build: no build step, libraries loaded from CDNs.
- Everything renders and computes on the client device. There is no backend; the only network calls are to public tile, geocoding and CDN services.
- Open data first: all core data comes from Toitū Te Whenua LINZ (CC BY 4.0) and OpenStreetMap (ODbL).
- Accuracy where it matters: the shadow probe uses its own CPU horizon analysis, independent of the renderer, so its answer can be trusted even where rendered shadows are approximate.

---

## 2. Repository and deployment

```
atarangi/                (GitHub: monopolydesign/atarangi)
├── index.html           Cesium build (served at the site root)
├── arcgis/index.html    ArcGIS build
├── README.md
├── SPEC.md              this document
└── .nojekyll            stops GitHub Pages running Jekyll
```

- **Hosting:** GitHub Pages, serving the `gh-pages` branch from the root. Any static host works.
- **Branches:** `gh-pages` (published), `arcgis` (ArcGIS development, merged into `gh-pages` through a pull request), `main` (default, unused for publishing).
- **Running locally:** serve the folder over HTTP (`python3 -m http.server`). The Cesium build also works when opened straight from disk (see §11.1); the ArcGIS build needs HTTP(S).

---

## 3. Technology stack

| Concern | Cesium build | ArcGIS build |
|---|---|---|
| 3D engine | CesiumJS 1.121.0 (UMD from jsDelivr) | ArcGIS Maps SDK for JS 5.1 (`js.arcgis.com/5.1`, modules via `$arcgis.import`) |
| Main script | Classic `<script>` | ES module (`<script type="module">`, top-level `await`) |
| Terrain | Custom `TerrainProvider` → quantized mesh | `BaseElevationLayer.createSubclass` |
| Imagery | `UrlTemplateImageryProvider` | `WebTileLayer` |
| Buildings | Custom triangle meshes in a `Cesium.Primitive` | Esri 3D Buildings `SceneLayer`, with a client-side `FeatureLayer` of extrusions as fallback |
| Cast shadows | Cesium shadow map (`terrainShadows` + primitive shadows) | Custom `RenderNode`: GPU ray-march through a height grid |
| Haze | Custom `PostProcessStage` (height fog) | ArcGIS `FoggyWeather` |
| UI | Hand-written HTML/CSS/JS, no framework | Same, shared |
| Fonts | Google Fonts: Barlow Semi Condensed (display), Inter (body), JetBrains Mono (data) | Same |

No bundler, framework or package manager is used in production.

---

## 4. Data sources

| Data | Endpoint (all LINZ URLs take `?api=<key>`) | Format | Used for |
|---|---|---|---|
| Aerial imagery | `basemaps.linz.govt.nz/v1/tiles/aerial/WebMercatorQuad/{z}/{x}/{y}.webp` | WebP, z ≤ 20 | Default basemap |
| Topo50 | `…/topo-raster/WebMercatorQuad/{z}/{x}/{y}.webp` | WebP | Basemap option |
| Hillshade | `…/hillshade-igor/WebMercatorQuad/{z}/{x}/{y}.webp` | WebP | Basemap option |
| Elevation (DEM) | `…/elevation/WebMercatorQuad/{z}/{x}/{y}.png?pipeline=terrain-rgb` | Terrain-RGB PNG, used to z16 | Terrain, probe, shadows, building bases |
| Surface (DSM) | `…/elevation-dsm/…png?pipeline=terrain-rgb` | Terrain-RGB PNG | Optional terrain surface; building heights |
| Building outlines | `…/topographic-v2/3857/{z}/{x}/{y}.pbf` | Mapbox Vector Tile, `buildings` layer, z14–15 | Building footprints (from NZ Building Outlines) |
| Place search | `photon.komoot.io/api/?q=…&bbox=…` | GeoJSON | Type-ahead search |
| Place search fallback | `nominatim.openstreetmap.org/search?…&countrycodes=nz&bounded=1` | JSON | Explicit search only (its usage policy forbids type-ahead) |
| Esri 3D buildings (ArcGIS build) | `basemaps3d.arcgis.com/arcgis/rest/services/Esri3D_Buildings_v1/SceneServer` | I3S scene layer | Default building display |

**Terrain-RGB decode:** `height_m = -10000 + (R × 65536 + G × 256 + B) × 0.1`. Fully transparent pixels mean no data; they are treated as sea level, and in DSM tiles they are filled from the DEM.

**LINZ API key:** the app generates a standard key the same way the LINZ Basemaps site does: `"c" + ULID` in lowercase Crockford base32 (10 time characters plus 16 random characters, 27 characters in total). It is stored in `localStorage` and rotated after 30 days. Users can paste their own developer key under "LINZ API key". Standard keys are limited to 1,000 requests per minute; HTTP 429 shows a toast.

**Heights:** LINZ heights are orthometric but placed directly on the WGS84 ellipsoid, so absolute heights are off by about 20–40 m. Shadow geometry is unaffected because terrain, buildings and analysis all use the same values.

---

## 5. Architecture

```mermaid
flowchart LR
  subgraph UI["UI shell (HTML/CSS)"]
    Panel[Control panel] --- Compass --- Search
  end
  subgraph Core["Engine-independent core (shared JS)"]
    Time[NZ time and NOAA solar model]
    Elev[Elevation pipeline: fetch queue, worker decode, LRU cache, sampleSync]
    Bld[Buildings data: MVT decode, clip, LiDAR heights]
    Probe[Shadow probe: horizon trace, sun hours, polar chart]
    Geo[Geocoder: Photon / Nominatim]
  end
  subgraph Engine["Engine adapter (per build)"]
    Terrain[Terrain layer] --- Imagery --- BRender[Building rendering] --- Shadows[Shadow rendering] --- Haze
  end
  LINZ[(LINZ Basemaps)] --> Elev & Bld & Imagery
  OSM[(Photon / Nominatim)] --> Geo
  Elev --> Terrain & Probe & Bld & Shadows
  Bld --> BRender & Probe & Shadows
  Time --> Shadows & Probe & Panel & Compass
  Panel --> Time & Engine
  Search --> Geo --> Probe
```

The code is one script per build, organised in banner-commented sections, in this order:

1. Constants, LINZ key, NZ time helpers, solar model
2. Elevation tiles (fetch queue, worker pool, cache, sampling)
3. Engine setup (terrain layer, imagery, viewer/view, quality)
4. Time wiring, camera wiring, layer wiring
5. 3D buildings (decoder, heights, tile manager, rendering)
6. Shadow probe
7. Place search
8. Shadow render pass (ArcGIS only), 3D compass, haze
9. Start-up

The ArcGIS build was produced from the Cesium source by replacing only the engine-adapter sections. The core sections are byte-for-byte the same logic, and that is what keeps the two builds' probe answers identical.

---

## 6. UI design

### 6.1 Layout

- **Desktop:** a full-bleed 3D map with a floating control panel at the top left (348 px wide, scrolls internally), the compass at the bottom right, and a loading pill at the top right.
- **Phone, portrait** (`max-width: 720px` and `min-height: 521px`): the panel becomes a bottom sheet (at most 72 dvh) with a grab handle. It starts collapsed, showing only search, date and time; "More" expands it. The compass moves to the top right and a compact credit line shows at the top left.
- **Phone, landscape** (`max-height: 520px`): a compact side panel, `min(320px, 46vw)` wide.
- **Touch devices** (`pointer: coarse`): text inputs at 16 px so iOS doesn't zoom on focus, controls at least 38 px tall, larger slider hit areas.
- Safe-area insets are respected throughout (`viewport-fit=cover`).

### 6.2 Panel sections, top to bottom

1. **Header:** wordmark (Barlow Semi Condensed 700) and a Less/More toggle.
2. **Search:** a combobox with a results listbox.
3. **Time:**
   - Large date readout with NZST/NZDT label
   - Date picker (‹ › step a day)
   - Time slider (0–1439 minutes, 1-minute steps), with its track coloured by sun altitude (night, twilight, golden hour, day)
   - Play, Now, 21 Jun and 21 Dec buttons
   - Speed slider
   - Sun readouts for the view centre: altitude, azimuth, day length, sunrise, solar noon, sunset
4. **Shadow probe:** status pill (In sun, Terrain shadow, Building shadow, Sun below horizon), position and height, direct-sun hours, first and last sun, polar chart and legend.
5. **Camera:** lat, lon, height, heading and pitch fields; Fly; preset chips (Aoraki, Milford Sound, Queenstown, Tongariro, Kaikōura, Wellington, Auckland).
6. **3D buildings:** on/off, source switch (ArcGIS build only), load radius, status line, legend (LiDAR height or assumed 4 m).
7. **Layers:** basemap (Aerial, Topo50, Hillshade), elevation model (DEM, DSM), shadow Range, shadow Darkness, vertical Relief.
8. **Atmosphere:** haze on/off and controls; render quality (Auto, High, Balanced, Battery).
9. **Data and keys:** LINZ key, ArcGIS key (ArcGIS build only) and attribution.

### 6.3 Visual system

- **Colour tokens** (light and dark themes, from `prefers-color-scheme` plus a `data-theme` override): `--panel`, `--ink`, `--ink-2`, `--rule`, `--field`, `--sun` (amber), `--shade` (indigo), `--land` (olive), `--bldg`, `--focus`.
- **Type:**
  - Display: Barlow Semi Condensed
  - Body: Inter
  - Numbers: JetBrains Mono with tabular figures
- **Iconography:** an SVG mark of a sun, mountain and shadow wedge; no icon fonts.
- **Accessibility:**
  - Every control has a label
  - Segmented buttons use `aria-pressed`
  - The search is an ARIA combobox (arrow keys, Enter, Escape)
  - Focus rings are visible
  - `prefers-reduced-motion` is respected

---

## 7. Core modules

### 7.1 Time and sun

- **NZ time to UTC:** `Intl.DateTimeFormat` with `timeZone: "Pacific/Auckland"` gives the offset for any instant. `nzToUtc(y, mo, d, minutes)` guesses the offset and corrects once, which handles daylight-saving transitions.
- **Solar position:** the NOAA algorithm (Julian century, equation of time, declination, hour angle) returns elevation and azimuth. An atmospheric refraction correction gives the apparent altitude `app`.
- **Day statistics:** sunrise and sunset come from scanning the NZ calendar day in 2-minute steps for crossings of −0.833°; solar noon is the altitude maximum.
- **Playback:** advances by elapsed real time (`playSpeed × dt`, carrying fractions forward), so simulated time stays correct on slow devices. Speeds are 1, 2, 5, 10, 15, 30, 60, 120 and 240 simulated minutes per second.

### 7.2 Elevation pipeline (shared by terrain, probe, buildings and shadows)

- **Request queue:** `limited()` caps concurrent fetches at 10 and drives the loading pill.
- **Decode workers:**
  - A pool of 1–3 web workers (half of `hardwareConcurrency`) each fetches the PNG, decodes it with `createImageBitmap` and `OffscreenCanvas`, converts the RGB values to a `Float32Array` of heights, and transfers the buffer back.
  - Workers are created from a `blob:` URL, or a `data:` URL on `file://` pages.
  - The pool is health-checked with a ready handshake; if workers are unavailable, decoding falls back to the main thread.
- **Cache:** a promise-based LRU keyed `source/z/x/y`, holding 520 tiles (360 on touch devices). A parallel `tileReady` map gives synchronous access once a tile has resolved.
- **DSM tiles:** fetched together with the matching DEM tile, which fills the DSM's no-data pixels.
- **`sampleSync(src, lon, lat, z, store)`:** bilinear height lookup in Web Mercator pixel space. Missing data returns 0. Callers pass a private `store` map so cache eviction can't remove tiles mid-computation.
- **`preload(src, w, s, e, n, z, store)`:** loads every tile covering a bounding box.

### 7.3 Buildings data

1. **Tiles:** vector tiles at **z15** (about 870 m across at NZ latitudes), selected within a radius of the view centre (default 1.2 km, adjustable 0.4–3 km, at most 48 tiles, nearest first).
2. **Decoding:** a minimal hand-written protobuf and MVT v2 reader (about 120 lines) reads the `buildings` layer only. It handles zigzag geometry commands, keys and values, and gzip responses (via `DecompressionStream`).
3. **Polygons:** rings are grouped by signed area: a positive area (clockwise with y down) starts a new polygon, and negative rings are its holes.
4. **Tile seams:** each ring is Sutherland–Hodgman clipped to the tile square, so a building split across tiles meets exactly at the seam. Rings are cleaned of duplicate points; rings under 3 points or about 1 m² are dropped.
5. **Heights from LiDAR:** for each footprint, a grid of up to 24 × 24 points about 1.5 m apart is sampled inside the polygon from the four z16 DEM and DSM tiles under the z15 tile.
   - Height = the **80th percentile of (DSM − DEM)**.
   - If that is under 1.5 m, the building is not in the LiDAR (for example, it is newer than the survey). Its height is set to 4 m and it is flagged as assumed.
   - Base = the lowest DEM value at the vertices and samples, minus 1 m; top = the median DEM value plus the height.
6. **Tile lifecycle:** data is cached per tile (up to 140 tiles, least-recently-used evicted). Rendering is queued so only one tile is built per task. Buildings show only when the camera is within 9 km of the ground, over New Zealand, with no vertical exaggeration.

### 7.4 Shadow probe (accurate point analysis)

**Steps**
1. Load terrain rings around the point:

   | Zoom | Out to |
   |---|---|
   | z16 | 600 m |
   | z14 | 2.5 km |
   | z12 | 10 km |
   | z10 | 30 km |
   | z8 | 80 km |

2. Set the observer height: ground + 1.5 m, or roof + 0.3 m if the point lies inside a building footprint.
3. **Terrain horizon:** cast 360 rays, one per degree. Along each, sample at distances growing by 2.2% per step from 8 m to 80 km. The elevation angle at each sample is `atan((h − h0 − d² × (1 − k) / 2R) / d)`, with refraction coefficient k = 0.13 and R = 6,371 km. Each ray keeps its maximum.
4. **Building horizon:** for every building within 1 km (excluding the one the observer stands on), cast a ray per degree across its angular span against its edges, to find the nearest hit and its angle to the roof top. Buildings narrower than 1° use their nearest corner.
5. Combine the two by taking the maximum per degree.

**Outputs**
- **Status:** the sun's apparent altitude is compared with the interpolated horizon at the sun's azimuth, distinguishing terrain shadow from building shadow.
- **Direct sun for the day:** a 1-minute scan of the NZ calendar day gives total minutes of direct sun, first sun and last sun.
- **Polar chart (canvas):**
  - Horizon fill (buildings, then terrain)
  - The chosen day's sun path with hour ticks
  - Both solstice paths, dashed
  - The current sun position
- **On the map:** the probe point, plus a 2.5 km sun ray (solid when in sun, dashed when shaded).

### 7.5 Place search

- **Coordinates:** typed coordinates are parsed first, in either `lat, lon` or `lon, lat` order.
- **Type-ahead** (350 ms debounce, at least 3 characters): Photon restricted to the box `[166, −47.8, 179, −34]`, keeping only results with `countrycode == NZ`.
- **Explicit search** (Enter or Go): Photon first, then Nominatim (`countrycodes=nz`, bounded) if Photon fails or finds nothing.
- **Picking a result:**
  - The camera flies to frame it from a 38° look-down, at a distance of 1.4 × the result's extent (clamped between 1.8 and 60 km).
  - A label is placed and the shadow probe runs at that point.

### 7.6 3D compass

- A CSS-3D disc with `perspective`: `rotateX(tilt) rotateZ(−heading)`, with tilt capped at 52° (Cesium uses pitch + 90; ArcGIS uses `camera.tilt`).
- An SVG rose with the north needle and an orange sun marker at the current solar azimuth, hidden at night.
- A readout of the 16-point bearing and degrees. Clicking it rotates the view to face north about the view centre.

---

## 8. Engine adapters

### 8.1 Cesium build

**Terrain: `LinzTerrainProvider`**
- Geographic tiling scheme, 65 × 65 vertex grid per tile, sampled with a 1-cell border for normals.
- Builds `QuantizedMeshTerrainData` directly, with oct-encoded vertex normals computed from central differences and converted from east-north-up to Earth-centred coordinates.
- Bounding sphere, oriented box, horizon-occlusion point and skirts are all supplied.
- Tiles outside New Zealand get a flat 9 × 9 grid with no network request.

**Imagery:** a LINZ Web Mercator `UrlTemplateImageryProvider`.

**Lighting and shadows**
- `shadows: true`, `terrainShadows: ENABLED`, `globe.enableLighting`, and `requestRenderMode` (render on demand).
- Shadow map size from the quality setting (4096, 2048 or 1024), soft shadows on High.
- Shadow bias tuned for buildings: `_primitiveBias` `normalOffsetScale` 0.8, `depthBias` 2.5e-4, `normalShadingSmooth` 0.35. These prevent stripes on roofs and walls.

**Buildings:** each tile becomes one `Primitive` with hand-built geometry:
- Every wall is its own quad with one outward horizontal normal.
- Roofs are triangulated with `PolygonPipeline.triangulate` (earcut) and use an "up" normal.
- One instance for measured buildings and one for assumed ones.
- Cesium's own extruded `PolygonGeometry` is avoided: it blends normals around corners, which lights the two triangles of a wall differently.

**Haze:** a single full-screen post-process pass. Each view ray's distance comes from the depth texture (raw value through `czm_windowToEyeCoordinates`), integrated analytically through an exponential height-fog layer. The layer is referenced to the LINZ ground under the camera and limited to a radius. Sun glow uses Henyey–Greenstein scattering (g = 0.72).

### 8.2 ArcGIS build

**Loading:** `<script type="module" src="https://js.arcgis.com/5.1/">`, then `$arcgis.import([...])`. A test hook (`window.__ARCGIS_BUNDLE`) loads a local esbuild bundle instead, for offline testing.

**Terrain:** `BaseElevationLayer.createSubclass` with `TileInfo.create({ size: 256, numLODs: 17 })` in Web Mercator. `fetchTile` reuses the elevation pipeline and resamples to the 257 × 257 grid ArcGIS expects. It honours `options.signal` (cancelled requests throw `AbortError`), and vertical exaggeration is applied to the values.

**View**
- `SceneView` in global mode. `qualityProfile` comes from the quality setting; it is fixed at start-up, so changing it reloads the page.
- `ui.components: []`; the app draws its own compass and credits ArcGIS ("Powered by Esri").
- `esriConfig.request.useIdentity = false`, so a secured service fails quietly instead of showing a sign-in box.

**Buildings**
- **Default:** the Esri 3D Buildings `SceneLayer` with a flat mesh-fill renderer. If it fails to load (for example, an API key is needed), the app shows a toast and switches to LINZ buildings.
- **LINZ source:** one client-side `FeatureLayer` with fields `oid`, `ext` and `est`. Polygon z is the base height and an extrude size variable uses `ext` metres. Rings are ordered for ArcGIS: exterior clockwise, holes anticlockwise.
- **Edits:** features are added and removed per tile through serialised `applyEdits` calls.

**Cast shadows: custom `RenderNode`.** ArcGIS's built-in shadows are switched off (`directShadowsEnabled: false`): its terrain casts no shadows and its building shadows are faint.
- **CPU, rebuilt when the view settles and moves:** two `R32F` height grids centred on the view, sized by quality (1024² or 512²).
  - Near grid: 1.5–4 km across (4 × height above ground). Terrain plus LINZ building tops are rasterised in.
  - Far grid: 2 × the Range setting, terrain only.
  - Heights are stored in a local east-north-up frame with Earth curvature subtracted (`h − r² / 2R`).
  - Terrain-only grids are uploaded first, and buildings are added when their tiles arrive.
- **GPU, every frame, consuming `composite-color` and `normals`:**
  1. Rebuild each pixel's position from depth and the inverse projection, and convert it to the local frame. A 3 × 3 matrix (view to local) and the eye position (computed in JavaScript, in doubles) keep precision.
  2. Offset the start point along the surface normal by 1.5 cells, plus 0.3 m.
  3. Ray-march towards the sun for 100–220 steps, with step length `max(0.7 × cell, 0.04 × t)` and a start jittered per pixel to prevent contour bands. Use the near grid while inside it, then the bilinear far grid. Stop early once above the grid's maximum height.
  4. Soften the shadow edge with `min over steps of (q.z − h) / max(0.004 × t, 0.3)`.
  5. `shade = mix(Darkness, 1, visibility × facing)`, where `facing = smoothstep(−0.03, 0.15, N·L)`. Surfaces facing away from the sun take the full Darkness, as in Cesium.
- **Ordering:** the node runs after ArcGIS's atmosphere, so shadows aren't washed out by aerial haze.

**Haze:** maps visibility (2–80 km) to `FoggyWeather.fogStrength` (0–0.7). It is off by default; when off, the weather is `sunny` with `cloudCover: 0`.

---

## 9. Quality and performance

| Level | Cesium | ArcGIS |
|---|---|---|
| High | Shadow map 4096, soft shadows, screen-space error 1.5, 4× MSAA | `qualityProfile: "high"`, 1024² grids, 220 steps |
| Balanced | 2048, hard shadows, error 2.2, 2× MSAA | `"medium"`, 1024², 160 steps |
| Battery | 1024, error 3.2, no MSAA, resolution ×0.8 | `"low"`, 512², 100 steps |

- **Auto:** High on desktops with at least 8 cores, Battery on phones, Balanced otherwise. The Cesium build also steps down automatically if over half of 90 consecutive frames take longer than 50 ms.
- **Rendering on demand:** Cesium uses `requestRenderMode`; ArcGIS redraws only when something changes.
- **Off the main thread:** tile decoding runs in workers. Building meshes are built one tile per task, nearest first. The probe and grid builders yield every 64 rows.
- **Memory:** smaller tile caches on touch devices.

---

## 10. Persistence

Only `localStorage`, with every access wrapped in try/catch so the app works without it:

| Key | Contents |
|---|---|
| `atarangi.linzKey` | LINZ API key |
| `atarangi.arcgisKey` | Optional ArcGIS API key |
| `atarangi.bldSource` | Buildings source: `esri` or `linz` |
| `atarangi.arcgis.quality` | Manual quality level |

There is no user data and nothing is sent to any server other than tile, geocoding and CDN requests.

---

## 11. Robustness and environment quirks

1. **Worker shim (`file://` pages and sandboxed previews):** Cesium loaded from a CDN starts its workers from `blob:` module URLs, which `file://` pages refuse. A small shim placed before Cesium loads does three things:
   - subclasses `Blob` to remember the text of string blobs
   - wraps `URL.createObjectURL` to record which URL holds which text
   - wraps `Worker` to start module workers from an equivalent `data:` URL instead
2. **Blocker dialogs** with plain-language fixes for:
   - Cesium or ArcGIS failing to load
   - a render error (with a specific message for blocked workers)
   - LINZ being unreachable (the first 6 tile requests all fail)
   - a rejected API key
3. **Error containment:** each building tile's `Primitive.update` is wrapped so one bad footprint hides its tile instead of stopping the globe.
4. **Height above ground:** taken from the picked view centre, or from LINZ tiles under the camera. `globe.getHeight` is avoided because it can land on tile skirts and return wrong values.
5. **Building checks:** buildings re-check once terrain loading finishes, so a check that ran before the ground was known is corrected.
6. **Naming:** the ArcGIS `Map` class is imported as `EsriMap`, so it doesn't hide JavaScript's built-in `Map`.

---

## 12. Testing approach

There is no automated test suite. Development used a headless Chromium harness (Playwright, WebGL through SwiftShader) that:
- intercepts all network traffic, serving CesiumJS or a local esbuild bundle of ArcGIS SDK 5.1.27 from disk
- generates **mock LINZ tiles** on the fly:
  - terrain-RGB from analytic mountains (Aoraki, Tongariro, Fiordland) over a land mask
  - a DSM with buildings added
  - MVT `buildings` tiles (made with `mapbox-vector-tile`) for a mock Wellington CBD: a 120 m tower, a courtyard block, a rotated terrace row and a building missing from the LiDAR
  - Photon and Nominatim responses, including a non-NZ result
- runs scripted actions (set time, fly the camera, run the probe, take screenshots), with debug shader views for position, normals and mask
- checks the solar maths, time-zone handling and the MVT decoder separately with Node

**Reference checks to repeat after changes**
- A probe in the gap beside the mock tower at 5 pm on 11 Nov reports *Building shadow* with about 2 h 10 m of direct sun, in both builds.
- Terrain shadows at 6:30 pm over Aoraki agree with the probe's verdict for points inside and outside the shadow.
- Real LINZ and Esri services should be checked manually in a browser, because the harness can't reach them.

---

## 13. Known limitations

- **Buildings:**
  - Every building is a flat-topped block (no roof pitch or setbacks).
  - Trees overhanging a building can inflate its LiDAR height; buildings newer than the survey get an assumed 4 m.
- **Shadows:**
  - Rendered shadows reach only the Range (Cesium shadow map) or the far grid (ArcGIS). The probe goes out to 80 km.
  - In the ArcGIS build, shadows always come from LINZ footprints and heights, so they can differ slightly from Esri building shapes. Buildings beyond about 2 km cast no rendered shadows.
- **Coverage:** the Chatham Islands are excluded from terrain and search.
- **Geocoding:** Photon and Nominatim are free community services with fair-use limits; heavy public use needs a paid or self-hosted geocoder.
- **Weather:** not modelled in the live builds. A separate prototype (clouds with ground shadows, rain, fog) exists as a local test.

## 14. Attribution and licensing

- **On the map and in the panel:** "© Toitū Te Whenua LINZ, CC BY 4.0" and "© OpenStreetMap contributors, ODbL".
- **ArcGIS build:** "Powered by Esri", as the SDK requires. Use of Esri services follows Esri's terms.
- **Libraries:** CesiumJS is Apache 2.0. The ArcGIS Maps SDK for JavaScript follows Esri's licensing terms.
