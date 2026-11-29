/**
 * tiles.ts — imports cached tile PNGs into a mapcomp as 3D layers.
 *
 * Every tile becomes an ordinary image layer parented to `MapPivot`, positioned
 * in world-pixel space, so AE's own transform engine does all the panning,
 * zooming and tilting. Re-running a finalize is idempotent: matching layers are
 * re-positioned instead of duplicated, and layers for tiles that are no longer
 * needed are removed.
 *
 * When a comp holds more than one zoom level, the higher levels fade in as the
 * MapPivot zoom approaches them, which hides the resolution pop between levels.
 */

import type { AddTilesOptions, AddTilesResult, TileLayerSpec } from "../../js/core/types";

import { TILE_LAYER_PREFIX, padTileWindow, tileLayerName } from "../../js/core/projection";

/** Name of the single PNG-sequence layer (see `sequence.ts`). */
const SEQUENCE_LAYER_NAME = "map_sequence";

import {
  ANCHOR_POINT,
  MAP_PIVOT_LAYER_NAME,
  OPACITY_PROP,
  POSITION_PROP,
  SCALE_PROP,
  fail,
  getCompById,
  getMapPivot,
  readSettings,
  transformProperty,
} from "./mapcomp";

/* -------------------------------------------------------------------------- */
/* Layer order                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Layer name prefixes that must always render **above** the tile mosaic.
 *
 * `draw_*` = GeoJSON shape layers (draw.ts), `route_*` / `route_icon_*` =
 * flight arcs and road routes (draw.ts), `label_*` / `pin_*` / `callout_*` =
 * snapped labels and their pill / leader / badge shapes (labels.ts). Text layers
 * count as overlays whatever they are called.
 */
const OVERLAY_PREFIXES: string[] = ["draw_", "route_", "label_", "pin_", "callout_"];

const isOverlayLayer = (layer: Layer): boolean => {
  const name = layer.name;
  for (let i = 0; i < OVERLAY_PREFIXES.length; i++) {
    if (name.indexOf(OVERLAY_PREFIXES[i]) === 0) return true;
  }
  let matchName = "";
  try {
    matchName = layer.matchName;
  } catch (error) {
    matchName = "";
  }
  return matchName === "ADBE Text Layer";
};

/**
 * Keeps borders and labels on top of the tiles.
 *
 * AE adds every new layer at the top of the stack, so a Finalize run would
 * otherwise bury an existing `draw_*` border under hundreds of tile PNGs. The
 * tiles are moved to sit directly **below** the lowest overlay layer, preserving
 * their relative order (higher zoom stays above lower zoom for the crossfade).
 *
 * Returns the number of tile layers that were re-ordered.
 */
export const sinkTilesBelowOverlays = (compId: number): number => {
  const comp = getCompById(compId);
  const tiles: Layer[] = [];
  let lowestOverlay: Layer | null = null;

  // Bottom -> top, so the first overlay found is the lowest one.
  for (let i = comp.numLayers; i >= 1; i--) {
    const layer = comp.layer(i);
    if (!layer) continue;
    if (layer.name.indexOf(TILE_LAYER_PREFIX) === 0) {
      tiles.push(layer);
      continue;
    }
    if (!lowestOverlay && isOverlayLayer(layer)) lowestOverlay = layer;
  }

  // Nothing to order against: with no overlay layer in the comp nothing can
  // bury the tiles, and AE already added them at the top of the stack.
  if (!lowestOverlay || tiles.length === 0) return 0;

  // `moveAfter` = below in AE's layer stack. Bottom -> top order keeps the
  // tiles' original relative stacking (higher zoom stays on top of lower zoom).
  for (let i = 0; i < tiles.length; i++) {
    tiles[i].moveAfter(lowestOverlay);
  }
  return tiles.length;
};

/* -------------------------------------------------------------------------- */
/* Project items                                                              */
/* -------------------------------------------------------------------------- */

const ensureTileFolder = (comp: CompItem, folderName?: string): FolderItem => {
  const name = folderName && folderName.length > 0 ? folderName : comp.name + " Tiles";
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

/** Maps every already-imported footage path to its project item. */
const buildFootageIndex = (): { [path: string]: FootageItem } => {
  const index: { [path: string]: FootageItem } = {};
  const project = app.project;
  for (let i = 1; i <= project.numItems; i++) {
    const item = project.item(i);
    if (item && item.typeName === "Footage") {
      const footage = item as FootageItem;
      if (footage.file) {
        index[footage.file.fsName] = footage;
      }
    }
  }
  return index;
};

const importTile = (filePath: string, folder: FolderItem): FootageItem => {
  const file = new File(filePath);
  if (!file.exists) {
    fail("tile file is missing: " + filePath);
  }
  const options = new ImportOptions(file);
  const item = app.project.importFile(options) as FootageItem;
  item.parentFolder = folder;
  return item;
};

/* -------------------------------------------------------------------------- */
/* Placement                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Layer name for a placed tile.
 *
 * The wrapped `x` keeps names stable/canonical (and readable in the comp), but a
 * tile that arrives from the other side of the antimeridian shares its wrapped
 * index with a different placement, so the un-wrapped index is appended only
 * when the two differ: `tile_<z>_<x>_<y>_w<worldTileX>`. `tileZoomOfLayerName()`
 * only reads parts[1] (= z), so the crossfade keeps working.
 */
const tileLayerNameFor = (tile: TileLayerSpec, worldTileX: number): string => {
  const base = tileLayerName(tile.z, tile.x, tile.y);
  return worldTileX === tile.x ? base : base + "_w" + worldTileX;
};

/**
 * Trims a tile layer to the window where the camera actually needs it.
 *
 * This is the difference between a 300-tile mapcomp that scrubs smoothly and one
 * that stalls After Effects: a layer trimmed to 2 s of a 10 s comp is not
 * evaluated at all outside that range, instead of re-evaluating its zoom
 * crossfade expression on every frame (and on every keyframe drag).
 *
 * Assignments are individually guarded: AE refuses an out-point beyond a movie
 * source's duration, and a failed trim must never abort a finalize.
 */
const applyVisibilityWindow = (layer: AVLayer, comp: CompItem, tile: TileLayerSpec): void => {
  const first = tile.firstVisibleTime;
  const last = tile.lastVisibleTime;
  if (typeof first !== "number" || typeof last !== "number") return;
  if (!isFinite(first) || !isFinite(last)) return;

  const window = padTileWindow(first, last, comp.duration);
  if (!(window.end > window.start)) return;

  // Already correct (the usual case when re-finalizing): skip the assignment.
  if (Math.abs(layer.inPoint - window.start) < 0.0001 && Math.abs(layer.outPoint - window.end) < 0.0001) {
    return;
  }

  try {
    // Out-point first, so an in-point can never temporarily sit past it.
    layer.outPoint = window.end;
    layer.inPoint = window.start;
  } catch (error) {
    try {
      layer.inPoint = window.start;
    } catch (inner) {
      /* source too short for the window: leave the layer full-length */
    }
  }
};

/**
 * Removes any `map_sequence` layer so legacy tiles never stack under a sequence.
 * Returns how many were removed.
 */
const removeSequenceLayers = (comp: CompItem): number => {
  const doomed: Layer[] = [];
  for (let i = 1; i <= comp.numLayers; i++) {
    const layer = comp.layer(i);
    if (layer && layer.name === SEQUENCE_LAYER_NAME) doomed.push(layer);
  }
  let removed = 0;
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
 * Applies the world-pixel placement to a tile layer.
 *
 * `centerX`/`centerY` are the *centres* of the tile in the pivot's world space
 * and `scalePct` converts the tile's own pixels into that space, so neighbouring
 * tiles always abut pixel-perfectly.
 */
const applyTileTransform = (
  layer: AVLayer,
  centerX: number,
  centerY: number,
  scalePct: number,
  imageWidth: number,
  imageHeight: number
): void => {
  (transformProperty(layer, ANCHOR_POINT) as TwoDOrThreeDProperty).setValue([
    imageWidth / 2,
    imageHeight / 2,
    0,
  ]);
  (transformProperty(layer, POSITION_PROP) as TwoDOrThreeDProperty).setValue([
    centerX,
    centerY,
    0,
  ]);
  (transformProperty(layer, SCALE_PROP) as TwoDOrThreeDProperty).setValue([
    scalePct,
    scalePct,
    100,
  ]);
};

const sortTilesByZoom = (tiles: TileLayerSpec[]): TileLayerSpec[] => {
  const copy: TileLayerSpec[] = [];
  for (let i = 0; i < tiles.length; i++) copy.push(tiles[i]);
  copy.sort((a, b) => a.z - b.z);
  return copy;
};

const removeStaleTiles = (comp: CompItem, expected: { [name: string]: boolean }): number => {
  let removed = 0;
  for (let i = comp.numLayers; i >= 1; i--) {
    const layer = comp.layer(i);
    if (!layer) continue;
    if (layer.name.indexOf(TILE_LAYER_PREFIX) !== 0) continue;
    if (expected[layer.name]) continue;
    layer.remove();
    removed++;
  }
  return removed;
};

/* -------------------------------------------------------------------------- */
/* Zoom-level crossfade                                                       */
/* -------------------------------------------------------------------------- */

/** Reads the zoom level back out of a `tile_<z>_<x>_<y>` layer name. */
const tileZoomOfLayerName = (name: string): number => {
  const parts = name.split("_");
  if (parts.length < 4) return -1;
  const zoom = Number(parts[1]);
  return isFinite(zoom) ? zoom : -1;
};

/**
 * Opacity ramps from 0 at `z - 1` to 100 at `z`, so a higher zoom level fades in
 * over the (always fully visible) lower level instead of popping.
 */
const crossfadeExpression = (zoomLevel: number): string => {
  const lines: string[] = [
    "// Mihirlayers zoom crossfade for z" + zoomLevel,
    'var zc = thisComp.layer("' + MAP_PIVOT_LAYER_NAME + '").effect("Zoom")(1);',
    "var t = zc - " + (zoomLevel - 1) + ";",
    "Math.max(0, Math.min(1, t)) * 100",
  ];
  return lines.join("\n");
};

/**
 * Walks the comp's tile layers and applies the crossfade. The lowest zoom level
 * keeps a static 100% opacity so the frame can never show a hole.
 */
export const applyZoomCrossfade = (compId: number): number => {
  const comp = getCompById(compId);

  const layers: AVLayer[] = [];
  const zooms: number[] = [];
  let minZoom = -1;

  for (let i = 1; i <= comp.numLayers; i++) {
    const layer = comp.layer(i);
    if (!layer || layer.name.indexOf(TILE_LAYER_PREFIX) !== 0) continue;
    const zoom = tileZoomOfLayerName(layer.name);
    if (zoom < 0) continue;
    layers.push(layer as AVLayer);
    zooms.push(zoom);
    if (minZoom < 0 || zoom < minZoom) minZoom = zoom;
  }

  for (let i = 0; i < layers.length; i++) {
    const opacity = transformProperty(layers[i], OPACITY_PROP) as OneDProperty;
    if (zooms[i] === minZoom) {
      if (opacity.expressionEnabled) {
        opacity.expression = "";
        opacity.expressionEnabled = false;
      }
      opacity.setValue(100);
    } else {
      opacity.expression = crossfadeExpression(zooms[i]);
      opacity.expressionEnabled = true;
    }
  }

  return layers.length;
};

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Imports cached tile PNGs and lays them out as 3D layers parented to the
 * MapPivot, in world-pixel space. Idempotent: existing tile layers with the
 * same name are re-positioned instead of duplicated.
 */
export const addTilesToMapcomp = (
  compId: number,
  tiles: TileLayerSpec[],
  options: AddTilesOptions = {}
): AddTilesResult => {
  const comp = getCompById(compId);
  const pivot = getMapPivot(comp);

  // Switching back to the legacy mode must not leave the sequence layer on top
  // of the tiles (or vice versa): the two modes never coexist in one comp.
  const sequenceRemoved = removeSequenceLayers(comp);
  const config = readSettings(pivot);
  const opts = options || {};
  const folder = ensureTileFolder(comp, opts.folderName);
  const index = buildFootageIndex();
  const expected: { [name: string]: boolean } = {};
  const layerNames: string[] = [];

  let added = 0;
  let updated = 0;
  let skipped = 0;
  let removed = 0;

  app.beginUndoGroup("Mihirlayers: Add Tiles");
  try {
    const sorted = sortTilesByZoom(tiles || []);
    for (let i = 0; i < sorted.length; i++) {
      const tile = sorted[i];
      // Un-wrapped index: negative or >= 2^z across the antimeridian, so the
      // tile is placed continuously instead of jumping to the other side.
      const worldTileX = typeof tile.worldTileX === "number" ? tile.worldTileX : tile.x;
      const layerName = tileLayerNameFor(tile, worldTileX);
      expected[layerName] = true;
      layerNames.push(layerName);

      // Convert this tile's own pixels into the pivot's world space.
      const ratio = Math.pow(2, config.refZoom - tile.z);
      const tilePixels = tile.tileSize && tile.tileSize > 0 ? tile.tileSize : config.tileSize;
      const centerX = (worldTileX * tilePixels + tilePixels / 2) * ratio;
      const centerY = (tile.y * tilePixels + tilePixels / 2) * ratio;
      // A captured tile may be larger than `tilePixels` (HiDPI), so the scale is
      // derived from the real image width rather than assumed to be 1:1.
      const scaleFor = (imageWidth: number): number =>
        imageWidth > 0 ? (tilePixels * ratio * 100) / imageWidth : ratio * 100;

      const existing = comp.layers.byName(layerName);
      if (existing) {
        const existingLayer = existing as AVLayer;
        const source = existingLayer.source as FootageItem | null;
        const imageWidth = source ? source.width : tilePixels;
        const imageHeight = source ? source.height : tilePixels;
        applyTileTransform(
          existingLayer,
          centerX,
          centerY,
          scaleFor(imageWidth),
          imageWidth,
          imageHeight
        );
        applyVisibilityWindow(existingLayer, comp, tile);
        existingLayer.shy = true;
        updated++;
        continue;
      }

      const file = new File(tile.filePath);
      if (!file.exists) {
        skipped++;
        continue;
      }

      let footage: FootageItem = index[tile.filePath];
      if (!footage) {
        footage = importTile(tile.filePath, folder);
        index[tile.filePath] = footage;
      }

      const layer = comp.layers.add(footage);
      layer.name = layerName;
      layer.threeDLayer = true;
      layer.autoOrient = AutoOrientType.NO_AUTO_ORIENT;
      layer.parent = pivot;
      if (opts.labelByZoom) {
        layer.label = 1 + (tile.z % 15);
      }
      applyTileTransform(
        layer,
        centerX,
        centerY,
        scaleFor(footage.width),
        footage.width,
        footage.height
      );
      // Trim to the window the camera needs it and tuck it away in the timeline:
      // hundreds of full-length tile layers would otherwise all evaluate on every
      // frame while scrubbing or dragging keyframes.
      applyVisibilityWindow(layer, comp, tile);
      layer.shy = true;
      added++;
    }

    // Keep the timeline readable: only MapPivot and the overlays stay visible.
    if (added > 0 || updated > 0) {
      comp.hideShyLayers = true;
    }

    if (opts.removeStale) {
      removed = removeStaleTiles(comp, expected);
    }

    // Borders/labels drawn before this run must stay above the new tiles.
    sinkTilesBelowOverlays(comp.id);

    if (opts.crossfadeZoom !== false) {
      applyZoomCrossfade(comp.id);
    }
  } finally {
    app.endUndoGroup();
  }

  return {
    compId: comp.id,
    added,
    updated,
    skipped,
    removed,
    layerNames,
    sequenceRemoved,
  };
};

/** Removes every tile layer from a mapcomp (the imported footage is kept). */
export const clearTileLayers = (compId: number): number => {
  const comp = getCompById(compId);
  let removed = 0;
  app.beginUndoGroup("Mihirlayers: Clear Tiles");
  try {
    for (let i = comp.numLayers; i >= 1; i--) {
      const layer = comp.layer(i);
      if (layer && layer.name.indexOf(TILE_LAYER_PREFIX) === 0) {
        layer.remove();
        removed++;
      }
    }
  } finally {
    app.endUndoGroup();
  }
  return removed;
};

/** Lists the tile layers currently inside a mapcomp. */
export const getMapcompTileLayers = (compId: number): string[] => {
  const comp = getCompById(compId);
  const names: string[] = [];
  for (let i = 1; i <= comp.numLayers; i++) {
    const layer = comp.layer(i);
    if (layer && layer.name.indexOf(TILE_LAYER_PREFIX) === 0) {
      names.push(layer.name);
    }
  }
  return names;
};
