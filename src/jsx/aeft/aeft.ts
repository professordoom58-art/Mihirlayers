/**
 * After Effects (AEFT) host entry point.
 *
 * Every symbol exported from this file becomes callable from the panel through
 * `evalTS("symbolName", ...)`, so keep the surface intentional and typed.
 * Internal helpers exported by the modules below (getCompById, transformProperty,
 * …) are deliberately NOT re-exported here.
 */

import {
  helloVoid,
  helloError,
  helloStr,
  helloNum,
  helloArrayStr,
  helloObj,
} from "../utils/samples";
export { helloError, helloStr, helloNum, helloArrayStr, helloObj, helloVoid };

// --- Mapcomp / MapPivot -----------------------------------------------------
export {
  MAP_PIVOT_LAYER_NAME,
  MAP_PIVOT_SLIDERS,
  DEFAULT_TILE_SIZE,
  DEFAULT_REF_ZOOM,
  compExists,
  findCompById,
  createMapcomp,
  getMapcompInfo,
  getMapcompView,
  setViewKeyframe,
  analyseMapcomp,
  getActiveMapcompView,
  getProjectCacheDir,
  sampleCompFrames,
} from "./mapcomp";

// --- Tile layers ------------------------------------------------------------
export {
  addTilesToMapcomp,
  clearTileLayers,
  getMapcompTileLayers,
  applyZoomCrossfade,
  sinkTilesBelowOverlays,
} from "./tiles";

// --- PNG sequence (single 2D layer, the default Finalize mode) --------------
export {
  SEQUENCE_LAYER_NAME,
  importSequenceToMapcomp,
  clearSequenceLayer,
  hasSequenceLayer,
  removeTileLayers,
} from "./sequence";

// --- GeoJSON -> Shape Layers ------------------------------------------------
export {
  drawGeoJsonFeatures,
  drawRoute,
  DEFAULT_ROUTE_STYLE,
  ensureGeoLayerFolder,
  scaleCompensatedExpression,
} from "./draw";

// --- Snapped labels ---------------------------------------------------------
export { addSnappedLabel, moveSnappedLabel, projectLngLatToWorld } from "./labels";

// --- Heightmap comp (AWS Terrarium) -----------------------------------------
export { createHeightmapComp, findHeightmapComp, HEIGHTMAP_SUFFIX } from "./heightmap";

export const helloWorld = () => {
  alert("Hello from After Effects!");
  app.project.activeItem;
};
