# Mihirlayers

An open-source, clean-room After Effects **CEP** mapping extension, built on
[Bolt CEP](https://github.com/hyperbrew/bolt-cep) (Vite + React + TypeScript) and
MapLibre GL JS with free [OpenFreeMap](https://openfreemap.org) vector tiles
(`https://tiles.openfreemap.org/styles/liberty`).

## Architecture: Tile-Layer Cache + 3D MapPivot

We deliberately **do not** render a full-frame PNG sequence. Instead:

1. **The panel** plans which square map tiles a camera move needs and renders
   only those, once, into a local PNG cache.
2. **After Effects** interpolates the camera natively. A single 3D null,
   `MapPivot`, carries five slider controls (`Latitude`, `Longitude`, `Zoom`,
   `Bearing`, `Pitch`). Three Web Mercator expressions turn those five numbers
   into geometry, so panning/zooming/rotating costs nothing per frame:

   | Property     | Expression |
   | ------------ | ---------- |
   | Anchor Point | projected world pixel of (lng, lat) at `refZoom` |
   | Scale        | `100 * 2^(zoom - refZoom)` |
   | Orientation  | `[pitch, 0, -bearing]` |

3. **Tiles** are imported as ordinary 3D image layers parented to `MapPivot`,
   positioned in world-pixel space. Neighbouring tiles abut seamlessly because
   every tile is placed on one integer world grid.

Because Layer Space Transforms do the work, the comp stays editable: scrub the
timeline at full speed, change the style, re-finalize, or delete tiles you don't
need.

## Layout

```
src/
  js/
    core/
      types.ts        # shared panel <-> host contract (types only)
      projection.ts   # Web Mercator + camera frustum -> tiles (ES3-safe)
    main/
      App.tsx         # panel UI (MapLibre preview lands here next)
      index.tsx       # panel entry
    lib/              # Bolt CEP runtime (evalTS, CSInterface, node globals)
  jsx/
    index.ts          # ExtendScript entry, exposes modules on $.global[ns]
    aeft/
      aeft.ts         # re-exports everything callable via evalTS
      mapcomp.ts      # createMapcomp / setViewKeyframe / analyseMapcomp / addTilesToMapcomp
tools/
  verify-projection.ts # golden-value checks for the projection maths
```

`projection.ts` is bundled into **both** runtimes, so it is written to ES3
rules: no `Array.prototype.map/filter`, no `for..of`, no `Object.keys/assign`.
The AE expressions it feeds are strings evaluated by After Effects, so they use
nothing but ES3 `Math` (`log`, `sin`, `pow`, `min`, `max`).

## Commands

```bash
npm install
npm run typecheck        # panel (stubbed host types) + ExtendScript (real AE types)
npm run typecheck:jsx    # ExtendScript only: tsc -p tsconfig.jsx.json
npm run verify:projection # 101 golden-value projection checks
npm run build            # dist/cep (panel + CSXS manifest + jsx bundle)
npm run symlink          # link dist/cep into the CEP extensions folder
npm run watch            # rebuild panel on change (dev server for HMR)
npm run proxy            # standalone Node tile proxy on 127.0.0.1:17420
```

### Installing into After Effects (Windows, local dev)

```powershell
powershell -ExecutionPolicy Bypass -File tools\install-dev-windows.ps1
```

The script builds the panel, sets `PlayerDebugMode = 1` for
`HKCU:\Software\Adobe\CSXS.10` … `CSXS.13` (unsigned CEP extensions are ignored
without it), and junctions
`%APPDATA%\Adobe\CEP\extensions\com.mihirlayers.cep` to `dist\cep`, so every
`npm run build` lands in AE without copying. Pass `-SkipBuild` to skip the build
step. Restart After Effects afterwards, then open **Window > Extensions >
Mihirlayers**.

### TypeScript projects

| Config | Covers | Types |
| --- | --- | --- |
| `tsconfig.json` / `tsconfig-build.json` | panel (`src/js`, `src/shared`) | DOM + Vite; host bridged via the `@esTypes` stub |
| `tsconfig.jsx.json` | whole ExtendScript layer (`src/jsx`, `src/js/core`, `src/shared/ns.ts`) | `types-for-adobe` AfterEffects 22.0 + shared globals, `noLib`, `noEmit` |

`src/jsx/aeft/tsconfig.json` and `src/jsx/tsconfig.json` only exist so editors
pick up the right settings per folder; both extend `tsconfig.jsx.json`, so there
is a single source of truth. `tsc -p tsconfig.jsx.json` passes with zero errors.

The ExtendScript layer deliberately imports the namespace from
`src/shared/ns.ts` rather than `src/shared/shared.ts`, because the latter pulls
`cep.config.ts` (and therefore Vite/DOM types) into the ES3 host program.

## Phase 1 status

| Module | State |
| --- | --- |
| `src/js/core/projection.ts` | done — `projectCoordinate`, `tileToBounds`, `getVisibleTiles`, frustum footprint, antimeridian wrap |
| `src/js/core/tileRenderer.ts` | done — pooled offscreen MapLibre maps (max 4), settle wait + 15s timeout, PNG disk cache, abortable batch render, `disposePool()` |
| `src/js/providers/styles.ts` | done — 5 keyless OpenFreeMap styles, Esri satellite, Terrarium elevation, in-memory label/water/land tweaks |
| `src/js/providers/geocoder.ts` | done — Photon (Komoot) with Nominatim fallback + boundary polygons |
| `src/jsx/aeft/mapcomp.ts` | done — `createMapcomp`, `getMapcompInfo`, `getMapcompView`, `setViewKeyframe`, `analyseMapcomp`, `getActiveMapcompView`, `getProjectCacheDir` |
| `src/jsx/aeft/tiles.ts` | done — `addTilesToMapcomp` (idempotent), stale-tile cleanup, zoom-level opacity crossfades, visibility-window trimming + shy layers |
| `src/jsx/aeft/sequence.ts` | done — `importSequenceToMapcomp` (ImportOptions sequence → one `map_sequence` layer, modes never stack) |
| `src/js/core/sequenceRenderer.ts` | done — frame-by-frame PNG sequence render from one offscreen MapLibre map |
| `src/jsx/aeft/draw.ts` | done — GeoJSON → native AE Shape Layers (Polygon/MultiPolygon/LineString/MultiLineString, RDP simplify, optional Trim Paths) |
| `src/jsx/aeft/labels.ts` | done — snapped text labels + pin dots driven by Latitude/Longitude sliders + `toComp` expression |
| `src/js/main/App.tsx` | done — search → fly-to → Draw Border / Add Label, 16:9 frame overlay, globe/mercator + 3D terrain preview, style tweaks, bottom dock with progress + Cancel |
| `tools/install-dev-windows.ps1` | done — PlayerDebugMode + junction install |

### Finalize pipeline

Two modes, chosen in **⚙ Settings → Finalize Mode** and stored in
`mihirlayers.settings.v1` as `finalizeMode`.

**PNG Sequence (default, `"sequence"`)** — one 2D layer, flat RAM, no expressions:

```
sampleCompFrames(compId)           // host: MapPivot sliders at t = f / fps, AE easing baked in
  -> renderMapSequence({...})      // panel: one offscreen MapLibre map at comp size, frame by frame
  -> importSequenceToMapcomp(...)  // host: ImportOptions.sequence -> map_sequence layer
```

Frames land in `<cache>/sequences/<comp>_<styleCacheId>/frame_00000.png …`, are
recreated on every run, and the layer sits above `MapPivot` and below every
overlay. Rendering is one map at comp resolution (`preserveDrawingBuffer`,
`pixelRatio: 1`, `fadeDuration: 0`), so memory stays about one frame wide however
long the move is.

**3D Tile Layers (legacy, `"tiles"`)** — re-renderable geometry:

```
analyseMapcomp(compId, 3)          // host: evaluated slider values across the work area
  -> planTiles(samples, w, h)      // panel: union of getVisibleTiles() per sample
  -> renderTilesToCache(...)       // panel: 4 renderers, cache hit skips the GPU entirely
  -> addTilesToMapcomp(compId, ..) // host: import PNGs as 3D layers parented to MapPivot
```

The modes never stack: importing a sequence removes legacy `tile_*` layers, and
`addTilesToMapcomp()` removes `map_sequence` first. Tile layers are trimmed to
the window they are actually needed (`inPoint`/`outPoint`, ±0.5 s) and marked
shy, so a 300-tile move can be scrubbed without stalling AE.

Tiles are cached in `<home>/Mihirlayers/tiles` as
`<styleId>_<tileSize>_<z>_<x>_<y>.png`. Re-running Finalize after nudging a
keyframe only renders the tiles that are genuinely new. The `Max tiles per
finalize` cap applies to this mode only.

Host functions are called from the panel with the type-safe bridge:

```ts
import { evalTS } from "../lib/utils/bolt";

const info = await evalTS("createMapcomp", "Mapcomp 1", 1920, 1080, 10, 30, {
  tileSize: 512,
  refZoom: 12,
});
```

## Notes and constraints

- **Host requirement**: the manifest declares `AEFT [23.0, 99.9]` and the panel is built for `chrome88`, because MapLibre GL JS 5 needs a modern Chromium (CEP 11+).
- **Worker (CEP `file://` gotcha)**: CEP loads panels from `file://`, where
  `new Worker("file:///…")` throws a `SecurityError` and every map stays blank.
  maplibre-gl 6 also ships its worker as a separate ES module (`no inlining`), and
  the bundle still contains a top-level `export`, so it must run as a **module**
  worker. `configureMapLibreWorker()` therefore imports
  `maplibre-gl/dist/maplibre-gl-worker.mjs?raw`, wraps it in a `Blob` and hands
  MapLibre `URL.createObjectURL(blob)`. `blob:` workers inherit the document's
  origin and are always allowed in CEF, and the URL is never revoked because
  MapLibre spawns one worker per map.
- **CEF flags**: the manifest carries `--enable-nodejs`, `--mixed-context`,
  `--allow-file-access-from-files` and `--ignore-certificate-errors`. The last
  two exist purely for CEP: without the first, the panel's own CSS/asset loads
  can be rejected; without the second some CEF builds drop every TLS tile
  request to OpenFreeMap/Esri without surfacing an error.
- **No DevTools inside AE**: `map.on("error")` pushes every MapLibre failure
  (worker, WebGL, 4xx tiles, bad style) into `status` *and* into the red
  `.ml-alert` strip above the dock, so a broken panel explains itself.
- **Buttons never wait on the map**: `New Mapcomp`, search and the keyframe/
  finalize path are enabled from mount. Only the style/terrain controls need a
  live map instance.
- **CEF network (status 0)**: AE's CEF fails direct `https` `fetch()` calls with
  `AJAXError: Failed to fetch (0)` and no reason. Every request is therefore
  routed through a loopback proxy (`http://127.0.0.1:<port>/proxy?url=…`) and
  Node's own `https` does the real request. MapLibre gets it via
  `transformRequest` (preview map *and* the offscreen pool), and
  `styles.ts`/`geocoder.ts` route their fetches through `proxify()` too. It only
  starts when `window.cep`/`cep_node` exist, so `npm run dev` in a browser is
  unaffected (verified: identical render with and without the proxy). Upstream
  failures come back as `502 {"error":"ENOTFOUND: …"}` and are also pushed into
  the red strip, which is how you see the real cause instead of status 0.
- **Firewalled `CEPHtmlEngine.exe`**: on hosts where the panel's own process has
  no internet but `node.exe` does, run `npm run proxy`
  (`tools/tile-proxy.mjs`, port `17420`, override with `MIHIRLAYERS_PROXY_PORT`).
  `ensureLocalProxy()` probes `GET /health` there with a 400 ms timeout and
  adopts that base URL (so the panel runs an in-process server only when the
  standalone one is not listening). Both proxies pin outbound connections to
  IPv4 (`family: 4`) because IPv6 routes on these machines fail with
  `connect EACCES <ipv6>:443`.
- **Comp lookup by ID, not index** (live-AE bug): `Project.item(n)` takes a
  **1-based index**, while `comp.id` is an item **ID** — so after a project grew
  past the ID, every host call failed with `composition 31 does not exist`, and
  in range it silently returned a *different* item. `findCompById()` now coerces
  `Number(compId)`, prefers `app.project.itemByID(id)`, and falls back to a
  1-based scan comparing `item.id`. `getCompById()` / `compExists()` build on it.
- **Boundary polygons (Draw Border)** (live-AE bug): Photon only returns Point
  geometries, and its query was returning HTTP 400 because `layer` accepts one
  value per parameter (a comma list is rejected), so every search silently fell
  back to Nominatim and no polygon was ever available. The layer filter is gone,
  both providers' `osm_type`/`osm_id` are kept on the result, and
  `fetchBoundaryGeoJson()` resolves the polygon on demand via
  `nominatim/lookup?osm_ids=R…&polygon_geojson=1`, then label search.
- **BYOK (bring your own key)**: the gear button in the style bar stores an
  optional MapTiler key and an optional custom style-JSON URL in
  `localStorage` (`mihirlayers.settings.v1`) — never in the bundle, a source
  file or the .aep. With a key saved, the dropdown gains `MapTiler Dataviz Dark
  / Light`, `MapTiler Hybrid` and `MapTiler Backdrop`
  (`api.maptiler.com/maps/<style>/style.json?key=…`); a custom URL adds `Custom
  Style URL`, whose preset id carries a hash of the URL so changing it cannot
  reuse stale cached tiles. Verified in a browser: switching to
  `maptiler-hybrid` loads the style and shows "© MapTiler © OpenStreetMap
  contributors".
- **Slider controls**: `addProperty("ADBE Slider Control")` returns the effect
  *group*; the value lives in `ADBE Slider Control-0001`. All reads/writes go
  through `sliderValueProperty()` / `findSlider()`, and every slider is added
  before any handle is used (AE invalidates handles when the effect stack
  changes).
- **ES3 hygiene (`src/jsx`)**: no object spread (Babel would emit its spread
  runtime helper, which does not exist in ExtendScript), no `Object` static
  helpers, no `for..of`. `dist/cep/jsx/index.js` is checked for zero
  `_objectSpread` / `Object.keys` / `Object.defineProperty` / `.forEach(`.
- **Labels**: the text layer is 2D and unparented — its Position expression
  projects lng/lat and runs `MapPivot.toComp()`, which already returns *comp*
  space. The pin dot is deliberately unparented for the same reason (parenting
  it applied the pivot transform twice), and the label's upward offset subtracts
  from **Y** (`p - [0, offsetY]`).
- **MultiPolygon**: one shape layer per feature, one `ADBE Vector Group` per
  polygon inside it (island nations no longer produce hundreds of layers); each
  group keeps its outer ring + holes for the even-odd fill rule, and Trim Paths
  is added to every group.
- **Antimeridian**: `VisibleTile.worldTileX` is the *un-wrapped* tile index and
  is passed through `TileLayerSpec.worldTileX`, so `tiles.ts` places tiles
  continuously across ±180° (cache file names and layer names still use the
  normalised `x`, with `_w<index>` appended only when the placement is
  un-wrapped).
- **HiDPI**: captures are taken at `devicePixelRatio`, so cached PNGs may be 1024px for a 512px tile. That is lossless; the host scales each tile layer by its *actual* image width, so tiles still abut exactly.
- `refZoom` (default 12) is the world-pixel space the pivot works in: a
  2,097,152 px world, so AE's 32-bit transforms stay within ~0.25 px. Raise it
  to keep tiles at 100% (sharper) and accept larger coordinates.
- `zoom` slider = MapLibre camera zoom for a 512 px tile world, so the preview
  map and the comp share one number.
- Pitch is clamped to ±85° so the ground plane never degenerates; above ~71°
  the frustum crosses the horizon and the planner falls back to a bounded
  `farDistance` instead of an infinite footprint.
- Attribution: OpenFreeMap/OpenStreetMap attribution must be shown in the
  rendered comp (planned as a timed text layer).
- Not yet verified: nothing here has run inside After Effects — the panel map,
  tile cache and host calls are only checked by types, the build, and the
  projection test suite.
