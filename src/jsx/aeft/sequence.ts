/**
 * sequence.ts — imports a rendered PNG sequence as one 2D layer.
 *
 * The Finalize counterpart of `tiles.ts`: where the tile pipeline parents
 * hundreds of 3D layers to MapPivot, this brings in a single `map_sequence` layer
 * holding one image per comp frame. After Effects then evaluates one static layer
 * instead of an expression tree, so scrubbing is instant and RAM stays flat.
 *
 * The two modes never coexist: importing a sequence removes the legacy `tile_*`
 * layers, and `addTilesToMapcomp()` removes the sequence layer when the user
 * switches back.
 */

import type { SequenceImportOptions, SequenceImportResult } from "../../js/core/types";

import {
  ANCHOR_POINT,
  MAP_PIVOT_LAYER_NAME,
  POSITION_PROP,
  fail,
  getCompById,
  getMapPivot,
  transformProperty,
} from "./mapcomp";
import { TILE_LAYER_PREFIX } from "../../js/core/projection";

/** Name of the single sequence layer. */
export const SEQUENCE_LAYER_NAME = "map_sequence";

/** Name every `tile_*` layer from the legacy mode starts with. */
const LEGACY_TILE_PREFIX = TILE_LAYER_PREFIX;

/** Layer-name prefixes that must always draw on top of the map. */
const OVERLAY_PREFIXES: string[] = ["draw_", "route_", "label_", "pin_", "callout_"];

const isOverlayLayer = (layer: Layer): boolean => {
  if (!layer) return false;
  if (layer.matchName === "ADBE Text Layer") return true;
  for (let i = 0; i < OVERLAY_PREFIXES.length; i++) {
    if (layer.name.indexOf(OVERLAY_PREFIXES[i]) === 0) return true;
  }
  return false;
};

/** Finds or creates a project folder at the project root. */
const ensureFolder = (name: string): FolderItem => {
  const root = app.project.rootFolder;
  for (let i = 1; i <= root.numItems; i++) {
    const item = root.item(i);
    if (item && item.typeName === "Folder" && item.name === name) {
      return item as FolderItem;
    }
  }
  const folder = app.project.items.addFolder(name);
  folder.parentFolder = root;
  return folder;
};

/** Removes a layer by name; returns how many were removed. */
const removeLayersNamed = (comp: CompItem, name: string): number => {
  let removed = 0;
  const doomed: Layer[] = [];
  for (let i = 1; i <= comp.numLayers; i++) {
    const layer = comp.layer(i);
    if (layer && layer.name === name) doomed.push(layer);
  }
  for (let i = 0; i < doomed.length; i++) {
    try {
      doomed[i].remove();
      removed++;
    } catch (error) {
      /* locked layer: leave it */
    }
  }
  return removed;
};

/** Removes every legacy `tile_*` layer; returns how many were removed. */
export const removeTileLayers = (comp: CompItem): number => {
  let removed = 0;
  const doomed: Layer[] = [];
  for (let i = 1; i <= comp.numLayers; i++) {
    const layer = comp.layer(i);
    if (layer && layer.name.indexOf(LEGACY_TILE_PREFIX) === 0) doomed.push(layer);
  }
  for (let i = 0; i < doomed.length; i++) {
    try {
      doomed[i].remove();
      removed++;
    } catch (error) {
      /* locked layer: leave it */
    }
  }
  return removed;
};

/**
 * Puts the sequence layer below every overlay and directly above MapPivot.
 *
 * `moveToEnd()` alone would drop it under the pivot and anything else the comp
 * holds; overlays drawn before Finalize must stay visible on top of the map.
 */
const placeSequenceLayer = (comp: CompItem, layer: AVLayer): void => {
  let lowestOverlayIndex = 0;
  let pivotIndex = 0;

  for (let i = 1; i <= comp.numLayers; i++) {
    const other = comp.layer(i);
    if (!other || other.index === layer.index) continue;
    if (other.name === MAP_PIVOT_LAYER_NAME) pivotIndex = other.index;
    else if (isOverlayLayer(other)) lowestOverlayIndex = other.index;
  }

  try {
    if (lowestOverlayIndex > 0) {
      // Below the furthest-down overlay.
      layer.moveAfter(comp.layer(lowestOverlayIndex));
    } else if (pivotIndex > 0) {
      // No overlays: sit directly above the pivot.
      layer.moveBefore(comp.layer(pivotIndex));
    } else {
      layer.moveToEnd();
    }
  } catch (error) {
    /* keep whatever order AE accepted */
  }
};

/** Frame count of an imported sequence, best-effort. */
const readSequenceFrameCount = (footage: FootageItem): number => {
  try {
    const source = footage.mainSource as unknown as { numFrames?: number; duration?: number };
    if (typeof source.numFrames === "number" && source.numFrames > 0) return source.numFrames;
  } catch (error) {
    /* fall through */
  }
  try {
    if (footage.frameDuration > 0 && footage.duration > 0) {
      return Math.max(1, Math.round(footage.duration / footage.frameDuration));
    }
  } catch (error) {
    /* fall through */
  }
  return 0;
};

/**
 * Imports `frame_00000.png …` as a comp-sized sequence layer.
 *
 * @throws when the comp or the first frame is missing
 */
export const importSequenceToMapcomp = (
  compId: number | string,
  firstFramePath: string,
  fps: number,
  options?: SequenceImportOptions
): SequenceImportResult => {
  const opts: SequenceImportOptions = options || {};
  const layerName = opts.layerName && opts.layerName.length > 0 ? opts.layerName : SEQUENCE_LAYER_NAME;
  const comp = getCompById(compId);

  const firstFile = new File(firstFramePath);
  if (!firstFile.exists) {
    fail("the first rendered frame is missing: " + firstFramePath);
  }

  const folderName =
    opts.folderName && opts.folderName.length > 0 ? opts.folderName : comp.name + "_Sequence";
  const safeFps = fps > 0 && isFinite(fps) ? fps : comp.frameRate;
  const removeTiles = opts.removeTiles !== false;

  app.beginUndoGroup("Mihirlayers: import PNG sequence");

  try {
    const folder = ensureFolder(folderName);

    // ImportOptions is what turns a single PNG into the whole numbered run.
    // `forceAlphabetical = false` keeps AE's numeric order, so frame_00009 sorts
    // before frame_00010 instead of lexically after frame_00010.
    const importOptions = new ImportOptions(firstFile);
    importOptions.sequence = true;
    importOptions.forceAlphabetical = false;

    let footage: FootageItem | null = null;
    try {
      footage = app.project.importFile(importOptions) as FootageItem;
    } catch (error) {
      footage = null;
    }

    if (!footage) {
      fail("After Effects could not import the sequence starting at " + firstFramePath);
    }

    const item = footage as FootageItem;
    item.parentFolder = folder;
    item.name = comp.name + "_Sequence";

    // Conform the sequence's own frame rate to the comp's, otherwise AE plays
    // 30 rendered frames as 25 fps footage and the move drifts out of sync.
    try {
      const source = item.mainSource as unknown as { conformFrameRate: number };
      source.conformFrameRate = safeFps;
    } catch (error) {
      /* some source types refuse conformance; the layer still works */
    }

    // Modes never stack: drop the sequence copy and the legacy pyramid first.
    removeLayersNamed(comp, layerName);
    const tilesRemoved = removeTiles ? removeTileLayers(comp) : 0;

    // Fail loudly if the pivot disappeared while we were importing.
    getMapPivot(comp);

    const layer = comp.layers.add(item);
    layer.name = layerName;
    layer.threeDLayer = false;
    layer.autoOrient = AutoOrientType.NO_AUTO_ORIENT;

    // Centred: anchor on the footage centre, position on the comp centre.
    const footageWidth = item.width > 0 ? item.width : comp.width;
    const footageHeight = item.height > 0 ? item.height : comp.height;
    (transformProperty(layer, ANCHOR_POINT) as TwoDOrThreeDProperty).setValue([
      footageWidth / 2,
      footageHeight / 2,
      0,
    ]);
    (transformProperty(layer, POSITION_PROP) as TwoDOrThreeDProperty).setValue([
      comp.width / 2,
      comp.height / 2,
      0,
    ]);

    placeSequenceLayer(comp, layer);

    // The whole comp, always: a trimmed sequence would silently shorten the map.
    try {
      layer.inPoint = 0;
      layer.outPoint = comp.duration;
    } catch (error) {
      /* already full length */
    }

    const frames = readSequenceFrameCount(item);

    return {
      compId: comp.id,
      compName: comp.name,
      layerName: layerName,
      footageName: item.name,
      frames: frames,
      fps: safeFps,
      tilesRemoved: tilesRemoved,
    };
  } finally {
    app.endUndoGroup();
  }
};

/** Removes the sequence layer if present; returns how many were removed. */
export const clearSequenceLayer = (compId: number | string): number => {
  const comp = getCompById(compId);
  return removeLayersNamed(comp, SEQUENCE_LAYER_NAME);
};

/** True when the comp already holds a sequence layer. */
export const hasSequenceLayer = (compId: number | string): boolean => {
  const comp = getCompById(compId);
  for (let i = 1; i <= comp.numLayers; i++) {
    const layer = comp.layer(i);
    if (layer && layer.name === SEQUENCE_LAYER_NAME) return true;
  }
  return false;
};
