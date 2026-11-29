/**
 * terrarium.ts — pure maths for AWS Terrarium elevation tiles.
 *
 * Terrarium packs a 16-bit height into the RGB of an ordinary PNG:
 *
 *   meters = (R * 256 + G + B / 256) - 32768
 *
 * This module is import-free so `tools/verify-route.ts` can assert the decoder
 * and the greyscale normalisation in Node, without a canvas or a network.
 */

/** Terrarium's highest zoom level (tiles above it do not exist). */
export const TERRARIUM_MAX_ZOOM = 15;

/** Public, keyless Terrarium tile endpoint. */
export const TERRARIUM_URL_TEMPLATE =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

/** Default elevation window mapped to black … white. */
export const DEFAULT_MIN_ELEVATION = 0;
export const DEFAULT_MAX_ELEVATION = 6000;

/** Lowest .. highest meter value Terrarium can represent. */
export const TERRARIUM_MIN_METERS = -32768;
export const TERRARIUM_MAX_METERS = 32767.996;

/** Terrarium caps out at z15; anything deeper is clamped. */
export const clampTerrariumZoom = (z: number): number => {
  if (!isFinite(z)) return 0;
  const rounded = Math.round(z);
  return Math.max(0, Math.min(TERRARIUM_MAX_ZOOM, rounded));
};

/** Tile URL for a z/x/y address (the only place the template is expanded). */
export const terrariumTileUrl = (z: number, x: number, y: number): string =>
  TERRARIUM_URL_TEMPLATE.replace("{z}", String(z))
    .replace("{x}", String(x))
    .replace("{y}", String(y));

/**
 * Decodes one Terrarium pixel into meters.
 *
 * Channels are clamped to 0..255 first, because a partially transparent or
 * malformed PNG can hand back 0/undefined and produce a wild height.
 */
export const terrariumToMeters = (r: number, g: number, b: number): number => {
  const red = isFinite(r) ? Math.max(0, Math.min(255, r)) : 0;
  const green = isFinite(g) ? Math.max(0, Math.min(255, g)) : 0;
  const blue = isFinite(b) ? Math.max(0, Math.min(255, b)) : 0;
  return red * 256 + green + blue / 256 - 32768;
};

/**
 * Maps meters onto the 0..255 greyscale AE's Displacement Map / CC Glass want.
 *
 * - everything at or below `minElevation` (most of the ocean) is pure black 0,
 * - everything at or above `maxElevation` is pure white 255,
 * - in between it is a linear ramp.
 *
 * A degenerate window (`max <= min`) collapses to a hard threshold rather than
 * dividing by zero.
 */
export const metersToGray = (
  meters: number,
  minElevation: number,
  maxElevation: number
): number => {
  const value = isFinite(meters) ? meters : minElevation;
  const min = isFinite(minElevation) ? minElevation : DEFAULT_MIN_ELEVATION;
  const max = isFinite(maxElevation) ? maxElevation : DEFAULT_MAX_ELEVATION;

  if (max <= min) return value >= max ? 255 : 0;

  const normalized = ((value - min) / (max - min)) * 255;
  if (normalized <= 0) return 0;
  if (normalized >= 255) return 255;
  return Math.round(normalized);
};

/** Convenience: Terrarium RGB straight to a greyscale byte. */
export const terrariumToGray = (
  r: number,
  g: number,
  b: number,
  minElevation: number,
  maxElevation: number
): number => metersToGray(terrariumToMeters(r, g, b), minElevation, maxElevation);

/** Clamps/sanitises the user's elevation window for the cache key and maths. */
export const normaliseElevationRange = (
  minElevation: number,
  maxElevation: number
): { min: number; max: number } => {
  const min = isFinite(minElevation) ? Math.round(minElevation) : DEFAULT_MIN_ELEVATION;
  let max = isFinite(maxElevation) ? Math.round(maxElevation) : DEFAULT_MAX_ELEVATION;
  if (max <= min) max = min + 1;
  return { min, max };
};

/**
 * Cache key for a heightmap render: `heightmap_<min>_<max>`.
 *
 * Prefixed with `heightmap_` so greyscale tiles can never be mistaken for (or
 * collide with) visual map tiles in `Mihirlayers_Cache`.
 */
export const heightmapCacheId = (minElevation: number, maxElevation: number): string => {
  const range = normaliseElevationRange(minElevation, maxElevation);
  return "heightmap_" + range.min + "_" + range.max;
};

/** Reads the elevation window back out of a cache id (used for status text). */
export const parseHeightmapCacheId = (cacheId: string): { min: number; max: number } | null => {
  const parts = (cacheId || "").split("_");
  if (parts.length !== 3 || parts[0] !== "heightmap") return null;
  const min = Number(parts[1]);
  const max = Number(parts[2]);
  if (!isFinite(min) || !isFinite(max)) return null;
  return { min, max };
};
