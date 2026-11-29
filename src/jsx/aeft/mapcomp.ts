/**
 * mapcomp.ts — ExtendScript host adapter for the "MapPivot" mapcomp.
 *
 * ARCHITECTURE
 * ------------
 * After Effects does the camera interpolation natively. A single 3D null,
 * `MapPivot`, is driven by five slider controls:
 *
 *   Latitude, Longitude, Zoom, Bearing, Pitch
 *
 * Three expressions on the pivot turn those five numbers into a Web Mercator
 * transform, once (not per frame, per tile, or per render):
 *
 *   Anchor Point -> projected world pixel of (lng, lat) at `refZoom`
 *   Scale        -> 100 * 2^(zoom - refZoom)   (percent)
 *   Orientation  -> [pitch, 0, -bearing]
 *
 * Tiles are imported as ordinary 3D image layers parented to the pivot and
 * positioned in world-pixel space, so panning/zooming/rotating is free and
 * resolution-independent at the edges of the frame.
 *
 * CONSTRAINTS
 * -----------
 * This file runs inside ExtendScript (ES3): no Array.prototype.map/filter,
 * no `for..of`, no `Object` static helpers (keys/assign), no template literals
 * needed, and any string built for AE expressions must use only ES3 `Math`
 * functions.
 */

import type {
  ActiveMapcomp,
  AddTilesOptions,
  AddTilesResult,
  AnalyseResult,
  FrameSample,
  MapcompConfig,
  MapcompInfo,
  MapcompOptions,
  MapView,
  SetViewOptions,
  SliderName,
  ViewSample,
} from "../../js/core/types";

import {
  clamp,
  clampLatitude,
  clampPitch,
  normalizeBearing,
  TILE_LAYER_PREFIX,
  tileLayerName,
  worldSize,
} from "../../js/core/projection";
import { join } from "../utils/utils";

/* -------------------------------------------------------------------------- */
/* Public constants                                                           */
/* -------------------------------------------------------------------------- */

export const MAP_PIVOT_LAYER_NAME = "MapPivot";

/** Slider order matters: effects are added (and named) in this sequence. */
export const MAP_PIVOT_SLIDERS: SliderName[] = [
  "Latitude",
  "Longitude",
  "Zoom",
  "Bearing",
  "Pitch",
];

export const DEFAULT_TILE_SIZE = 512;

/**
 * Zoom whose world-pixel space the pivot works in.
 *
 * Trade-off: higher values keep tile images at 100% (sharpest) but grow the
 * coordinate range, and AE's 32-bit transform maths loses sub-pixel precision
 * far from the origin. 12 => a 2,097,152 px world, ~0.25 px worst-case error.
 */
export const DEFAULT_REF_ZOOM = 12;

/** Pitch beyond this makes the ground plane degenerate in a 3D null. */
export const MAX_PITCH = 85;

/* -------------------------------------------------------------------------- */
/* Property match names (stable across AE versions and locales)                */
/* -------------------------------------------------------------------------- */

export const EFFECT_PARADE = "ADBE Effect Parade";
export const SLIDER_MATCH_NAME = "ADBE Slider Control";
export const TRANSFORM_GROUP = "ADBE Transform Group";
export const ANCHOR_POINT = "ADBE Anchor Point";
export const POSITION_PROP = "ADBE Position";
export const SCALE_PROP = "ADBE Scale";
export const ORIENTATION_PROP = "ADBE Orientation";
export const OPACITY_PROP = "ADBE Opacity";

/* -------------------------------------------------------------------------- */
/* Small ES3 helpers                                                          */
/* -------------------------------------------------------------------------- */

export const fail = (message: string): never => {
  throw new Error("Mihirlayers: " + message);
};

export const round = (value: number): number => Math.round(value);

/**
 * Resolves a composition by its **item ID** — which is what `comp.id` returns
 * and what `createMapcomp()` hands back to the panel.
 *
 * The previous implementation used `app.project.item(compId)`, but
 * `Project.item(n)` takes a **1-based index**, not an ID. Once a project has
 * more items than the comp's ID, that call throws "composition N does not
 * exist"; when it happens to be in range it silently returns a *different*
 * item (a footage or folder), which then fails as "not a composition".
 *
 * @returns the comp, or null when no comp carries that id
 */
export const findCompById = (compId: number | string): CompItem | null => {
  // The JSON bridge can hand us a numeric string; normalise first.
  const targetId = Number(compId);
  if (!targetId || isNaN(targetId)) return null;

  // 1. Official ID lookup (AE 6+). Cheapest and index-independent.
  try {
    if (app.project.itemByID) {
      const byId = app.project.itemByID(targetId);
      if (byId && byId.typeName === "Composition") return byId as CompItem;
    }
  } catch (error) {
    /* older hosts: fall through to the scan */
  }

  // 2. Linear scan over 1-based indices, comparing `id` (never `item(compId)`:
  //    that parameter is a position, not an ID).
  const project = app.project;
  for (let i = 1; i <= project.numItems; i++) {
    const item = project.item(i);
    if (item && item.typeName === "Composition" && item.id === targetId) {
      return item as CompItem;
    }
  }

  return null;
};

/** Cheap existence check, so the panel can validate a cached compId. */
export const compExists = (compId: number | string): boolean => findCompById(compId) !== null;

/** @throws when the id does not resolve to a composition */
export const getCompById = (compId: number | string): CompItem => {
  const comp = findCompById(compId);
  return (
    comp || fail("composition " + Number(compId) + " does not exist (it may have been deleted)")
  );
};

/**
 * Finds the MapPivot null inside a comp.
 * @throws when the comp has no pivot (i.e. it is not a mapcomp)
 */
export const getMapPivot = (comp: CompItem): AVLayer => {
  const layer = comp.layers.byName(MAP_PIVOT_LAYER_NAME);
  if (!layer) {
    fail("composition '" + comp.name + "' has no '" + MAP_PIVOT_LAYER_NAME + "' null");
  }
  return layer as AVLayer;
};

export const transformGroup = (layer: AVLayer): PropertyGroup => {
  return layer.property(TRANSFORM_GROUP) as PropertyGroup;
};

export const transformProperty = (layer: AVLayer, matchName: string): Property => {
  const property = transformGroup(layer).property(matchName) as Property;
  if (!property) fail("missing transform property " + matchName);
  return property;
};

export const effectParade = (layer: AVLayer): PropertyGroup => {
  return layer.property(EFFECT_PARADE) as PropertyGroup;
};

/**
 * The value property *inside* a Slider Control effect.
 *
 * `effectParade(layer).addProperty("ADBE Slider Control")` returns the effect
 * PropertyGroup, not the number. Only the inner `ADBE Slider Control-0001`
 * property has `setValue` / `setValueAtTime` / `numKeys`. Casting the group to
 * `OneDProperty` type-checks but explodes at runtime with
 * "findSlider(...).setValue is undefined", so every slider access goes here.
 */
export const SLIDER_VALUE_MATCH_NAME = "ADBE Slider Control-0001";

export const sliderValueProperty = (effect: PropertyGroup): OneDProperty => {
  let value: Property | null = null;

  try {
    value = effect.property(SLIDER_VALUE_MATCH_NAME) as Property | null;
  } catch (error) {
    value = null;
  }

  if (!value) {
    // Older/odd locales: the match name is stable but fall back to index 1.
    try {
      value = effect.property(1) as Property | null;
    } catch (error) {
      value = null;
    }
  }

  if (!value) {
    return fail("effect '" + effect.name + "' has no slider value property");
  }

  return value as OneDProperty;
};

/** Looks up an effect group by its (user-visible) name. */
export const findEffect = (layer: AVLayer, name: string): PropertyGroup => {
  const parade = effectParade(layer);
  for (let i = 1; i <= parade.numProperties; i++) {
    const candidate = parade.property(i);
    if (candidate && candidate.name === name) {
      return candidate as PropertyGroup;
    }
  }
  return fail("'" + name + "' effect not found on '" + layer.name + "'");
};

/**
 * Adds a Slider Control and returns its *value* property.
 *
 * AE invalidates property handles whenever the effect stack changes, so add
 * every slider first and only then look them up with `findSlider()`.
 */
export const addSlider = (layer: AVLayer, name: string): OneDProperty => {
  const effect = effectParade(layer).addProperty(SLIDER_MATCH_NAME) as PropertyGroup;
  effect.name = name;
  return sliderValueProperty(effect);
};

/** Resolves a named slider to the value property that accepts numbers. */
export const findSlider = (layer: AVLayer, name: string): OneDProperty => {
  return sliderValueProperty(findEffect(layer, name));
};

/* -------------------------------------------------------------------------- */
/* Web Mercator expressions                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Anchor point expression: the world pixel under the centre of the comp.
 * Written with ES3 `Math` only, because it is evaluated by AE, not by us.
 */
const anchorPointExpression = (config: MapcompConfig): string => {
  const lines: string[] = [
    "// Mihirlayers MapPivot anchor (Web Mercator world px at z" + config.refZoom + ")",
    "var W = " + config.globalMapSize + ";",
    "var lat = Math.max(" + -85.05112878 + ", Math.min(85.05112878, effect(\"Latitude\")(1)));",
    "var lng = effect(\"Longitude\")(1);",
    "var rad = lat * Math.PI / 180;",
    "var s = Math.sin(rad);",
    "var y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * W;",
    "var x = ((lng + 180) / 360) * W;",
    "[x, y, 0]",
  ];
  return lines.join("\n");
};

/** Scale expression: 1 world pixel at `refZoom` -> 1 comp pixel at that zoom. */
const scaleExpression = (config: MapcompConfig): string => {
  const lines: string[] = [
    "// Mihirlayers MapPivot scale: 2^(zoom - " + config.refZoom + ")",
    "var s = Math.pow(2, effect(\"Zoom\")(1) - " + config.refZoom + ") * 100;",
    "[s, s, 100]",
  ];
  return lines.join("\n");
};

/**
 * Orientation expression: tilt the plane instead of moving a camera.
 * AE applies orientation as X then Y then Z, so the pitch tilt is rotated by
 * the bearing afterwards — exactly the order a real camera uses.
 */
const orientationExpression = (): string => {
  const lines: string[] = [
    "// Mihirlayers MapPivot orientation: tilt then yaw",
    "var p = Math.max(" + -MAX_PITCH + ", Math.min(" + MAX_PITCH + ", effect(\"Pitch\")(1)));",
    "var b = effect(\"Bearing\")(1);",
    "[p, 0, -b]",
  ];
  return lines.join("\n");
};

/* -------------------------------------------------------------------------- */
/* Settings stored on the pivot                                               */
/* -------------------------------------------------------------------------- */

interface StoredSettings {
  mihirlayers: number;
  tileSize: number;
  refZoom: number;
  globalMapSize: number;
}

const buildSettings = (config: MapcompConfig): StoredSettings => ({
  mihirlayers: 1,
  tileSize: config.tileSize,
  refZoom: config.refZoom,
  globalMapSize: config.globalMapSize,
});

const writeSettings = (pivot: AVLayer, config: MapcompConfig): void => {
  pivot.comment = JSON.stringify(buildSettings(config));
};

export const readSettings = (pivot: AVLayer): MapcompConfig => {
  const fallback: MapcompConfig = {
    tileSize: DEFAULT_TILE_SIZE,
    refZoom: DEFAULT_REF_ZOOM,
    globalMapSize: worldSize(DEFAULT_REF_ZOOM, DEFAULT_TILE_SIZE),
  };
  const raw = pivot.comment;
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as StoredSettings;
    if (!parsed || !parsed.refZoom) return fallback;
    const tileSize = parsed.tileSize || DEFAULT_TILE_SIZE;
    const refZoom = parsed.refZoom;
    return {
      tileSize,
      refZoom,
      globalMapSize: parsed.globalMapSize || worldSize(refZoom, tileSize),
    };
  } catch (error) {
    return fallback;
  }
};

/* -------------------------------------------------------------------------- */
/* Mapcomp creation                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Writes the three Web Mercator expressions (anchor, scale, orientation) that
 * turn the five sliders into a camera transform.
 *
 * Shared by `createMapcomp()` and by the heightmap comp, which needs the same
 * projection on top of *linked* sliders.
 */
export const applyMapPivotProjection = (pivot: AVLayer, config: MapcompConfig): void => {
  const anchorProp = transformProperty(pivot, ANCHOR_POINT);
  anchorProp.expression = anchorPointExpression(config);
  anchorProp.expressionEnabled = true;

  const scaleProp = transformProperty(pivot, SCALE_PROP);
  scaleProp.expression = scaleExpression(config);
  scaleProp.expressionEnabled = true;

  const orientationProp = transformProperty(pivot, ORIENTATION_PROP);
  orientationProp.expression = orientationExpression();
  orientationProp.expressionEnabled = true;
};

/**
 * Stores the map settings on the pivot's comment field, where `readSettings()`
 * finds them (tile size, reference zoom and the world size they imply).
 */
export const applyMapcompConfig = (pivot: AVLayer, config: MapcompConfig): void => {
  writeSettings(pivot, config);
};

/**
 * Creates a mapcomp: a composition containing only the `MapPivot` 3D null,
 * already wired with sliders + expressions so that animating the sliders pans,
 * zooms and rotates the map.
 */
export const createMapcomp = (
  name: string,
  width: number,
  height: number,
  duration: number,
  fps: number,
  options: MapcompOptions = {}
): MapcompInfo => {
  const opts = options || {};
  const tileSize = opts.tileSize && opts.tileSize > 0 ? round(opts.tileSize) : DEFAULT_TILE_SIZE;
  const refZoom =
    typeof opts.refZoom === "number" && opts.refZoom >= 0 ? opts.refZoom : DEFAULT_REF_ZOOM;
  const config: MapcompConfig = {
    tileSize,
    refZoom,
    globalMapSize: worldSize(refZoom, tileSize),
  };

  const compWidth = Math.max(1, round(width));
  const compHeight = Math.max(1, round(height));
  const compDuration = duration > 0 ? duration : 10;
  const compFps = fps > 0 ? fps : 30;

  app.beginUndoGroup("Mihirlayers: New Mapcomp");
  try {
    const comp = app.project.items.addComp(
      name || "Mapcomp",
      compWidth,
      compHeight,
      1,
      compDuration,
      compFps
    );
    comp.workAreaStart = 0;
    comp.workAreaDuration = comp.duration;

    const pivot = comp.layers.addNull();
    pivot.name = MAP_PIVOT_LAYER_NAME;
    pivot.threeDLayer = true;
    pivot.autoOrient = AutoOrientType.NO_AUTO_ORIENT;
    pivot.locked = false;

    // The pivot sits at the centre of the comp; the anchor point (driven by an
    // expression) decides which world pixel is under the centre of the frame.
    (transformProperty(pivot, POSITION_PROP) as TwoDOrThreeDProperty).setValue([
      comp.width / 2,
      comp.height / 2,
      0,
    ]);

    for (let i = 0; i < MAP_PIVOT_SLIDERS.length; i++) {
      addSlider(pivot, MAP_PIVOT_SLIDERS[i]);
    }

    // Sensible starting view so the comp renders something immediately.
    findSlider(pivot, "Latitude").setValue(0);
    findSlider(pivot, "Longitude").setValue(0);
    findSlider(pivot, "Zoom").setValue(Math.min(refZoom, 2));
    findSlider(pivot, "Bearing").setValue(0);
    findSlider(pivot, "Pitch").setValue(0);

    applyMapPivotProjection(pivot, config);
    writeSettings(pivot, config);

    comp.openInViewer();
    return {
      compId: comp.id,
      compName: comp.name,
      width: comp.width,
      height: comp.height,
      duration: comp.duration,
      fps: compFps,
      frameRate: comp.frameRate,
      mapPivotLayerName: MAP_PIVOT_LAYER_NAME,
      tileSize: config.tileSize,
      refZoom: config.refZoom,
      globalMapSize: config.globalMapSize,
    };
  } finally {
    app.endUndoGroup();
  }
};

/** Metadata for an existing mapcomp (cheap; no layer iteration beyond byName). */
export const getMapcompInfo = (compId: number): MapcompInfo => {
  const comp = getCompById(compId);
  const pivot = getMapPivot(comp);
  const config = readSettings(pivot);
  return {
    compId: comp.id,
    compName: comp.name,
    width: comp.width,
    height: comp.height,
    duration: comp.duration,
    fps: comp.frameRate,
    frameRate: comp.frameRate,
    mapPivotLayerName: MAP_PIVOT_LAYER_NAME,
    tileSize: config.tileSize,
    refZoom: config.refZoom,
    globalMapSize: config.globalMapSize,
  };
};

/** Reads the evaluated slider values at a time (defaults to the current time). */
export const getMapcompView = (compId: number, time?: number): ViewSample => {
  const comp = getCompById(compId);
  const pivot = getMapPivot(comp);
  const at = typeof time === "number" ? time : comp.time;
  return {
    time: at,
    lat: findSlider(pivot, "Latitude").valueAtTime(at, false),
    lng: findSlider(pivot, "Longitude").valueAtTime(at, false),
    zoom: findSlider(pivot, "Zoom").valueAtTime(at, false),
    bearing: findSlider(pivot, "Bearing").valueAtTime(at, false),
    pitch: findSlider(pivot, "Pitch").valueAtTime(at, false),
  };
};

/* -------------------------------------------------------------------------- */
/* Frame sampling (PNG sequence)                                              */
/* -------------------------------------------------------------------------- */

/**
 * Bakes every comp frame of the camera into a flat array of plain objects.
 *
 * One `valueAtTime(t, false)` per slider per frame is the only way to get AE's
 * *exact* easing into the sequence renderer: `false` means "no pre-expression",
 * so Easy Ease, Graph Editor handles and hold keys all arrive as AE itself
 * evaluates them, without a single expression in the rendered output.
 *
 * ES3-only and deliberately allocation-light: a 10 s 30 fps move is 300 objects
 * crossing the CEP bridge, which the JSON layer handles fine, but thousands of
 * per-frame property lookups would not survive 4K long-form comps.
 */
export const sampleCompFrames = (compId: number | string): FrameSample[] => {
  const comp = getCompById(compId);
  const pivot = getMapPivot(comp);

  const fps = comp.frameRate > 0 ? comp.frameRate : 25;
  const frameCount = Math.max(1, Math.round(comp.duration * fps));

  // Resolve the five slider properties once, outside the loop.
  const latProp = findSlider(pivot, "Latitude");
  const lngProp = findSlider(pivot, "Longitude");
  const zoomProp = findSlider(pivot, "Zoom");
  const bearingProp = findSlider(pivot, "Bearing");
  const pitchProp = findSlider(pivot, "Pitch");

  const frames: FrameSample[] = [];

  // Frame f lives at t = f / fps, the same convention AE uses for comp frames.
  for (let index = 0; index < frameCount; index++) {
    const at = index / fps;
    frames.push({
      frameIndex: index,
      lat: latProp.valueAtTime(at, false),
      lng: lngProp.valueAtTime(at, false),
      zoom: zoomProp.valueAtTime(at, false),
      bearing: bearingProp.valueAtTime(at, false),
      pitch: pitchProp.valueAtTime(at, false),
    });
  }

  return frames;
};

/* -------------------------------------------------------------------------- */
/* View keyframes                                                             */
/* -------------------------------------------------------------------------- */

const writeViewAtTime = (pivot: AVLayer, view: MapView, time: number): void => {
  findSlider(pivot, "Latitude").setValueAtTime(time, clampLatitude(view.lat));
  findSlider(pivot, "Longitude").setValueAtTime(time, view.lng);
  findSlider(pivot, "Zoom").setValueAtTime(time, clamp(view.zoom, 0, 24));
  findSlider(pivot, "Bearing").setValueAtTime(time, normalizeBearing(view.bearing));
  findSlider(pivot, "Pitch").setValueAtTime(time, clampPitch(view.pitch, MAX_PITCH));
};

/**
 * Gives a 1D property "auto bezier"-like easing: bezier keys whose tangents are
 * the centred difference of the neighbouring values, so the camera keeps a
 * continuous velocity through every keyframe instead of easing to a stop.
 */
const applySmoothEases = (slider: OneDProperty): void => {
  const count = slider.numKeys;
  if (count < 1) return;
  const influence = 16.667; // AE's "auto bezier" influence
  for (let key = 1; key <= count; key++) {
    const time = slider.keyTime(key);
    const value = slider.keyValue(key);
    let speed = 0;
    if (key > 1 && key < count) {
      const span = slider.keyTime(key + 1) - slider.keyTime(key - 1);
      speed = span > 0 ? (slider.keyValue(key + 1) - slider.keyValue(key - 1)) / span : 0;
    } else if (key < count) {
      const span = slider.keyTime(key + 1) - time;
      speed = span > 0 ? (slider.keyValue(key + 1) - value) / span : 0;
    } else if (key > 1) {
      const span = time - slider.keyTime(key - 1);
      speed = span > 0 ? (value - slider.keyValue(key - 1)) / span : 0;
    }
    const ease = new KeyframeEase(speed, influence);
    slider.setTemporalEaseAtKey(key, [ease], [ease]);
  }
};

const applyInterpolation = (pivot: AVLayer, mode: string): void => {
  const linear = mode === "linear";
  for (let i = 0; i < MAP_PIVOT_SLIDERS.length; i++) {
    const slider = findSlider(pivot, MAP_PIVOT_SLIDERS[i]);
    if (!slider.numKeys) continue;
    for (let key = 1; key <= slider.numKeys; key++) {
      const type = linear ? KeyframeInterpolationType.LINEAR : KeyframeInterpolationType.BEZIER;
      slider.setInterpolationTypeAtKey(key, type, type);
    }
    if (!linear) applySmoothEases(slider);
  }
};

/**
 * Writes a camera view as keyframes on the five MapPivot sliders at a time
 * (defaults to the current time of the composition).
 */
export const setViewKeyframe = (
  compId: number,
  view: MapView,
  options: SetViewOptions = {}
): ViewSample => {
  const comp = getCompById(compId);
  const pivot = getMapPivot(comp);
  const opts = options || {};
  const time = typeof opts.time === "number" ? opts.time : comp.time;

  app.beginUndoGroup("Mihirlayers: Set View Keyframe");
  try {
    writeViewAtTime(pivot, view, time);
    applyInterpolation(pivot, opts.interpolation || "smooth");
  } finally {
    app.endUndoGroup();
  }

  return {
    time,
    lat: clampLatitude(view.lat),
    lng: view.lng,
    zoom: clamp(view.zoom, 0, 24),
    bearing: normalizeBearing(view.bearing),
    pitch: clampPitch(view.pitch, MAX_PITCH),
  };
};

/* -------------------------------------------------------------------------- */
/* Analysis                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Samples the *evaluated* slider values across the work area, so all easing and
 * expression work is baked into the numbers the panel receives. Nothing is
 * written and the playhead is left untouched.
 */
export const analyseMapcomp = (compId: number, sampleStepFrames: number): AnalyseResult => {
  const comp = getCompById(compId);
  const pivot = getMapPivot(comp);

  const step = Math.max(1, round(sampleStepFrames || 1));
  const frameRate = comp.frameRate;
  const startTime = comp.workAreaStart;
  const duration = comp.workAreaDuration > 0 ? comp.workAreaDuration : comp.duration;
  const lastFrame = Math.max(1, round(duration * frameRate));

  const latProp = findSlider(pivot, "Latitude");
  const lngProp = findSlider(pivot, "Longitude");
  const zoomProp = findSlider(pivot, "Zoom");
  const bearingProp = findSlider(pivot, "Bearing");
  const pitchProp = findSlider(pivot, "Pitch");

  const samples: ViewSample[] = [];
  let minZoom = 0;
  let maxZoom = 0;

  const collect = (frame: number): void => {
    const time = startTime + frame / frameRate;
    const zoom = zoomProp.valueAtTime(time, false);
    if (samples.length === 0) {
      minZoom = zoom;
      maxZoom = zoom;
    } else {
      if (zoom < minZoom) minZoom = zoom;
      if (zoom > maxZoom) maxZoom = zoom;
    }
    samples.push({
      time,
      lat: latProp.valueAtTime(time, false),
      lng: lngProp.valueAtTime(time, false),
      zoom,
      bearing: bearingProp.valueAtTime(time, false),
      pitch: pitchProp.valueAtTime(time, false),
    });
  };

  for (let frame = 0; frame <= lastFrame; frame += step) {
    collect(frame);
  }
  if (samples.length > 0 && samples[samples.length - 1].time < startTime + lastFrame / frameRate - 1e-6) {
    collect(lastFrame);
  }

  return {
    compId: comp.id,
    samples,
    startTime,
    endTime: startTime + lastFrame / frameRate,
    frameRate,
    minZoom,
    maxZoom,
  };
};


/* -------------------------------------------------------------------------- */
/* Editor integration                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Reads the active composition's MapPivot sliders at the current playhead, so
 * the panel can sync its MapLibre preview to what After Effects is showing.
 * Returns null when the active item is not a mapcomp (no MapPivot null).
 */
export const getActiveMapcompView = (): ActiveMapcomp | null => {
  const item = app.project.activeItem;
  if (!item || item.typeName !== "Composition") return null;

  const comp = item as CompItem;
  const pivot = comp.layers.byName(MAP_PIVOT_LAYER_NAME) as AVLayer | null;
  if (!pivot) return null;

  const at = comp.time;
  return {
    compId: comp.id,
    compName: comp.name,
    view: {
      time: at,
      lat: findSlider(pivot, "Latitude").valueAtTime(at, false),
      lng: findSlider(pivot, "Longitude").valueAtTime(at, false),
      zoom: findSlider(pivot, "Zoom").valueAtTime(at, false),
      bearing: findSlider(pivot, "Bearing").valueAtTime(at, false),
      pitch: findSlider(pivot, "Pitch").valueAtTime(at, false),
    },
  };
};

/**
 * Cache folder for the current project: `<projectDir>/Mihirlayers_Cache`.
 * Returns "" when the project has never been saved, so the panel can fall back
 * to a user-level cache directory.
 */
export const getProjectCacheDir = (): string => {
  const file = app.project.file;
  if (!file) return "";
  return join(file.parent.fsName, "Mihirlayers_Cache");
};
