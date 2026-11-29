/**
 * heightmap.ts — a greyscale elevation comp linked to a mapcomp's camera.
 *
 * The panel renders AWS Terrarium tiles into greyscale PNGs (see
 * `src/js/core/heightmapRenderer.ts`); this host module drops those PNGs into a
 * sibling composition whose `MapPivot` follows the *source* Mapcomp's sliders via
 * cross-comp expressions. The result is a heightmap that pans, zooms, tilts and
 * rotates exactly with the map, ready for Displacement Map, CC Glass or Trapcode
 * Mir — animate the main comp and the terrain follows with no re-run.
 *
 * Layer placement is delegated to `addTilesToMapcomp`, so the heightmap tiles use
 * the identical world-pixel maths (tile scale, centres, parenting) as visual
 * tiles; only the project folder differs (`<comp>_Heightmap`).
 */

import type {
  AddTilesOptions,
  AddTilesResult,
  HeightmapOptions,
  HeightmapResult,
  MapcompConfig,
  TileLayerSpec,
} from "../../js/core/types";

import { MAP_PIVOT_SLIDERS, MAP_PIVOT_LAYER_NAME, POSITION_PROP, addSlider, fail, getCompById, getMapPivot, readSettings, transformProperty, applyMapcompConfig, applyMapPivotProjection } from "./mapcomp";
import { crossCompSliderExpression } from "./expressions";
import { addTilesToMapcomp } from "./tiles";

/** Suffix that marks a heightmap comp and keeps it findable on re-runs. */
export const HEIGHTMAP_SUFFIX = " [Heightmap]";

/** Finds an existing `<name> [Heightmap]` comp anywhere in the project. */
const findCompByName = (name: string): CompItem | null => {
  const project = app.project;
  for (let i = 1; i <= project.numItems; i++) {
    const item = project.item(i);
    if (item && item.typeName === "Composition" && item.name === name) {
      return item as CompItem;
    }
  }
  return null;
};

/**
 * Makes sure the pivot owns all five sliders, in the canonical order.
 *
 * Idempotent, so re-running a heightmap build (or picking up a comp whose sliders
 * were deleted by hand) repairs it instead of failing.
 */
const ensureSliders = (pivot: AVLayer): void => {
  const parade = pivot.property("ADBE Effect Parade") as PropertyGroup;
  const present: { [name: string]: boolean } = {};

  for (let e = 1; e <= parade.numProperties; e++) {
    const effect = parade.property(e) as PropertyGroup | null;
    if (effect) present[effect.name] = true;
  }

  for (let i = 0; i < MAP_PIVOT_SLIDERS.length; i++) {
    if (!present[MAP_PIVOT_SLIDERS[i]]) addSlider(pivot, MAP_PIVOT_SLIDERS[i]);
  }
};

/**
 * Finds or creates the `MapPivot` null inside a comp, with its five sliders.
 *
 * Handles from before the effects are added are never reused: adding an effect
 * invalidates them in After Effects.
 */
const ensurePivot = (comp: CompItem): { pivot: AVLayer; created: boolean } => {
  const existing = comp.layers.byName(MAP_PIVOT_LAYER_NAME);
  if (existing) {
    const pivot = existing as AVLayer;
    ensureSliders(pivot);
    return { pivot, created: false };
  }

  const pivot = comp.layers.addNull();
  pivot.name = MAP_PIVOT_LAYER_NAME;
  pivot.threeDLayer = true;
  pivot.autoOrient = AutoOrientType.NO_AUTO_ORIENT;

  // The pivot sits at the centre of the comp; its anchor point (driven by an
  // expression) decides which world pixel is under that centre.
  (transformProperty(pivot, POSITION_PROP) as TwoDOrThreeDProperty).setValue([
    comp.width / 2,
    comp.height / 2,
    0,
  ]);

  for (let i = 0; i < MAP_PIVOT_SLIDERS.length; i++) {
    addSlider(pivot, MAP_PIVOT_SLIDERS[i]);
  }

  return { pivot, created: true };
};

/**
 * Points every slider of the heightmap pivot at the source comp's pivot, so the
 * whole camera animation propagates live.
 */
const linkSliders = (pivot: AVLayer, sourceComp: CompItem): void => {
  const parade = pivot.property("ADBE Effect Parade") as PropertyGroup;

  for (let i = 0; i < MAP_PIVOT_SLIDERS.length; i++) {
    const sliderName = MAP_PIVOT_SLIDERS[i];
    const expression = crossCompSliderExpression(sourceComp.name, sliderName);

    // Look the slider up by its (Mihirlayers-written) name and take its value
    // property by index, which is locale-proof.
    let value: OneDProperty | null = null;
    for (let e = 1; e <= parade.numProperties; e++) {
      const effect = parade.property(e) as PropertyGroup | null;
      if (effect && effect.name === sliderName) {
        value = effect.property(1) as OneDProperty;
        break;
      }
    }
    if (!value) fail("heightmap MapPivot is missing its '" + sliderName + "' slider");

    (value as OneDProperty).expression = expression;
    (value as OneDProperty).expressionEnabled = true;
  }
};

/**
 * Creates (or refreshes) the heightmap composition for a mapcomp.
 *
 * Idempotent: re-running updates the size/duration, re-links the sliders and
 * re-places the tiles instead of duplicating comps or layers.
 */
export const createHeightmapComp = (
  sourceCompId: number,
  tileSpecs: TileLayerSpec[],
  options: HeightmapOptions = {}
): HeightmapResult => {
  const sourceComp = getCompById(sourceCompId);
  const sourcePivot = getMapPivot(sourceComp);
  const config: MapcompConfig = readSettings(sourcePivot);
  const opts = options || {};

  const name = opts.name && opts.name.length > 0 ? opts.name : sourceComp.name + HEIGHTMAP_SUFFIX;
  const minElevation = typeof opts.minElevation === "number" ? opts.minElevation : 0;
  const maxElevation = typeof opts.maxElevation === "number" ? opts.maxElevation : 6000;

  let placed: AddTilesResult | null = null;
  let comp: CompItem | null = null;
  let reused = false;

  app.beginUndoGroup("Mihirlayers: Heightmap Comp");
  try {
    comp = findCompByName(name);
    reused = comp !== null;

    if (!comp) {
      comp = app.project.items.addComp(
        name,
        sourceComp.width,
        sourceComp.height,
        1,
        sourceComp.duration > 0 ? sourceComp.duration : 10,
        sourceComp.frameRate
      );
    } else {
      // The source may have changed size, frame rate or duration since last time.
      comp.width = sourceComp.width;
      comp.height = sourceComp.height;
      comp.frameRate = sourceComp.frameRate;
      comp.duration = sourceComp.duration;
    }

    comp.workAreaStart = 0;
    comp.workAreaDuration = comp.duration;

    const ensured = ensurePivot(comp);
    const pivot = ensured.pivot;

    // Same Web Mercator projection as the source, but on linked sliders.
    applyMapcompConfig(pivot, config);
    applyMapPivotProjection(pivot, config);
    linkSliders(pivot, sourceComp);

    const tileOptions: AddTilesOptions = {
      removeStale: opts.removeStale !== false,
      // Heightmaps are a single elevation sample per view: no zoom crossfade and
      // no rainbow labels (they would show through a displacement map).
      labelByZoom: false,
      crossfadeZoom: false,
      folderName: comp.name + "_Heightmap",
    };

    placed = addTilesToMapcomp(comp.id, tileSpecs || [], tileOptions);
  } finally {
    app.endUndoGroup();
  }

  if (!comp) fail("could not create the heightmap composition");

  return {
    compId: comp.id,
    compName: comp.name,
    reused,
    tileLayers: placed ? placed.layerNames.length : 0,
    minElevation,
    maxElevation,
  };
};

/** Lists the heightmap comps that belong to a mapcomp (for tidy-up / status). */
export const findHeightmapComp = (sourceCompId: number): number | null => {
  const sourceComp = getCompById(sourceCompId);
  const found = findCompByName(sourceComp.name + HEIGHTMAP_SUFFIX);
  return found ? found.id : null;
};
