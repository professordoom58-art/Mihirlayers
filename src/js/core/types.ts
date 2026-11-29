/**
 * Shared, runtime-free types for the Mihirlayers panel <-> mapcomp bridge.
 *
 * This module is imported by three very different runtimes:
 *  1. the CEP panel (React + Vite, chrome74),
 *  2. the ExtendScript host (ES3, compiled through Babel),
 *  3. node-only tooling (tile renderer, verification scripts).
 * It therefore contains types only — no values, no imports.
 */

/* -------------------------------------------------------------------------- */
/* Geometry                                                                   */
/* -------------------------------------------------------------------------- */

/** A geographic coordinate in WGS84 degrees. */
export interface LngLat {
  lng: number;
  lat: number;
}

/** A point in "world pixel" space (Web Mercator, y grows to the south). */
export interface Point {
  x: number;
  y: number;
}

/** A rectangle in world pixel space. */
export interface Rect extends Point {
  width: number;
  height: number;
}

/** A width/height pair in pixels. */
export interface Size {
  width: number;
  height: number;
}

/** Axis aligned geographic bounds in WGS84 degrees. */
export interface LngLatBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/* -------------------------------------------------------------------------- */
/* Camera view                                                                */
/* -------------------------------------------------------------------------- */

/**
 * A complete camera snapshot. This is the single source of truth that travels
 * from the preview map to the MapPivot sliders and back again.
 *
 * Units: `lng`/`lat` degrees, `zoom` MapLibre zoom (512px tiles),
 * `bearing` degrees clockwise from north, `pitch` degrees from nadir.
 */
export interface MapView {
  lat: number;
  lng: number;
  zoom: number;
  bearing: number;
  pitch: number;
}

/** A `MapView` sampled at a specific time (seconds) inside a mapcomp. */
export interface ViewSample extends MapView {
  time: number;
}

/* -------------------------------------------------------------------------- */
/* Tiles                                                                      */
/* -------------------------------------------------------------------------- */

/** A canonical (normalised) slippy-map tile address. */
export interface TileCoord {
  z: number;
  /** Normalised into `[0, 2^z)`, i.e. already wrapped across the antimeridian. */
  x: number;
  y: number;
}

/**
 * A tile that the camera actually needs, plus the world-pixel placement data
 * required to rebuild it as an AE 3D layer.
 */
export interface VisibleTile extends TileCoord {
  /** Stable cache key, `<z>_<x>_<y>`, also embedded in the PNG file name. */
  key: string;
  /**
   * Un-wrapped tile-x index: may be `< 0` or `>= 2^z` when the view crosses the
   * antimeridian. `x` above is always normalised, this keeps the tile's real
   * position in the row so it can be placed continuously across ±180°.
   */
  worldTileX: number;
  /** Left edge in world px at this tile's own zoom (may be outside `[0, worldSize)`). */
  worldX: number;
  /** Top edge in world px at this tile's own zoom. */
  worldY: number;
  /** Pixel size of the tile image on disk (`tileSize`, usually 512). */
  tileSize: number;
  /** World pixel size of the whole map at `z` (`tileSize * 2^z`). */
  worldSize: number;
  /** Geographic extent of the tile. */
  bounds: LngLatBounds;
}

/** The rectangular tile range that covers a view. */
export interface TileRange {
  z: number;
  tileSize: number;
  /** Inclusive, normalised. */
  minX: number;
  maxX: number;
  /** Inclusive, clamped to the valid latitude band. */
  minY: number;
  maxY: number;
  count: number;
}

/* -------------------------------------------------------------------------- */
/* Mapcomp <-> host contract                                                  */
/* -------------------------------------------------------------------------- */

/** Names/values that must agree between the panel and the ExtendScript host. */
export interface MapcompConfig {
  /** Pixel size of the tile images (512 for OpenFreeMap liberty). */
  tileSize: number;
  /**
   * Zoom level whose world-pixel space the MapPivot works in. All tiles are
   * repositioned into this space, so the value only affects numeric precision.
   */
  refZoom: number;
  /** `tileSize * 2^refZoom`: full width of the world in the pivot's space. */
  globalMapSize: number;
}

/** Returned by `createMapcomp`. */
export interface MapcompInfo extends MapcompConfig {
  compId: number;
  compName: string;
  width: number;
  height: number;
  duration: number;
  fps: number;
  frameRate: number;
  /** Name of the 3D null that carries the five sliders. */
  mapPivotLayerName: string;
}

/** One PNG tile that should become a 3D layer inside a mapcomp. */
export interface TileLayerSpec extends TileCoord {
  /** Absolute path to the cached PNG on disk. */
  filePath: string;
  /** Pixel size of the PNG (square). */
  tileSize: number;
  /** Tile zoom; `z` is repeated here so the host never has to guess. */
  zoom: number;
  /**
   * Un-wrapped tile-x index (may be negative or >= 2^z). The host places the
   * layer at this index instead of the normalised `x`, so tiles stay continuous
   * across the antimeridian instead of jumping to the other side of the world.
   * Omit (or equal `x`) for ordinary tiles.
   */
  worldTileX?: number;
  /**
   * First composition time (seconds) at which the camera needs this tile.
   *
   * The host trims the layer's in-point to this (padded for the crossfade), so a
   * 300-tile comp does not evaluate every tile's opacity expression on every
   * frame — the difference between smooth scrubbing and a stalled After Effects.
   */
  firstVisibleTime?: number;
  /** Last composition time (seconds) at which the camera needs this tile. */
  lastVisibleTime?: number;
}

/** Result of `addTilesToMapcomp`. */
export interface AddTilesResult {
  compId: number;
  added: number;
  updated: number;
  skipped: number;
  removed: number;
  layerNames: string[];
  /** PNG-sequence layers removed because the modes never coexist. */
  sequenceRemoved?: number;
}

/** Result of `analyseMapcomp`. */
export interface AnalyseResult {  compId: number;
  samples: ViewSample[];
  startTime: number;
  endTime: number;
  frameRate: number;
  /** Per-sample zoom range, convenient for choosing tile zooms. */
  minZoom: number;
  maxZoom: number;
}

/** Slider control names on the MapPivot null. */
export type SliderName = "Latitude" | "Longitude" | "Zoom" | "Bearing" | "Pitch";

/** Active mapcomp state, used by the panel's "Sync from AE" action. */
export interface ActiveMapcomp {
  compId: number;
  compName: string;
  view: ViewSample;
}

/** Optional overrides for `createMapcomp`. */
export interface MapcompOptions {
  /** Pixel size of the tile images that will be laid into the comp. */
  tileSize?: number;
  /** Zoom level whose world-pixel space the MapPivot works in. */
  refZoom?: number;
}

/** How view keyframes are eased on the five sliders. */
export type ViewInterpolation = "linear" | "smooth";

/** Optional settings for `setViewKeyframe`. */
export interface SetViewOptions {
  /** Time in seconds. Defaults to the comp's current time. */
  time?: number;
  /** Keyframe easing. Defaults to `"smooth"` (AE bezier). */
  interpolation?: ViewInterpolation;
}

/** Optional settings for `addTilesToMapcomp`. */
export interface AddTilesOptions {
  /** Remove tile layers whose tile is no longer in the supplied set. */
  removeStale?: boolean;
  /** Tint each tile layer's label by zoom, to make the pyramid readable. */
  labelByZoom?: boolean;
  /** Crossfade adjacent zoom levels by MapPivot zoom. Defaults to true. */
  crossfadeZoom?: boolean;
  /**
   * Project-folder name for the imported footage. Defaults to `<comp> Tiles`; the
   * heightmap comp passes `<comp>_Heightmap` so the two pyramids stay separate.
   */
  folderName?: string;
}

/* -------------------------------------------------------------------------- */
/* GeoJSON drawing                                                            */
/* -------------------------------------------------------------------------- */

/** Structural GeoJSON types: the host never imports the geojson package. */
export interface GeoJsonGeometryLike {
  type: string;
  coordinates?: unknown;
  geometries?: unknown[];
}

export interface GeoJsonFeatureLike {
  type: "Feature";
  properties?: Record<string, unknown> | null;
  geometry?: GeoJsonGeometryLike | null;
}

export interface GeojsonLike {
  type: string;
  features?: GeoJsonFeatureLike[];
  properties?: Record<string, unknown> | null;
  geometry?: GeoJsonGeometryLike | null;
  coordinates?: unknown;
}

/** Alias of `Point`, used by the drawing code for readability. */
export type WorldPoint = Point;

/** RGB channels in 0..1 (After Effects colour format). */
export type RgbColor = [number, number, number];

export interface DrawStyleOptions {
  fill: boolean;
  fillColor: RgbColor;
  /** 0..100 */
  fillOpacity: number;
  stroke: boolean;
  strokeColor: RgbColor;
  /** 0..100 */
  strokeOpacity: number;
  /**
   * Stroke width in **screen** pixels (not world pixels): the shape layer
   * divides it by MapPivot's scale through an expression, so a border keeps the
   * same on-screen weight from a country-wide view down to a city block.
   */
  strokeWidth: number;
  closePath: boolean;
  /** Dashed stroke. Dash/gap lengths default to multiples of `strokeWidth`. */
  dashed?: boolean;
  /** Dash length in screen px (default `strokeWidth * 3`). */
  dashLength?: number;
  /** Gap length in screen px (default `strokeWidth * 2`). */
  dashGap?: number;
}

export interface DrawOptions extends Partial<DrawStyleOptions> {
  /** Ramer–Douglas–Peucker tolerance in world px. 0 disables simplification. */
  simplifyTolerance?: number;
  /**
   * Adds a Trim Paths operator to every vector group. `0` (the default) leaves
   * End at 100% so the border is visible immediately and ready to keyframe;
   * any larger value animates Start -> End over that many seconds.
   */
  trimDuration?: number;
  /** Trim start percentage (default 0). */
  trimStart?: number;
  /** Use linear trim keys instead of bezier. Default false. */
  trimLinear?: boolean;
  /** Start time in seconds (defaults to the comp's current time). */
  startTime?: number;
  /** Layer name prefix. Default "draw_". */
  layerPrefix?: string;
}

export interface DrawResult {
  compId: number;
  layers: string[];
  vertices: number;
}

/* -------------------------------------------------------------------------- */
/* Routes (flight arcs / road routes)                                         */
/* -------------------------------------------------------------------------- */

/**
 * Options for `drawRoute()`.
 *
 * A route draws as one open, stroke-only shape layer (reusing the centred-vertex
 * + zoom-compensated stroke pipeline), optionally with an unparented 2D null
 * that rides the Trim Paths reveal so an icon can be parented to it.
 */
export interface RouteOptions extends Partial<DrawStyleOptions> {
  /** Name suffix: layers become `route_<name>` and `route_icon_<name>`. */
  name?: string;
  /** Animate Trim Paths End 0 -> 100 over this many seconds (0 = static). */
  trimDuration?: number;
  /** Start time of the reveal in seconds (defaults to the comp playhead). */
  startTime?: number;
  /** Linear trim keys instead of Easy Ease. Default false (bezier). */
  trimLinear?: boolean;
  /** Add the auto-orienting icon null. Default true. */
  addIconNull?: boolean;
  /** Layer name prefix for the route shape layer. Default "route_". */
  layerPrefix?: string;
  /** Simplify tolerance in world px (0 disables). */
  simplifyTolerance?: number;
}

export interface RouteResult {
  compId: number;
  routeLayer: string;
  /** Null when `addIconNull` was false. */
  iconLayer: string | null;
  vertices: number;
}

/* -------------------------------------------------------------------------- */
/* Finalize modes                                                             */
/* -------------------------------------------------------------------------- */

/**
 * How Finalize turns the camera animation into After Effects footage.
 *
 * - `sequence` renders one PNG per frame and imports it as a single 2D layer:
 *   flat RAM, no per-layer expression cost, instant scrubbing.
 * - `tiles` is the legacy 3D tile pyramid parented to MapPivot: re-renderable
 *   geometry that stays sharp at any zoom, at the cost of hundreds of layers.
 */
export type FinalizeMode = "sequence" | "tiles";

export const DEFAULT_FINALIZE_MODE: FinalizeMode = "sequence";

/** Normalises any stored/typed value to a supported mode. */
export const normaliseFinalizeMode = (value: unknown): FinalizeMode =>
  value === "tiles" ? "tiles" : DEFAULT_FINALIZE_MODE;

/** One evaluated camera frame, straight from the MapPivot sliders. */
export interface FrameSample {
  /** 0-based frame index (`frameIndex / fps` is the comp time). */
  frameIndex: number;
  lat: number;
  lng: number;
  /** Comp zoom (the value the MapPivot sliders hold), not preview zoom. */
  zoom: number;
  bearing: number;
  pitch: number;
}

export interface SequenceImportOptions {
  /** Layer name. Default "map_sequence". */
  layerName?: string;
  /** Project folder name. Default `<comp>_Sequence`. */
  folderName?: string;
  /** Remove legacy `tile_*` layers so the modes never stack. Default true. */
  removeTiles?: boolean;
}

export interface SequenceImportResult {
  compId: number;
  compName: string;
  layerName: string;
  footageName: string;
  /** Frame count reported by the imported sequence's source. */
  frames: number;
  fps: number;
  /** Tile layers removed because they belong to the legacy mode. */
  tilesRemoved: number;
}

/* -------------------------------------------------------------------------- */
/* Snapped labels                                                             */
/* -------------------------------------------------------------------------- */

export interface LabelOptions {
  fontSize?: number;
  /** RGB 0..1. */
  color?: RgbColor;
  /** Optional dark box behind the text. */
  background?: boolean;
  /** Draw a small dot at the exact coordinate, with the label above it. */
  pinDot?: boolean;
  /** Vertical offset of the text above the pin, in comp px. */
  offsetY?: number;
  /** Which native callout template to build. Default "minimal". */
  template?: LabelTemplate;
  /** Accent colour (RGB 0..1) for the pill border, leader line and badge bar. */
  accentColor?: RgbColor;
}

/**
 * Native callout styles. Every one is built from ordinary AE layers driven by
 * `sourceRectAtTime`, so the user can restyle or retype them afterwards.
 */
export type LabelTemplate = "minimal" | "pill" | "leader" | "badge";

export interface LabelResult {
  compId: number;
  labelLayer: string;
  pinLayer: string | null;
  /** Helper layers (pill / leader / badge plate and bar), if any. */
  calloutLayers?: string[];
  lng: number;
  lat: number;
}

/* -------------------------------------------------------------------------- */
/* Heightmap comp (AWS Terrarium)                                             */
/* -------------------------------------------------------------------------- */

export interface HeightmapOptions {
  /** Optional comp name override; defaults to `<source> [Heightmap]`. */
  name?: string;
  /** Elevation window that maps to black … white, in meters. */
  minElevation?: number;
  maxElevation?: number;
  /** Remove heightmap tile layers that are no longer needed. Default true. */
  removeStale?: boolean;
}

export interface HeightmapResult {
  compId: number;
  compName: string;
  /** True when an existing `[Heightmap]` comp was reused instead of created. */
  reused: boolean;
  /** Number of heightmap tile layers in the comp after placement. */
  tileLayers: number;
  minElevation: number;
  maxElevation: number;
}
