/**
 * styles.ts — zero-API-key map styles and in-memory style tweaks.
 *
 * Everything here is free and keyless:
 *  - OpenFreeMap vector styles (liberty / bright / positron / dark / fiord)
 *  - Esri World Imagery raster satellite
 *  - AWS Terrarium elevation tiles (hillshade preview, DEM for future heightmaps)
 */

import type { StyleSpecification } from "maplibre-gl";

import { proxify } from "../core/localProxy";
import { shortHash, styleCacheIdFor } from "../core/cacheIds";
import {
  DEFAULT_MAX_ELEVATION,
  DEFAULT_MIN_ELEVATION,
  normaliseElevationRange,
} from "../core/terrarium";
import { DEFAULT_FINALIZE_MODE, normaliseFinalizeMode } from "../core/types";
import type { FinalizeMode } from "../core/types";
import {
  EDITORIAL_PALETTES,
  applyPaletteToLayers,
  getEditorialPalette,
  paletteVariant,
  type EditorialPalette,
  type EditorialPaletteId,
} from "../core/palettes";

export { EDITORIAL_PALETTES, getEditorialPalette };
export { DEFAULT_FINALIZE_MODE, normaliseFinalizeMode };
export type { FinalizeMode };
export type { EditorialPalette, EditorialPaletteId };

export type StyleKind = "vector" | "raster" | "terrain";

export interface StylePreset {
  id: string;
  label: string;
  kind: StyleKind;
  /** Style URL handed to MapLibre. Empty for presets that build a style object. */
  url: string;
  /** Raster tile size, used by the offscreen renderer for zoom maths. */
  tileSize: number;
  attribution: string;
  maxZoom?: number;
  /**
   * Editorial palette layered on top of this preset's vector style. When set,
   * `loadStyle()` fetches the style JSON and recolours it before MapLibre sees it.
   */
  palette?: EditorialPaletteId;
}

const OFM = "https://tiles.openfreemap.org/styles";

const OFM_ATTRIBUTION = "OpenFreeMap · OpenMapTiles · © OpenStreetMap contributors";

export const OPEN_FREE_MAP_PRESETS: StylePreset[] = [
  {
    id: "liberty",
    label: "Liberty",
    kind: "vector",
    url: `${OFM}/liberty`,
    tileSize: 512,
    attribution: OFM_ATTRIBUTION,
  },
  {
    id: "bright",
    label: "Bright",
    kind: "vector",
    url: `${OFM}/bright`,
    tileSize: 512,
    attribution: OFM_ATTRIBUTION,
  },
  {
    id: "positron",
    label: "Positron",
    kind: "vector",
    url: `${OFM}/positron`,
    tileSize: 512,
    attribution: OFM_ATTRIBUTION,
  },
  {
    id: "dark",
    label: "Dark",
    kind: "vector",
    url: `${OFM}/dark`,
    tileSize: 512,
    attribution: OFM_ATTRIBUTION,
  },
  {
    id: "fiord",
    label: "Fiord",
    kind: "vector",
    url: `${OFM}/fiord`,
    tileSize: 512,
    attribution: OFM_ATTRIBUTION,
  },
];

/** Esri World Imagery — free to use with attribution, no key. */
export const ESRI_IMAGERY_TILE_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

/** AWS/Mapzen Terrarium elevation tiles (encoded RGB heights, no key). */
export const TERRARIUM_TILE_URL =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

const EDITORIAL_BASE_URL = `${OFM}/liberty`;

/** Presets that expose a palette in the style dropdown. */
export const EDITORIAL_STYLE_PRESETS: StylePreset[] = EDITORIAL_PALETTES.map((palette) => ({
  id: palette.id,
  label: palette.label,
  kind: "vector" as StyleKind,
  // Liberty is the richest keyless vector base: water, landuse, roads, boundaries
  // and labels are all present, which is what a palette needs to recolour.
  url: EDITORIAL_BASE_URL,
  tileSize: 512,
  attribution: OFM_ATTRIBUTION,
  palette: palette.id,
}));

const ESRI_ATTRIBUTION =
  "Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community";

const ELEVATION_ATTRIBUTION = "Elevation tiles © Mapzen / AWS Open Data (Terrarium)";

export const SATELLITE_PRESET: StylePreset = {
  id: "esri-imagery",
  label: "Satellite",
  kind: "raster",
  url: "",
  tileSize: 256,
  attribution: ESRI_ATTRIBUTION,
  maxZoom: 19,
};

export const ELEVATION_PRESET: StylePreset = {
  id: "elevation",
  label: "Elevation",
  kind: "terrain",
  url: "",
  tileSize: 256,
  attribution: ELEVATION_ATTRIBUTION,
  maxZoom: 15,
};

export const STYLE_PRESETS: StylePreset[] = [
  ...OPEN_FREE_MAP_PRESETS,
  ...EDITORIAL_STYLE_PRESETS,
  SATELLITE_PRESET,
  ELEVATION_PRESET,
];

export const DEFAULT_STYLE_PRESET_ID = "liberty";

/**
 * Resolves a preset id against everything the current settings expose.
 * Falls back to OpenFreeMap Liberty, which needs no key at all.
 */
export const getStylePreset = (
  id: string,
  settings: UserSettings = DEFAULT_USER_SETTINGS
): StylePreset => {
  const presets = availablePresets(settings);
  for (const preset of presets) {
    if (preset.id === id) return preset;
  }
  return OPEN_FREE_MAP_PRESETS[0];
};

/** In-memory overrides applied before the style reaches MapLibre. */
export interface StyleTweaks {
  showLabels: boolean;
  /** `#rrggbb`, or null to keep the style's own colour. */
  waterColor: string | null;
  /** `#rrggbb`, or null to keep the style's own colour. */
  landColor: string | null;
}

export const DEFAULT_TWEAKS: StyleTweaks = {
  showLabels: true,
  waterColor: null,
  landColor: null,
};

export const hasTweaks = (tweaks: StyleTweaks): boolean =>
  !tweaks.showLabels || tweaks.waterColor !== null || tweaks.landColor !== null;

/**
 * Short, stable key describing the tweaks. It is folded into the cache id, so
 * two different styles never share cached PNGs.
 */
export const tweaksKey = (tweaks: StyleTweaks): string => {
  const labels = tweaks.showLabels ? "l1" : "l0";
  const water = tweaks.waterColor ? "w" + tweaks.waterColor.replace("#", "") : "w0";
  const land = tweaks.landColor ? "g" + tweaks.landColor.replace("#", "") : "g0";
  return labels + "_" + water + "_" + land;
};

/**
 * Cache-safe style id for a preset + tweak combination.
 *
 * `<preset id>[_<tweaks>][_<palette>]_<hash of the URL with every credential
 * stripped>`:
 *
 *  - the raw URL is never used, so a MapTiler `?key=…` can never end up in a
 *    tile file name (or in a screenshot of the cache folder),
 *  - the hash changes when the style URL changes, so two different styles can
 *    never collide on one cached tile,
 *  - the editorial palettes share one base URL (OpenFreeMap Liberty) but recolour
 *    it differently, so the palette id is part of the variant: every palette gets
 *    its own deterministic cache id.
 */
export const styleCacheId = (preset: StylePreset, tweaks: StyleTweaks): string => {
  const variant = paletteVariant(hasTweaks(tweaks) ? tweaksKey(tweaks) : "", preset.palette);
  return styleCacheIdFor(preset.id, preset.url, variant);
};

/* -------------------------------------------------------------------------- */
/* Generated styles                                                           */
/* -------------------------------------------------------------------------- */

export const satelliteStyle = (): StyleSpecification => ({
  version: 8,
  name: "Mihirlayers Satellite",
  glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
  sources: {
    satellite: {
      type: "raster",
      tiles: [ESRI_IMAGERY_TILE_URL],
      tileSize: 256,
      maxzoom: 19,
      attribution: ESRI_ATTRIBUTION,
    },
  },
  layers: [
    { id: "background", type: "background", paint: { "background-color": "#0b0b0f" } },
    { id: "satellite", type: "raster", source: "satellite", paint: { "raster-opacity": 1 } },
  ],
});

/**
 * Hillshade preview over a neutral base. The Terrarium tiles are real DEM data,
 * so the same source can later feed AE heightmaps (`getElevationTiles`).
 */
export const elevationStyle = (): StyleSpecification => ({
  version: 8,
  name: "Mihirlayers Elevation",
  sources: {
    terrarium: {
      type: "raster-dem",
      tiles: [TERRARIUM_TILE_URL],
      tileSize: 256,
      maxzoom: 15,
      encoding: "terrarium",
      attribution: ELEVATION_ATTRIBUTION,
    },
  },
  layers: [
    { id: "background", type: "background", paint: { "background-color": "#11131a" } },
    {
      id: "hillshade",
      type: "hillshade",
      source: "terrarium",
      paint: {
        "hillshade-exaggeration": 0.55,
        "hillshade-shadow-color": "#05060a",
        "hillshade-highlight-color": "#f2f4ff",
      },
    },
  ],
});

/** Style object for presets that are generated rather than downloaded. */
export const generatedStyle = (preset: StylePreset): StyleSpecification | null => {
  if (preset.id === SATELLITE_PRESET.id) return satelliteStyle();
  if (preset.id === ELEVATION_PRESET.id) return elevationStyle();
  return null;
};

/* -------------------------------------------------------------------------- */
/* Tweaks                                                                     */
/* -------------------------------------------------------------------------- */

type MutableStyleLayer = {
  id: string;
  type: string;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
};

const WATER_LAYER = /water|ocean|sea|river|lake/i;
const LAND_LAYER = /^(background|landcover|landuse|land|park)/i;

/**
 * Recolours a vector style into an editorial palette.
 *
 * The transform itself lives in `core/palettes.ts` (import-free, so the Node
 * verification can assert it); this wrapper only adds the MapLibre typing.
 */
export const applyPalette = (
  style: StyleSpecification,
  paletteId: string | undefined | null
): StyleSpecification =>
  applyPaletteToLayers(style as unknown as { layers?: StyleLayerLikeForPalette[] }, paletteId) as unknown as StyleSpecification;

/** Structural shape `core/palettes.ts` works on. */
type StyleLayerLikeForPalette = {
  id: string;
  type: string;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
};

/**
 * Returns a deep copy of the style with the user's tweaks applied. The original
 * object is never mutated, because MapLibre keeps a live reference to it.
 */
export const applyStyleTweaks = (
  style: StyleSpecification,
  tweaks: StyleTweaks
): StyleSpecification => {
  const copy = JSON.parse(JSON.stringify(style)) as StyleSpecification;
  const layers = copy.layers as unknown as MutableStyleLayer[];

  for (const layer of layers) {
    if (!tweaks.showLabels && layer.type === "symbol") {
      layer.layout = { ...(layer.layout ?? {}), visibility: "none" };
    }

    if (!layer.paint) layer.paint = {};

    if (tweaks.waterColor && layer.type === "fill" && WATER_LAYER.test(layer.id)) {
      layer.paint["fill-color"] = tweaks.waterColor;
    }

    if (tweaks.landColor && layer.type === "background") {
      layer.paint["background-color"] = tweaks.landColor;
    } else if (tweaks.landColor && layer.type === "fill" && LAND_LAYER.test(layer.id)) {
      layer.paint["fill-color"] = tweaks.landColor;
    }
  }

  return copy;
};

/* -------------------------------------------------------------------------- */
/* Loading                                                                    */
/* -------------------------------------------------------------------------- */

const styleJsonCache: Record<string, StyleSpecification> = {};

const fetchStyleJson = async (url: string): Promise<StyleSpecification> => {
  const cached = styleJsonCache[url];
  if (cached) return cached;

  // `proxify` is a no-op outside CEP; inside CEP it routes the request through
  // the loopback proxy, because CEF's own fetch fails against these hosts.
  const response = await fetch(proxify(url));
  if (!response.ok) {
    throw new Error(`Style request failed (${response.status}) for ${url}`);
  }
  const json = (await response.json()) as StyleSpecification;
  styleJsonCache[url] = json;
  return json;
};

export interface LoadedStyle {
  /** Value to hand to `new Map({ style })` / `map.setStyle()`. */
  style: string | StyleSpecification;
  /** Cache-safe id used in tile file names. */
  styleId: string;
  preset: StylePreset;
}

/**
 * Resolves a preset + tweaks into something MapLibre can consume.
 * Plain presets stay URL-based (no fetch); tweaked ones are fetched once and
 * modified in memory.
 */
export const loadStyle = async (
  preset: StylePreset,
  tweaks: StyleTweaks = DEFAULT_TWEAKS
): Promise<LoadedStyle> => {
  const styleId = styleCacheId(preset, tweaks);

  // Editorial palettes are transforms of a keyless vector base: fetch the style
  // once (proxified, cached by URL) and recolour it in memory.
  if (preset.palette) {
    const base = await fetchStyleJson(preset.url);
    const palettized = applyPalette(base, preset.palette);
    return {
      style: hasTweaks(tweaks) ? applyStyleTweaks(palettized, tweaks) : palettized,
      styleId,
      preset,
    };
  }

  const generated = generatedStyle(preset);

  if (generated) {
    return {
      style: hasTweaks(tweaks) ? applyStyleTweaks(generated, tweaks) : generated,
      styleId,
      preset,
    };
  }

  if (!hasTweaks(tweaks)) {
    return { style: preset.url, styleId, preset };
  }

  const json = await fetchStyleJson(preset.url);
  return { style: applyStyleTweaks(json, tweaks), styleId, preset };
};

/* -------------------------------------------------------------------------- */
/* Bring-your-own-key settings (MapTiler + custom style URL)                  */
/* -------------------------------------------------------------------------- */

/**
 * Everything the user can supply themselves. Kept in `localStorage` only —
 * never in the bundle, never in a source file, never committed.
 */
export interface UserSettings {
  /** MapTiler API key. Enables the four MapTiler presets when present. */
  maptilerKey: string | null;
  /** Any style JSON URL, exposed as "Custom Style URL". */
  customStyleUrl: string | null;
  /**
   * Tile cap for one Finalize run. `null` means "use the built-in default".
   * Long cross-continent moves (Chandigarh → Brampton) legitimately need well
   * over a thousand tiles, so this is user-tunable rather than a constant.
   */
  maxTilesPerFinalize: number | null;
  /** Heightmap greyscale window, in meters above sea level. */
  heightmapMinElevation: number | null;
  heightmapMaxElevation: number | null;
  /**
   * How Finalize produces footage: one PNG sequence layer (default) or the
   * legacy 3D tile pyramid. Existing saved configs predate the field, so it
   * normalises to "sequence".
   */
  finalizeMode: FinalizeMode;
}

/** Default number of tiles a single Finalize run may plan for. */
export const DEFAULT_MAX_TILES_PER_FINALIZE = 1200;
export const MIN_TILES_PER_FINALIZE = 100;
export const MAX_TILES_PER_FINALIZE = 3000;

/** Default heightmap greyscale window (sea level … 6 km). */
export const DEFAULT_HEIGHTMAP_MIN_ELEVATION = DEFAULT_MIN_ELEVATION;
export const DEFAULT_HEIGHTMAP_MAX_ELEVATION = DEFAULT_MAX_ELEVATION;
export const MIN_HEIGHTMAP_ELEVATION = -500;
export const MAX_HEIGHTMAP_ELEVATION = 9000;

export const DEFAULT_USER_SETTINGS: UserSettings = {
  maptilerKey: null,
  customStyleUrl: null,
  maxTilesPerFinalize: DEFAULT_MAX_TILES_PER_FINALIZE,
  heightmapMinElevation: DEFAULT_HEIGHTMAP_MIN_ELEVATION,
  heightmapMaxElevation: DEFAULT_HEIGHTMAP_MAX_ELEVATION,
  finalizeMode: DEFAULT_FINALIZE_MODE,
};

const SETTINGS_STORAGE_KEY = "mihirlayers.settings.v1";

const normaliseSetting = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Clamps a tile cap into the supported range.
 *
 * Anything unparseable (empty input, "abc", Infinity) falls back to the default
 * rather than poisoning the Finalize plan with NaN.
 */
export const clampTileCap = (value: unknown): number => {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_TILES_PER_FINALIZE;
  return Math.round(Math.min(MAX_TILES_PER_FINALIZE, Math.max(MIN_TILES_PER_FINALIZE, parsed)));
};

/** Clamps one heightmap elevation bound (meters) into the supported range. */
export const clampElevation = (value: unknown, fallback: number): number => {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!isFinite(parsed)) return fallback;
  return Math.round(
    Math.min(MAX_HEIGHTMAP_ELEVATION, Math.max(MIN_HEIGHTMAP_ELEVATION, parsed))
  );
};

/** Reads the heightmap window out of settings, always as a valid min < max pair. */
export const heightmapRange = (
  settings: UserSettings
): { min: number; max: number } => {
  const min = clampElevation(settings.heightmapMinElevation, DEFAULT_HEIGHTMAP_MIN_ELEVATION);
  const max = clampElevation(settings.heightmapMaxElevation, DEFAULT_HEIGHTMAP_MAX_ELEVATION);
  return normaliseElevationRange(min, max);
};

/** Reads saved settings; returns defaults when storage is unavailable. */
export const loadUserSettings = (): UserSettings => {
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_USER_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<UserSettings>;
    return {
      maptilerKey: normaliseSetting(parsed.maptilerKey),
      customStyleUrl: normaliseSetting(parsed.customStyleUrl),
      maxTilesPerFinalize: clampTileCap(parsed.maxTilesPerFinalize),
      heightmapMinElevation: clampElevation(
        parsed.heightmapMinElevation,
        DEFAULT_HEIGHTMAP_MIN_ELEVATION
      ),
      heightmapMaxElevation: clampElevation(
        parsed.heightmapMaxElevation,
        DEFAULT_HEIGHTMAP_MAX_ELEVATION
      ),
      finalizeMode: normaliseFinalizeMode(parsed.finalizeMode),
    };
  } catch (error) {
    return { ...DEFAULT_USER_SETTINGS };
  }
};

/** Persists settings. Storage failures (private mode, quota) are non-fatal. */
export const saveUserSettings = (settings: UserSettings): void => {
  try {
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        maptilerKey: normaliseSetting(settings.maptilerKey),
        customStyleUrl: normaliseSetting(settings.customStyleUrl),
        maxTilesPerFinalize: clampTileCap(settings.maxTilesPerFinalize),
        heightmapMinElevation: clampElevation(
          settings.heightmapMinElevation,
          DEFAULT_HEIGHTMAP_MIN_ELEVATION
        ),
        heightmapMaxElevation: clampElevation(
          settings.heightmapMaxElevation,
          DEFAULT_HEIGHTMAP_MAX_ELEVATION
        ),
        finalizeMode: normaliseFinalizeMode(settings.finalizeMode),
      })
    );
  } catch (error) {
    /* keep the value in memory only */
  }
};

/* -- MapTiler -------------------------------------------------------------- */

const MAPTILER_STYLE_BASE = "https://api.maptiler.com/maps/";
const MAPTILER_ATTRIBUTION = "© MapTiler © OpenStreetMap contributors";

/** Stable preset id -> MapTiler style slug. */
const MAPTILER_STYLES: Array<{ id: string; label: string; style: string }> = [
  { id: "maptiler-dataviz-dark", label: "MapTiler Dataviz Dark", style: "dataviz-dark" },
  { id: "maptiler-dataviz-light", label: "MapTiler Dataviz Light", style: "dataviz-light" },
  { id: "maptiler-hybrid", label: "MapTiler Hybrid", style: "hybrid" },
  { id: "maptiler-backdrop", label: "MapTiler Backdrop", style: "backdrop" },
];

/** Presets are rebuilt only when the key changes, keeping object identity stable. */
const maptilerPresetCache: Record<string, StylePreset[]> = {};

export const maptilerPresets = (apiKey: string | null): StylePreset[] => {
  const trimmed = normaliseSetting(apiKey);
  if (!trimmed) return [];

  const cached = maptilerPresetCache[trimmed];
  if (cached) return cached;

  const presets: StylePreset[] = [];
  for (const entry of MAPTILER_STYLES) {
    presets.push({
      id: entry.id,
      label: entry.label,
      kind: "vector",
      // MapTiler embeds the key again in the style's glyphs + TileJSON, so this
      // single `key=` is enough for tiles, fonts and sprites.
      url: MAPTILER_STYLE_BASE + entry.style + "/style.json?key=" + encodeURIComponent(trimmed),
      tileSize: 512,
      attribution: MAPTILER_ATTRIBUTION,
    });
  }

  maptilerPresetCache[trimmed] = presets;
  return presets;
};

/* -- Custom style URL ------------------------------------------------------ */

/** Cache id must change when the URL changes, or stale tiles get reused. */
export const customStylePreset = (url: string | null): StylePreset | null => {
  const trimmed = normaliseSetting(url);
  if (!trimmed) return null;

  return {
    // The id is a hash of the URL (never the URL itself): cache-safe and free of
    // any embedded key, while still unique per style.
    id: "custom-" + shortHash(trimmed),
    label: "Custom Style URL",
    kind: "vector",
    url: trimmed,
    tileSize: 512,
    attribution: "Custom style - © its provider",
  };
};

/* -- The dropdown ---------------------------------------------------------- */

/** Built-in keyless styles first, then whatever the user's settings add. */
export const availablePresets = (
  settings: UserSettings = DEFAULT_USER_SETTINGS
): StylePreset[] => {
  const presets: StylePreset[] = [];
  for (const preset of STYLE_PRESETS) presets.push(preset);
  for (const preset of maptilerPresets(settings.maptilerKey)) presets.push(preset);

  const custom = customStylePreset(settings.customStyleUrl);
  if (custom) presets.push(custom);

  return presets;
};
