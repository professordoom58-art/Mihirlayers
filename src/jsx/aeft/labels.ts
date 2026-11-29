/**
 * labels.ts — geographic callout labels that stay glued to a coordinate.
 *
 * Every template builds on the same foundation: an unparented **2D** layer whose
 * Position expression converts the layer's `Latitude` / `Longitude` sliders into
 * world pixels and runs them through the MapPivot's own transform
 * (`toComp`). Because the layer is unparented and its expression already yields
 * *comp* space, the pivot transform can never be applied twice.
 *
 * Four native templates (see `LabelTemplate`):
 *
 *   minimal  text + pin dot (the original behaviour)
 *   pill     rounded auto-sizing plate behind the text
 *   leader   pin dot + 45° leader line with a Trim Paths reveal + text above it
 *   badge    editorial: accent left bar + dark translucent plate, tracked caps
 *
 * The plate/bar geometry and the pill size are driven by `sourceRectAtTime(time,
 * false)` expressions, so retyping the text in After Effects resizes everything
 * without re-running the panel.
 *
 * Layer space note: for a 3D layer the layer-space origin is the layer's anchor
 * point, and the pivot's anchor point is driven to the world pixel under the
 * centre of the frame. A world point therefore enters `toComp` as
 * `world - pivot.anchorPoint`.
 */

import type { LabelOptions, LabelResult, LabelTemplate, RgbColor } from "../../js/core/types";

import { clampLatitude, worldSize } from "../../js/core/projection";

import {
  MAP_PIVOT_LAYER_NAME,
  addSlider,
  fail,
  findSlider,
  getCompById,
  getMapPivot,
  readSettings,
} from "./mapcomp";

import {
  exprNumber,
  labelAnchorExpression,
  sourceRectBarPositionExpression,
  sourceRectBarSizeExpression,
  sourceRectPositionExpression,
  sourceRectSizeExpression,
} from "./expressions";

const MAX_LAT = 85.05112878;

/* -------------------------------------------------------------------------- */
/* Template geometry (screen pixels, comp space)                              */
/* -------------------------------------------------------------------------- */

/** Pill: 12 px horizontal / 6 px vertical padding around the text box. */
const PILL_PAD_X = 12;
const PILL_PAD_Y = 6;
const PILL_CORNER = 8;
const PILL_FILL: RgbColor = [0x0f / 255, 0x11 / 255, 0x17 / 255];
const PILL_FILL_OPACITY = 85;
const PILL_BORDER_WIDTH = 1.5;

/** Leader: a 45° diagonal, then a horizontal elbow, with the text above. */
const LEADER_DIAGONAL = 28;
const LEADER_HORIZONTAL = 56;
const LEADER_WIDTH = 2;
const LEADER_REVEAL_SECONDS = 0.6;

/** Badge: 4 px accent bar plus plate padding. */
const BADGE_BAR_WIDTH = 4;
const BADGE_PAD_X = 12;
const BADGE_PAD_Y = 6;
const BADGE_TEXT_OFFSET_X = 14;
const BADGE_TEXT_COLOR: RgbColor = [0xf2 / 255, 0xf4 / 255, 0xf8 / 255];
const BADGE_TRACKING = 120;

/* -------------------------------------------------------------------------- */
/* Expressions                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Web Mercator projection of the layer's own Latitude/Longitude sliders, mapped
 * into comp space through the MapPivot.
 */
const snappedPositionExpression = (globalMapSize: number): string => {
  const lines: string[] = [
    "// Mihirlayers snapped position (Web Mercator -> MapPivot -> comp)",
    "var W = " + globalMapSize + ";",
    'var pivot = thisComp.layer("' + MAP_PIVOT_LAYER_NAME + '");',
    'var lat = Math.max(' + -MAX_LAT + ", Math.min(" + MAX_LAT + ', effect("Latitude")(1)));',
    'var lng = effect("Longitude")(1);',
    "var rad = lat * Math.PI / 180;",
    "var s = Math.sin(rad);",
    "var wx = ((lng + 180) / 360) * W;",
    "var wy = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * W;",
    "var a = pivot.anchorPoint;",
    "pivot.toComp([wx - a[0], wy - a[1], 0])",
  ];
  return lines.join("\n");
};

/** Same projection, then shifted in comp space (so the text clears its pin). */
const offsetPositionExpression = (
  globalMapSize: number,
  offsetX: number,
  offsetY: number
): string => {
  const lines: string[] = [
    "// Mihirlayers snapped position with a comp-space offset",
    "var W = " + globalMapSize + ";",
    'var pivot = thisComp.layer("' + MAP_PIVOT_LAYER_NAME + '");',
    'var lat = Math.max(' + -MAX_LAT + ", Math.min(" + MAX_LAT + ', effect("Latitude")(1)));',
    'var lng = effect("Longitude")(1);',
    "var rad = lat * Math.PI / 180;",
    "var s = Math.sin(rad);",
    "var wx = ((lng + 180) / 360) * W;",
    "var wy = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * W;",
    "var a = pivot.anchorPoint;",
    "var p = pivot.toComp([wx - a[0], wy - a[1], 0]);",
    // Comp space grows downwards, so a negative Y lifts the label above its pin.
    "p + [" + exprNumber(offsetX) + ", " + exprNumber(offsetY) + "]",
  ];
  return lines.join("\n");
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const uniqueLayerName = (comp: CompItem, base: string): string => {
  const existing = comp.layers.byName(base);
  if (!existing) return base;

  let index = 2;
  for (;;) {
    const candidate = base + " " + index;
    if (!comp.layers.byName(candidate)) return candidate;
    index++;
  }
};

/**
 * Styles a text layer.
 *
 * `fontSize` is passed explicitly instead of merging it into the options object:
 * an object spread makes Babel emit its spread runtime helper (which walks the
 * source keys with Array iteration), and that helper does not exist in AE's ES3
 * ExtendScript engine.
 */
const styleText = (
  layer: AVLayer,
  text: string,
  options: LabelOptions,
  fontSize: number,
  tracking: number
): void => {
  const textProps = layer.property("ADBE Text Properties") as PropertyGroup;
  const sourceText = textProps.property("ADBE Text Document") as Property;
  const document = sourceText.value as TextDocument;

  document.text = text;
  document.fontSize = fontSize;
  document.applyFill = true;
  document.fillColor = (options.color ?? [1, 1, 1]) as [number, number, number];
  document.applyStroke = false;
  document.justification = ParagraphJustification.LEFT_JUSTIFY;
  try {
    // Tracking is in thousandths of an em; ignored on very old AE builds.
    (document as unknown as { tracking: number }).tracking = tracking;
  } catch (error) {
    /* older builds do not expose tracking */
  }

  sourceText.setValue(document);
};

/** Applies the snapped-position expression plus the two coordinate sliders. */
const makeSnapped = (
  layer: AVLayer,
  lng: number,
  lat: number,
  expression: string
): void => {
  // Create every slider before touching a handle: adding an effect invalidates
  // the property objects obtained before it.
  addSlider(layer, "Latitude");
  addSlider(layer, "Longitude");

  findSlider(layer, "Latitude").setValue(clampLatitude(lat));
  findSlider(layer, "Longitude").setValue(lng);

  const position = transformPosition(layer);
  position.expression = expression;
  position.expressionEnabled = true;
};

const transformPosition = (layer: AVLayer): Property => {
  return layer.property("ADBE Transform Group").property("ADBE Position") as Property;
};

const setAnchorToOrigin = (layer: AVLayer): void => {
  const anchor = layer.property("ADBE Transform Group").property("ADBE Anchor Point") as Property;
  (anchor as unknown as TwoDOrThreeDProperty).setValue([0, 0]);
};

/**
 * Base for every callout helper: an unparented 2D shape layer anchored at the
 * origin, positioned by a comp-space expression.
 */
const addCalloutShapeLayer = (
  comp: CompItem,
  name: string,
  positionExpression: string
): { layer: AVLayer; vectors: PropertyGroup } => {
  const layer = comp.layers.addShape();
  layer.name = name;
  layer.threeDLayer = false;

  setAnchorToOrigin(layer);

  const position = transformPosition(layer);
  position.expression = positionExpression;
  position.expressionEnabled = true;

  const contents = layer.property("ADBE Root Vectors Group") as PropertyGroup;
  const group = contents.addProperty("ADBE Vector Group") as PropertyGroup;
  const vectors = group.property("ADBE Vectors Group") as PropertyGroup;
  return { layer, vectors };
};

const setFill = (
  vectors: PropertyGroup,
  color: RgbColor,
  opacity: number
): void => {
  const fill = vectors.addProperty("ADBE Vector Graphic - Fill") as PropertyGroup;
  (fill.property("ADBE Vector Fill Color") as Property).setValue(color as unknown as never);
  (fill.property("ADBE Vector Fill Opacity") as OneDProperty).setValue(opacity);
};

const setStroke = (
  vectors: PropertyGroup,
  color: RgbColor,
  width: number,
  opacity: number
): void => {
  const stroke = vectors.addProperty("ADBE Vector Graphic - Stroke") as PropertyGroup;
  (stroke.property("ADBE Vector Stroke Color") as Property).setValue(color as unknown as never);
  (stroke.property("ADBE Vector Stroke Width") as OneDProperty).setValue(width);
  (stroke.property("ADBE Vector Stroke Opacity") as OneDProperty).setValue(opacity);
};

/**
 * A rectangle whose size/position come from `sourceRectAtTime` expressions, so it
 * tracks the text box automatically.
 */
const addAutoRect = (
  vectors: PropertyGroup,
  sizeExpression: string,
  positionExpression: string,
  cornerRadius: number,
  fillColor: RgbColor,
  fillOpacity: number,
  strokeColor: RgbColor | null,
  strokeWidth: number
): void => {
  const rect = vectors.addProperty("ADBE Vector Shape - Rect") as PropertyGroup;
  const size = rect.property("ADBE Vector Rect Size") as TwoDProperty;
  size.expression = sizeExpression;
  size.expressionEnabled = true;

  const position = rect.property("ADBE Vector Rect Position") as TwoDProperty;
  position.expression = positionExpression;
  position.expressionEnabled = true;

  if (cornerRadius > 0) {
    try {
      (rect.property("ADBE Vector Rect Roundness") as OneDProperty).setValue(cornerRadius);
    } catch (error) {
      /* older builds: square corners are an acceptable fallback */
    }
  }

  setFill(vectors, fillColor, fillOpacity);
  if (strokeColor) setStroke(vectors, strokeColor, strokeWidth, 100);
};

/** Adds a Trim Paths reveal (0 -> 100%) to a vector group. */
const revealTrim = (vectors: PropertyGroup, startTime: number, duration: number): void => {
  const trim = vectors.addProperty("ADBE Vector Filter - Trim") as PropertyGroup;
  const start = trim.property("ADBE Vector Trim Start") as OneDProperty;
  const end = trim.property("ADBE Vector Trim End") as OneDProperty;

  start.setValue(0);
  end.setValueAtTime(startTime, 0);
  end.setValueAtTime(startTime + duration, 100);

  const ease = new KeyframeEase(0, 33.33);
  for (let key = 1; key <= end.numKeys; key++) {
    end.setInterpolationTypeAtKey(key, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
    end.setTemporalEaseAtKey(key, [ease], [ease]);
  }
};

/**
 * The pin dot: a 2D shape layer whose Position is already in *comp* space (the
 * expression runs `pivot.toComp(...)`). It is deliberately NOT parented to the
 * pivot: parenting would apply the pivot transform a second time and fling the
 * dot off-screen.
 */
const addPinDot = (
  comp: CompItem,
  name: string,
  expression: string,
  size: number,
  accent: RgbColor | null
): AVLayer => {
  const built = addCalloutShapeLayer(comp, name, expression);
  const vectors = built.vectors;

  const ellipse = vectors.addProperty("ADBE Vector Shape - Ellipse") as PropertyGroup;
  (ellipse.property("ADBE Vector Ellipse Size") as TwoDProperty).setValue([size, size]);
  (ellipse.property("ADBE Vector Ellipse Position") as TwoDProperty).setValue([0, 0]);

  setFill(vectors, accent ?? ([1, 1, 1] as RgbColor), 100);
  setStroke(vectors, [0, 0, 0] as RgbColor, 2, 100);

  return built.layer;
};

/* -------------------------------------------------------------------------- */
/* Templates                                                                  */
/* -------------------------------------------------------------------------- */

interface TemplateResult {
  pinLayer: string;
  calloutLayers: string[];
}

/** 45° leader line with a horizontal elbow, revealed by a Trim Paths ramp. */
const addLeaderLine = (
  comp: CompItem,
  name: string,
  expression: string,
  accent: RgbColor,
  startTime: number
): AVLayer => {
  const built = addCalloutShapeLayer(comp, name, expression);
  const vectors = built.vectors;

  const shapeGroup = vectors.addProperty("ADBE Vector Shape - Group") as PropertyGroup;
  const shapeProp = shapeGroup.property("ADBE Vector Shape") as Property;
  const shape = new Shape();
  shape.vertices = [
    [0, 0],
    [LEADER_DIAGONAL, -LEADER_DIAGONAL],
    [LEADER_DIAGONAL + LEADER_HORIZONTAL, -LEADER_DIAGONAL],
  ];
  shape.inTangents = [
    [0, 0],
    [0, 0],
    [0, 0],
  ];
  shape.outTangents = [
    [0, 0],
    [0, 0],
    [0, 0],
  ];
  shape.closed = false;
  shapeProp.setValue(shape);

  setStroke(vectors, accent, LEADER_WIDTH, 100);
  revealTrim(vectors, startTime, LEADER_REVEAL_SECONDS);

  return built.layer;
};

/**
 * Builds one of the four callout templates.
 *
 * Helper layers are created *before* the text layer so the text always renders on
 * top of its own plate/bar/leader.
 */
const buildTemplate = (
  comp: CompItem,
  template: LabelTemplate,
  labelName: string,
  label: string,
  fontSize: number,
  accent: RgbColor,
  startTime: number,
  textOffset: { x: number; y: number }
): TemplateResult => {
  // Helpers ride the text layer's own position, so they can never drift from it
  // (and they need no Latitude/Longitude sliders of their own).
  const onText = labelAnchorExpression(labelName, 0, 0);
  const atPin = labelAnchorExpression(labelName, -textOffset.x, -textOffset.y);
  const calloutLayers: string[] = [];
  let pinLayerName = "";

  if (template === "pill") {
    const pillName = uniqueLayerName(comp, "callout_" + label + "_pill");
    const built = addCalloutShapeLayer(comp, pillName, onText);
    addAutoRect(
      built.vectors,
      sourceRectSizeExpression(labelName, PILL_PAD_X * 2, PILL_PAD_Y * 2),
      sourceRectPositionExpression(labelName, 0, 0),
      PILL_CORNER,
      PILL_FILL,
      PILL_FILL_OPACITY,
      accent,
      PILL_BORDER_WIDTH
    );
    calloutLayers.push(built.layer.name);
  }

  if (template === "leader") {
    pinLayerName = uniqueLayerName(comp, "pin_" + label);
    addPinDot(comp, pinLayerName, atPin, Math.max(6, Math.round(fontSize * 0.22)), accent);

    const leaderName = uniqueLayerName(comp, "callout_" + label + "_leader");
    const leader = addLeaderLine(comp, leaderName, atPin, accent, startTime);
    calloutLayers.push(leader.name);
  }

  if (template === "badge") {
    // Plate: text box plus padding, widened on the left for the accent bar.
    const plateName = uniqueLayerName(comp, "callout_" + label + "_plate");
    const plate = addCalloutShapeLayer(comp, plateName, onText);
    addAutoRect(
      plate.vectors,
      sourceRectSizeExpression(labelName, BADGE_PAD_X * 2 + BADGE_BAR_WIDTH, BADGE_PAD_Y * 2),
      sourceRectPositionExpression(labelName, -BADGE_BAR_WIDTH / 2, 0),
      0,
      PILL_FILL,
      PILL_FILL_OPACITY,
      null,
      0
    );
    calloutLayers.push(plate.layer.name);

    // Accent bar on the plate's left edge.
    const barName = uniqueLayerName(comp, "callout_" + label + "_bar");
    const bar = addCalloutShapeLayer(comp, barName, onText);
    addAutoRect(
      bar.vectors,
      sourceRectBarSizeExpression(labelName, BADGE_BAR_WIDTH, BADGE_PAD_Y * 2),
      sourceRectBarPositionExpression(labelName, BADGE_PAD_X + BADGE_BAR_WIDTH, BADGE_BAR_WIDTH),
      0,
      accent,
      100,
      null,
      0
    );
    calloutLayers.push(bar.layer.name);
  }

  return { pinLayer: pinLayerName, calloutLayers };
};

/** Where the text sits for each template, in comp-space pixels. */
const textOffsetFor = (
  template: LabelTemplate,
  fontSize: number
): { x: number; y: number } => {
  if (template === "leader") {
    // Above the elbow of the 45° + horizontal leader.
    return { x: LEADER_DIAGONAL + 8, y: -(LEADER_DIAGONAL + Math.round(fontSize * 0.35)) };
  }
  if (template === "badge") {
    // Clear of the accent bar and the plate's left padding.
    return { x: BADGE_TEXT_OFFSET_X, y: 0 };
  }
  return { x: 0, y: 0 };
};

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Adds a text callout locked to a geographic coordinate.
 *
 * @param compId composition (mapcomp) to add the label to
 * @param text   the label text
 * @param lng    longitude in degrees
 * @param lat    latitude in degrees
 * @param options template, size, colour, pin dot and `offsetY`
 */
export const addSnappedLabel = (
  compId: number,
  text: string,
  lng: number,
  lat: number,
  options: LabelOptions = {}
): LabelResult => {
  const comp = getCompById(compId);
  const pivot = getMapPivot(comp);
  const config = readSettings(pivot);
  const opts = options || {};

  if (!text || text.length === 0) fail("label text is empty");
  if (!isFinite(lng) || !isFinite(lat)) fail("label coordinates are not finite");

  const template: LabelTemplate = opts.template ?? "minimal";
  const label = text.length > 32 ? text.substring(0, 32) : text;
  const displayText = template === "badge" ? label.toUpperCase() : label;
  const fontSize = opts.fontSize !== undefined && opts.fontSize > 0 ? opts.fontSize : 48;
  const accent: RgbColor = opts.accentColor ?? (PILL_FILL as RgbColor);
  const startTime = comp.time;

  // "minimal" keeps the original behaviour: a dot with the text pushed above it.
  const minimalOffsetY = opts.offsetY ?? (opts.pinDot ? fontSize * 0.8 : 0);
  const offset = template === "minimal" ? { x: 0, y: -minimalOffsetY } : textOffsetFor(template, fontSize);
  const expression =
    offset.x === 0 && offset.y === 0
      ? snappedPositionExpression(config.globalMapSize)
      : offsetPositionExpression(config.globalMapSize, offset.x, offset.y);

  const labelName = uniqueLayerName(comp, "label_" + label);
  let pinLayerName: string | null = null;
  const calloutLayers: string[] = [];

  app.beginUndoGroup("Mihirlayers: Add Label");
  try {
    // Helpers first, so the text ends up on top of its own plate/leader.
    const built = buildTemplate(
      comp,
      template,
      labelName,
      label,
      fontSize,
      accent,
      startTime,
      offset
    );
    if (built.pinLayer) pinLayerName = built.pinLayer;
    for (let i = 0; i < built.calloutLayers.length; i++) calloutLayers.push(built.calloutLayers[i]);

    const layer = comp.layers.addText(displayText);
    layer.name = labelName;
    layer.threeDLayer = false;
    setAnchorToOrigin(layer);
    styleText(
      layer,
      displayText,
      template === "badge"
        ? { color: BADGE_TEXT_COLOR, fontSize: fontSize }
        : opts,
      fontSize,
      template === "badge" ? BADGE_TRACKING : 0
    );

    if (opts.background && template === "minimal") {
      // A dark outline keeps the text readable over any map.
      const bg = layer.property("ADBE Text Properties").property("ADBE Text Document") as Property;
      const document = bg.value as TextDocument;
      document.applyStroke = true;
      document.applyFill = true;
      document.strokeColor = [0, 0, 0];
      document.strokeWidth = 6;
      document.strokeOverFill = false;
      bg.setValue(document);
    }

    makeSnapped(layer, lng, lat, expression);

    if (opts.pinDot && template !== "leader") {
      pinLayerName = uniqueLayerName(comp, "pin_" + label);
      addPinDot(
        comp,
        pinLayerName,
        labelAnchorExpression(labelName, -offset.x, -offset.y),
        Math.max(6, Math.round(fontSize * 0.22)),
        accent
      );
    }

    // Labels and their callout shapes always sit above the tile mosaic.
    const all: Layer[] = [layer];
    for (let i = 0; i < calloutLayers.length; i++) {
      const helper = comp.layers.byName(calloutLayers[i]);
      if (helper) all.push(helper);
    }
    if (pinLayerName) {
      const pin = comp.layers.byName(pinLayerName);
      if (pin) all.push(pin);
    }
    for (let i = 0; i < all.length; i++) {
      try {
        all[i].moveToBeginning();
      } catch (error) {
        /* already on top */
      }
    }
  } finally {
    app.endUndoGroup();
  }

  return {
    compId: comp.id,
    labelLayer: labelName,
    pinLayer: pinLayerName,
    calloutLayers,
    lng,
    lat,
  };
};

/**
 * Moves an existing snapped label (by layer name) to a new coordinate by writing
 * its Latitude/Longitude sliders — handy for re-targeting a label after a search.
 */
export const moveSnappedLabel = (
  compId: number,
  layerName: string,
  lng: number,
  lat: number,
  time?: number
): { compId: number; layerName: string; time: number } => {
  const comp = getCompById(compId);
  const layer = comp.layers.byName(layerName) as AVLayer | null;
  if (!layer) {
    throw new Error("Mihirlayers: layer '" + layerName + "' not found in '" + comp.name + "'");
  }

  try {
    findSlider(layer, "Latitude");
    findSlider(layer, "Longitude");
  } catch (error) {
    throw new Error("Mihirlayers: layer '" + layerName + "' has no Latitude/Longitude sliders");
  }

  const at = typeof time === "number" ? time : comp.time;
  app.beginUndoGroup("Mihirlayers: Move Label");
  try {
    findSlider(layer, "Latitude").setValueAtTime(at, clampLatitude(lat));
    findSlider(layer, "Longitude").setValueAtTime(at, lng);
  } finally {
    app.endUndoGroup();
  }

  return { compId: comp.id, layerName, time: at };
};

/** World pixel of a coordinate at a zoom, exposed for panel-side debugging. */
export const projectLngLatToWorld = (
  lng: number,
  lat: number,
  zoom: number
): { x: number; y: number } => {
  const size = worldSize(zoom, 512);
  const radians = (clampLatitude(lat) * Math.PI) / 180;
  const sinLat = Math.sin(radians);
  return {
    x: ((lng + 180) / 360) * size,
    y: (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * size,
  };
};
