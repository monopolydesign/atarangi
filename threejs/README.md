# Ātārangi: three.js build (proof of concept)

A realistic-rendering experiment that uses the same LINZ data as the Cesium and ArcGIS builds (see `../SPEC.md`), rendered with three.js and takram's three-geospatial libraries. It opens on Matairangi / Mt Victoria at sunset with partial cloud cover.

Live: `https://monopolydesign.github.io/atarangi/threejs/`

## What's in it

- **Data:** LINZ aerial imagery, DEM/DSM terrain-RGB and building outlines from `topographic-v2`. Building heights are the 80th percentile of DSM − DEM inside each footprint. The DSM − DEM difference outside footprints becomes tree canopy. The LINZ key scheme is shared with the main app through the same `localStorage` key.
- **Terrain:** z16 tiles with buildings and canopy for about 3.7 km around the summit, then z14 and z12 rings out to about 25 km, curved with the earth.
- **Atmosphere:** `@takram/three-atmosphere` draws the sky and lights the land in post-processing. Its shader is patched so the alpha channel (shadow-map visibility) gates the direct sun term, which lets terrain and buildings cast shadows inside its lighting model. A second shadow map with no light intensity covers far hills.
- **Clouds:** `@takram/three-clouds` volumetric clouds, including their shadows and light shafts. The cloud textures load from jsDelivr.
- **Water:** a physically based material with per-pixel analytic ripples that fade into roughness with distance. It writes alpha = −1 so the post-processing pass treats it as already lit.

## Build

`index.html` is a single self-contained bundle. To rebuild it from `src/`:

```
cd threejs
npm install
npm run build
```
