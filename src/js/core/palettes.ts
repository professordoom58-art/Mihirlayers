/**
 * palettes.ts — the four editorial colour palettes and the pure style transform
 * that applies them.
 *
 * Import-free on purpose: `tools/verify-route.ts` asserts the recolouring and the
 * per-palette cache ids under Node, and `providers/styles.ts` re-uses the exact
 * same transform before handing a style to MapLibre.
 *
 * They are *transforms*, not extra tile sources: the keyless OpenFreeMap Liberty
 * vector style is fetched once and recoloured in memory, so adding a palette costs
 * no bandwidth and every palette still caches its own tiles.
 */

export type EditorialPaletteId =
  | "editorial-print"
  | "dark-neon"
  | "vintage-parchment"
  | "monochrome-blueprint";

export interface EditorialPalette {
  id: EditorialPaletteId;
  label: string;
  /** Land / background. */
  land: string;
  /** Water fills and water lines. */
  water: string;
  /** Borders, roads and other linework. */
  accent: string;
  /** Text colour. */
  labelColor: string;
  /** Text halo, which keeps labels readable on either extreme. */
  halo: string;
  /** Slightly different landcover / park tint. */
  landcover: string;
}

export const EDITORIAL_PALETTES: EditorialPalette[] = [
  {
    // Vox / NYT print cartography: warm paper, muted slate water, charcoal type.
    id: "editorial-print",
    label: "Editorial Print",
    land: "#F4F1EA",
    water: "#C9D8E0",
    accent: "#5A626A",
    labelColor: "#22262B",
    halo: "#F4F1EA",
    landcover: "#EDE9DF",
  },
  {
    // Broadcast / tech: obsidian ground, near-black water, cyan-indigo linework.
    id: "dark-neon",
    label: "Dark Neon",
    land: "#0B0E14",
    water: "#06080D",
    accent: "#2A3F5F",
    labelColor: "#D6DCE8",
    halo: "#0B0E14",
    landcover: "#10141C",
  },
  {
    // Documentary / history: aged sepia with teal-grey water and brown linework.
    id: "vintage-parchment",
    label: "Vintage Parchment",
    land: "#E8DEC8",
    water: "#B7C4C2",
    accent: "#7A6348",
    labelColor: "#4A3B2A",
    halo: "#E8DEC8",
    landcover: "#E0D5BC",
  },
  {
    // Architectural: deep blueprint navy with pale blue linework.
    id: "monochrome-blueprint",
    label: "Monochrome Blueprint",
    land: "#0F233D",
    water: "#0A182B",
    accent: "#5D8BB8",
    labelColor: "#BFD6EC",
    halo: "#0F233D",
    landcover: "#132A46",
  },
];

/** Looks a palette up by id (undefined for anything unknown). */
export const getEditorialPalette = (
  id: string | undefined | null
): EditorialPalette | undefined => {
  if (!id) return undefined;
  for (let i = 0; i < EDITORIAL_PALETTES.length; i++) {
    if (EDITORIAL_PALETTES[i].id === id) return EDITORIAL_PALETTES[i];
  }
  return undefined;
};

/* -------------------------------------------------------------------------- */
/* Layer matching                                                             */
/* -------------------------------------------------------------------------- */

const WATER_LAYER = /water|ocean|sea|river|lake/i;
const ROAD_LAYER = /road|highway|street|motorway|bridge|tunnel|rail|transit/i;
const BOUNDARY_LAYER = /boundary|admin|border|outline|disputed/i;

interface StyleLayerLike {
  id: string;
  type: string;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
}

interface StyleLike {
  layers?: StyleLayerLike[];
}

/**
 * Recolours a vector style into an editorial palette, in place on a deep copy.
 *
 * Works on the layer graph rather than a list of style-specific layer ids, so it
 * keeps working if the base style is updated: fills become land/water, lines
 * become border/road accents, and symbols get a readable text colour plus halo.
 *
 * @returns a new style object (the input is never mutated, because MapLibre keeps
 *          a live reference to whatever it is handed). The style is returned
 *          unchanged when the palette is unknown or the style has no layers.
 */
export const applyPaletteToLayers = <T extends StyleLike>(
  style: T,
  paletteId: string | undefined | null
): T => {
  const palette = getEditorialPalette(paletteId);
  if (!palette) return style;

  const copy = JSON.parse(JSON.stringify(style)) as T;
  const layers = copy.layers;
  if (!layers) return style;

  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (!layer.paint) layer.paint = {};
    const isWater = WATER_LAYER.test(layer.id);

    if (layer.type === "background") {
      layer.paint["background-color"] = palette.land;
      continue;
    }

    if (layer.type === "fill") {
      layer.paint["fill-color"] = isWater ? palette.water : palette.landcover;
      // Thin outlines read as coastlines / admin edges in the print palettes.
      layer.paint["fill-outline-color"] = palette.accent;
      continue;
    }

    if (layer.type === "line") {
      if (isWater) layer.paint["line-color"] = palette.water;
      else if (ROAD_LAYER.test(layer.id) || BOUNDARY_LAYER.test(layer.id)) {
        layer.paint["line-color"] = palette.accent;
      } else layer.paint["line-color"] = palette.landcover;
      continue;
    }

    if (layer.type === "symbol") {
      layer.paint["text-color"] = palette.labelColor;
      layer.paint["icon-color"] = palette.labelColor;
      layer.paint["text-halo-color"] = palette.halo;
      layer.paint["text-halo-width"] = 1.2;
    }
  }

  return copy;
};

/**
 * Cache variant for a preset: the tweak flags plus the palette id.
 *
 * Palettes share one base style URL, so the palette id has to be part of the cache
 * variant or all four would write into the same tile files.
 */
export const paletteVariant = (tweakKey: string, paletteId?: string | null): string => {
  const parts: string[] = [];
  if (tweakKey) parts.push(tweakKey);
  if (paletteId) parts.push(paletteId);
  return parts.join("_");
};
