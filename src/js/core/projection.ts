/**
 * projection.ts — Web Mercator maths for the Tile-Layer Cache + 3D MapPivot
 * architecture.
 *
 * Everything in this file works in "world pixel" space: a square whose width is
 * `tileSize * 2^zoom` pixels, with x growing east and y growing south (the same
 * axis convention as an AE composition, so no flips are ever needed).
 *
 * RUNTIME CONSTRAINT: this module is bundled into the ExtendScript host as well
 * as the CEP panel, so it deliberately avoids ES5+ array methods, `for..of`,
 * `Object` static helpers (keys/assign), `Number.isFinite` and classes. Stick to
 * ES3 primitives when editing.
 *
 * Validation: run `npm run verify:projection` for golden-value checks.
 */

import type {
  LngLat,
  LngLatBounds,
  MapView,
  Point,
  Rect,
  TileCoord,
  TileRange,
  VisibleTile,
} from "./types";

export type {
  LngLat,
  LngLatBounds,
  MapView,
  Point,
  Rect,
  TileCoord,
  TileRange,
  VisibleTile,
};

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/** Latitude limit of the square Web Mercator world. */
export const MAX_LATITUDE = 85.05112878;
export const MIN_LATITUDE = -MAX_LATITUDE;

/** OpenFreeMap `liberty` serves 512px vector tiles. */
export const DEFAULT_TILE_SIZE = 512;

export const MIN_TILE_ZOOM = 0;
export const MAX_TILE_ZOOM = 22;

export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;
export const LN2 = 0.6931471805599453;

/**
 * MapLibre's default vertical field of view. It is derived from a focal length
 * of exactly 1.5 * height, which is what makes `0.5 / tan(fov / 2) === 1.5`.
 */
export const FIELD_OF_VIEW = 2 * Math.atan(1 / 3);
const HALF_FOV_TAN = Math.tan(FIELD_OF_VIEW / 2); // = 1 / 3

/* -------------------------------------------------------------------------- */
/* Scalar helpers                                                             */
/* -------------------------------------------------------------------------- */

export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function isFiniteNumber(value: unknown): boolean {
  return typeof value === "number" && isFinite(value);
}

export function clampLatitude(lat: number): number {
  return clamp(lat, MIN_LATITUDE, MAX_LATITUDE);
}

/** Wraps a longitude into `[-180, 180)`. */
export function wrapLongitude(lng: number): number {
  let l = lng;
  while (l < -180) l += 360;
  while (l >= 180) l -= 360;
  return l;
}

/** Wraps a bearing into `[0, 360)`. */
export function normalizeBearing(bearing: number): number {
  let b = bearing % 360;
  if (b < 0) b += 360;
  return b;
}

/** Pitch is limited to ±85° so the ground plane never becomes degenerate. */
export function clampPitch(pitch: number, maxPitch = 85): number {
  return clamp(pitch, -maxPitch, maxPitch);
}

/** Coerces loose input (e.g. floats from a UI) into a usable camera view. */
export function normalizeView(view: Partial<MapView>): MapView {
  const v = view || {};
  return {
    lng: typeof v.lng === "number" && isFinite(v.lng) ? wrapLongitude(v.lng) : 0,
    lat: typeof v.lat === "number" && isFinite(v.lat) ? clampLatitude(v.lat) : 0,
    zoom: typeof v.zoom === "number" && isFinite(v.zoom) ? clamp(v.zoom, 0, 24) : 0,
    bearing:
      typeof v.bearing === "number" && isFinite(v.bearing)
        ? normalizeBearing(v.bearing)
        : 0,
    pitch:
      typeof v.pitch === "number" && isFinite(v.pitch) ? clampPitch(v.pitch) : 0,
  };
}

/* -------------------------------------------------------------------------- */
/* Zoom <-> world size                                                        */
/* -------------------------------------------------------------------------- */

/** Number of tiles per axis at a zoom level. */
export function tileCount(z: number): number {
  return Math.pow(2, clamp(Math.round(z), MIN_TILE_ZOOM, MAX_TILE_ZOOM));
}

/** Width (and height) of the whole world in pixels at a zoom level. */
export function worldSize(zoom: number, tileSize: number = DEFAULT_TILE_SIZE): number {
  return tileSize * Math.pow(2, zoom);
}

/** Inverse of {@link worldSize}. */
export function worldSizeToZoom(
  size: number,
  tileSize: number = DEFAULT_TILE_SIZE
): number {
  return Math.log(size / tileSize) / LN2;
}

/* -------------------------------------------------------------------------- */
/* Core projection                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Projects a geographic coordinate into world pixel space.
 *
 * `x = ((lng + 180) / 360) * mapSize`
 * `y = (0.5 - ln((1 + sin lat) / (1 - sin lat)) / (4π)) * mapSize`
 *
 * Latitude is clamped to the Mercator limit and `y` is clamped into the world,
 * so the result is always a usable coordinate for an AE layer position.
 */
export function projectCoordinate(lng: number, lat: number, mapSize: number): Point {
  const clampedLat = clampLatitude(lat);
  const sinLat = Math.sin(clampedLat * DEG_TO_RAD);
  const x = ((wrapLongitude(lng) + 180) / 360) * mapSize;
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * mapSize;
  return {
    x: clamp(x, 0, mapSize),
    y: clamp(y, 0, mapSize),
  };
}

/** Inverse of {@link projectCoordinate}. */
export function unprojectCoordinate(point: Point, mapSize: number): LngLat {
  const x = clamp(point.x, 0, mapSize);
  const y = clamp(point.y, 0, mapSize);
  const lng = (x / mapSize) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / mapSize;
  const lat = RAD_TO_DEG * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lng, lat: clampLatitude(lat) };
}

/** Same projection, but for a whole camera view (centre point in world px). */
export function projectView(view: MapView, mapSize: number): Point {
  return projectCoordinate(view.lng, view.lat, mapSize);
}

/* -------------------------------------------------------------------------- */
/* Tile addressing                                                            */
/* -------------------------------------------------------------------------- */

/** Wraps a tile x index across the antimeridian. */
export function wrapTileX(x: number, z: number): number {
  const n = tileCount(z);
  let wrapped = x % n;
  if (wrapped < 0) wrapped += n;
  return wrapped;
}

/** Geographic bounds of a single tile. `x` is wrapped, `y` is clamped. */
export function tileToBounds(z: number, x: number, y: number): LngLatBounds {
  const n = tileCount(z);
  const tx = wrapTileX(x, z);
  const ty = clamp(y, 0, n - 1);
  const west = (tx / n) * 360 - 180;
  const east = ((tx + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.exp(Math.PI * (1 - (2 * ty) / n))) * 2 - Math.PI / 2) * RAD_TO_DEG;
  const south =
    (Math.atan(Math.exp(Math.PI * (1 - (2 * (ty + 1)) / n))) * 2 - Math.PI / 2) * RAD_TO_DEG;
  return { west, south, east, north };
}

/** Stable cache key for a tile (`"z_x_y"`). */
export function tileKey(z: number, x: number, y: number): string {
  return z + "_" + x + "_" + y;
}

/** Prefix shared by every tile layer name inside a mapcomp. */
export const TILE_LAYER_PREFIX = "tile_";

/** AE layer name for a tile (`"tile_z_x_y"`). */
export function tileLayerName(z: number, x: number, y: number): string {
  return TILE_LAYER_PREFIX + tileKey(z, x, y);
}

/* -------------------------------------------------------------------------- */
/* Tile visibility windows (layer in/out points)                              */
/* -------------------------------------------------------------------------- */

/**
 * Slack added to both sides of a tile's visibility window, in seconds.
 *
 * The zoom crossfade ramps a layer in over the zoom step *before* its own level,
 * and expression evaluation is quantised to frames, so a hard cut would pop. Half
 * a second is comfortably more than one frame at any sensible comp frame rate.
 */
export const TILE_WINDOW_PADDING = 0.5;

/** Shortest window a tile may keep, so a flash of visibility still renders. */
export const TILE_WINDOW_MIN_SECONDS = 0.05;

export interface TileTimeWindow {
  /** Layer in-point, in seconds (>= 0). */
  start: number;
  /** Layer out-point, in seconds (<= comp duration). */
  end: number;
}

/**
 * Pads a tile's first/last visible sample into layer in/out points.
 *
 * Trimming tile layers to the window where they actually contribute is what lets
 * After Effects *skip* them entirely while scrubbing: a 300-tile comp otherwise
 * re-evaluates every tile's opacity expression on every frame, which is enough to
 * stall (or crash) AE while keyframes are dragged.
 *
 * The window is clamped to `[0, duration]`, never inverted, and never shorter
 * than `TILE_WINDOW_MIN_SECONDS`.
 */
export function padTileWindow(
  firstVisibleTime: number,
  lastVisibleTime: number,
  duration: number,
  padding: number = TILE_WINDOW_PADDING
): TileTimeWindow {
  const first = isFinite(firstVisibleTime) ? firstVisibleTime : 0;
  const last = isFinite(lastVisibleTime) ? lastVisibleTime : first;
  const spread = isFinite(padding) && padding > 0 ? padding : 0;
  const compDuration = isFinite(duration) && duration > 0 ? duration : last + spread;

  const start = Math.max(0, first - spread);
  let end = Math.min(compDuration, last + spread);

  if (end < start + TILE_WINDOW_MIN_SECONDS) {
    end = Math.min(compDuration, start + TILE_WINDOW_MIN_SECONDS);
  }
  // A comp shorter than the minimum window cannot honour it; keep it monotonic.
  if (end < start) end = Math.min(compDuration, start);
  if (end <= start) end = start + TILE_WINDOW_MIN_SECONDS;

  return { start, end };
}

/** World pixel rect of a tile at its own zoom (x is *not* wrapped here). */
export function tileWorldRect(
  z: number,
  x: number,
  y: number,
  tileSize: number = DEFAULT_TILE_SIZE
): Rect {
  return { x: x * tileSize, y: y * tileSize, width: tileSize, height: tileSize };
}

/** World pixel centre of a tile at its own zoom (x is *not* wrapped here). */
export function tileWorldCenter(
  z: number,
  x: number,
  y: number,
  tileSize: number = DEFAULT_TILE_SIZE
): Point {
  return {
    x: x * tileSize + tileSize / 2,
    y: y * tileSize + tileSize / 2,
  };
}

/** Tile range covering a geographic bounding box at a zoom level. */
export function tileRangeForBounds(bounds: LngLatBounds, z: number): TileRange {
  const n = tileCount(z);
  const nw = projectCoordinate(bounds.west, bounds.north, n);
  const se = projectCoordinate(bounds.east, bounds.south, n);
  const minX = clamp(Math.floor(nw.x), 0, n - 1);
  const maxX = clamp(Math.ceil(se.x) - 1, 0, n - 1);
  const minY = clamp(Math.floor(Math.min(nw.y, se.y)), 0, n - 1);
  const maxY = clamp(Math.ceil(Math.max(nw.y, se.y)) - 1, 0, n - 1);
  return {
    z,
    tileSize: DEFAULT_TILE_SIZE,
    minX,
    maxX,
    minY,
    maxY,
    count: (maxX - minX + 1) * (maxY - minY + 1),
  };
}

/* -------------------------------------------------------------------------- */
/* Camera frustum -> ground footprint                                         */
/* -------------------------------------------------------------------------- */

export interface FootprintOptions {
  /** World-pixel scale for the returned points. Defaults to `worldSize(view.zoom)`. */
  worldSize?: number;
  /** Tile size used to derive the default world size. */
  tileSize?: number;
  /**
   * Visible distance cap in world px, used when a corner ray points at or above
   * the horizon (extreme pitch). 0/undefined => 8 * max(compWidth, compHeight).
   */
  farDistance?: number;
}

export interface ViewFootprint {
  /** Ground quad in screen order: top-left, top-right, bottom-right, bottom-left. */
  corners: Point[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** World size the points are expressed in. */
  mapSize: number;
  /** True when at least one corner ray never reached the ground plane. */
  horizon: boolean;
}

/** Distance from the eye to the ground point at the centre of the screen. */
export function cameraToCenterDistance(compHeight: number): number {
  return (0.5 * compHeight) / HALF_FOV_TAN;
}

/**
 * Intersects the camera frustum with the flat ground plane and returns the
 * covered quad in world pixels.
 *
 * The maths mirrors MapLibre: a perspective camera with a focal length of
 * exactly `1.5 * compHeight`, placed `cameraToCenterDistance` away from the
 * ground point under the centre of the screen, tilted by `pitch` and rotated by
 * `bearing`. Perspective projection maps straight screen lines onto straight
 * ground lines, so the four screen corners fully describe the footprint.
 */
export function getViewFootprint(
  view: MapView,
  compWidth: number,
  compHeight: number,
  options: FootprintOptions = {}
): ViewFootprint {
  const tileSize = options.tileSize || DEFAULT_TILE_SIZE;
  const viewMapSize = worldSize(view.zoom, tileSize);
  const outMapSize =
    options.worldSize && options.worldSize > 0 ? options.worldSize : viewMapSize;
  const scale = outMapSize / viewMapSize;

  const bearing = normalizeBearing(view.bearing || 0) * DEG_TO_RAD;
  const pitch = clamp(view.pitch || 0, -89.9, 89.9) * DEG_TO_RAD;
  const sinB = Math.sin(bearing);
  const cosB = Math.cos(bearing);
  const sinP = Math.sin(pitch);
  const cosP = Math.cos(pitch);

  const center = projectCoordinate(view.lng, view.lat, viewMapSize);
  const camDist = cameraToCenterDistance(compHeight);
  const focal = camDist;

  // World axes: x east, y south, z up.
  const fx = sinB;
  const fy = -cosB;
  const dirX = fx * sinP;
  const dirY = fy * sinP;
  const dirZ = -cosP;
  const upX = fx * cosP;
  const upY = fy * cosP;
  const upZ = sinP;
  const rightX = cosB;
  const rightY = sinB;

  const camX = center.x - dirX * camDist;
  const camY = center.y - dirY * camDist;
  const camZ = -dirZ * camDist;

  const far =
    options.farDistance && options.farDistance > 0
      ? options.farDistance
      : Math.max(compWidth, compHeight) * 8;

  const screenX = [0, compWidth, compWidth, 0];
  const screenY = [0, 0, compHeight, compHeight];
  const corners: Point[] = [];
  let horizon = false;
  let minX = 0;
  let minY = 0;
  let maxX = 0;
  let maxY = 0;

  for (let i = 0; i < 4; i++) {
    const dx = screenX[i] - compWidth / 2;
    const dy = screenY[i] - compHeight / 2;
    // ray = right * dx + up * (-dy) + dir * focalLength
    const rx = rightX * dx + upX * -dy + dirX * focal;
    const ry = rightY * dx + upY * -dy + dirY * focal;
    const rz = upZ * -dy + dirZ * focal;

    let gx: number;
    let gy: number;
    if (rz > -1e-9) {
      // Ray is at or above the horizon: clamp to a far point along its heading.
      horizon = true;
      const len = Math.sqrt(rx * rx + ry * ry);
      if (len < 1e-9) {
        gx = camX - fx * far;
        gy = camY - fy * far;
      } else {
        gx = camX + (rx / len) * far;
        gy = camY + (ry / len) * far;
      }
    } else {
      const t = -camZ / rz;
      gx = camX + rx * t;
      gy = camY + ry * t;
    }

    const px = gx * scale;
    const py = gy * scale;
    corners.push({ x: px, y: py });
    if (i === 0) {
      minX = px;
      maxX = px;
      minY = py;
      maxY = py;
    } else {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
  }

  return { corners, minX, minY, maxX, maxY, mapSize: outMapSize, horizon };
}

/* -------------------------------------------------------------------------- */
/* Visible tiles                                                              */
/* -------------------------------------------------------------------------- */

export interface VisibleTilesOptions extends FootprintOptions {
  /** Tile zoom to cover with. Defaults to `Math.round(view.zoom)`. */
  tileZoom?: number;
  /** Extra ring of tiles around the footprint. Defaults to 1. */
  padTiles?: number;
  /** Safety cap. Defaults to 1200; `0` disables the check. */
  maxTiles?: number;
}

/** The tile zoom that best matches a camera zoom. */
export function resolveTileZoom(
  view: MapView,
  options: VisibleTilesOptions = {}
): number {
  const requested =
    typeof options.tileZoom === "number" && isFinite(options.tileZoom)
      ? options.tileZoom
      : view.zoom;
  return clamp(Math.round(requested), MIN_TILE_ZOOM, MAX_TILE_ZOOM);
}

/**
 * Tile range covering a camera view, in absolute (un-wrapped) tile indices.
 * Each tile's `x` is normalised later, in {@link tilesForRange}.
 */
export function getVisibleTileRange(
  view: MapView,
  compWidth: number,
  compHeight: number,
  options: VisibleTilesOptions = {}
): TileRange {
  const tileSize = options.tileSize || DEFAULT_TILE_SIZE;
  const z = resolveTileZoom(view, options);
  const pad =
    options.padTiles === undefined ? 1 : Math.max(0, Math.round(options.padTiles));
  const n = tileCount(z);
  const world = worldSize(z, tileSize);

  const footprint = getViewFootprint(view, compWidth, compHeight, {
    worldSize: world,
    tileSize,
    farDistance: options.farDistance,
  });

  let minX = Math.floor(footprint.minX / tileSize) - pad;
  let maxX = Math.ceil(footprint.maxX / tileSize) - 1 + pad;
  let minY = Math.floor(footprint.minY / tileSize) - pad;
  let maxY = Math.ceil(footprint.maxY / tileSize) - 1 + pad;

  if (minY < 0) minY = 0;
  if (maxY > n - 1) maxY = n - 1;
  if (maxX - minX + 1 >= n) {
    minX = 0;
    maxX = n - 1;
  }

  return {
    z,
    tileSize,
    minX,
    maxX,
    minY,
    maxY,
    count: (maxX - minX + 1) * (maxY - minY + 1),
  };
}

/** Expands a tile range into concrete tiles with world-pixel placement data. */
export function tilesForRange(range: TileRange, tileSize?: number): VisibleTile[] {
  const ts = tileSize || range.tileSize || DEFAULT_TILE_SIZE;
  const world = worldSize(range.z, ts);
  const tiles: VisibleTile[] = [];

  for (let ty = range.minY; ty <= range.maxY; ty++) {
    for (let tx = range.minX; tx <= range.maxX; tx++) {
      const wx = wrapTileX(tx, range.z);
      tiles.push({
        z: range.z,
        x: wx,
        y: ty,
        key: tileKey(range.z, wx, ty),
        worldTileX: tx,
        worldX: tx * ts,
        worldY: ty * ts,
        tileSize: ts,
        worldSize: world,
        bounds: tileToBounds(range.z, wx, ty),
      });
    }
  }

  return tiles;
}

/**
 * The tiles needed to fill one camera view.
 *
 * @throws when coverage exceeds `maxTiles` (an over-wide pitch/zoom pair) so the
 *         panel can ask the user instead of locking up.
 */
export function getVisibleTiles(
  view: MapView,
  compWidth: number,
  compHeight: number,
  options: VisibleTilesOptions = {}
): VisibleTile[] {
  const range = getVisibleTileRange(view, compWidth, compHeight, options);
  const maxTiles = options.maxTiles === undefined ? 1200 : options.maxTiles;
  if (maxTiles > 0 && range.count > maxTiles) {
    throw new Error(
      "Tile coverage of " +
        range.count +
        " tiles exceeds the limit of " +
        maxTiles +
        " at z" +
        range.z +
        ". Reduce pitch or comp size, lower the zoom, or raise maxTiles."
    );
  }
  return tilesForRange(range, options.tileSize);
}
