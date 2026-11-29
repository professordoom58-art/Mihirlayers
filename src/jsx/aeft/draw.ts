/**
 * draw.ts — GeoJSON to native After Effects Shape Layers.
 *
 * Features are projected into the MapPivot's world-pixel space and written as
 * real vector paths, so borders/routes stay razor sharp at any zoom, can be
 * given a Trim Paths animation, and remain editable in AE.
 *
 * LOCAL ORIGIN
 * -----------
 * A shape layer's vertices are stored relative to the feature's own bounding
 * box centre, and the layer is positioned at that centre in pivot space. World
 * pixels at z12 run up to ~2,000,000, and AE's 32-bit transform maths loses
 * sub-pixel precision that far from the origin — a country outline written as
 * raw world pixels renders blank/garbled once the tile scale is applied. Keeping
 * the vertices small (plus a `-1` Z offset so the border never Z-fights a tile)
 * restores crisp geometry.
 *
 * STROKE WIDTH
 * ------------
 * Every Stroke Width (and dash/gap) carries an expression that divides the
 * requested screen width by MapPivot's scale, so the border keeps a constant
 * on-screen weight whether the map is zoomed out to India or in on Chandigarh.
 */

import type {
  DrawOptions,
  DrawResult,
  DrawStyleOptions,
  GeojsonLike,
  RouteOptions,
  RouteResult,
  WorldPoint,
} from "../../js/core/types";

import { clampLatitude, projectCoordinate } from "../../js/core/projection";

import {
  MAP_PIVOT_LAYER_NAME,
  TRANSFORM_GROUP,
  addSlider,
  fail,
  getCompById,
  getMapPivot,
  readSettings,
  transformProperty,
} from "./mapcomp";

import {
  exprNumber,
  routeIconPositionExpression,
  routeIconRotationExpression,
  trimRefsOf,
} from "./expressions";

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

export const DEFAULT_DRAW_STYLE: DrawStyleOptions = {
  fill: true,
  fillColor: [0.29, 0.58, 0.95],
  fillOpacity: 15,
  stroke: true,
  strokeColor: [1, 0.82, 0.25],
  strokeOpacity: 100,
  strokeWidth: 4,
  closePath: true,
  dashed: false,
};

const DEFAULT_SIMPLIFY_TOLERANCE = 0.75;

/** Dash / gap lengths, as multiples of the stroke width. */
const DASH_LENGTH_FACTOR = 3;
const DASH_GAP_FACTOR = 2;

/** Z offset that keeps a border in front of the coplanar tile PNGs. */
const BORDER_Z_OFFSET = -1;

/* -------------------------------------------------------------------------- */
/* Geometry helpers (ES3-safe)                                                */
/* -------------------------------------------------------------------------- */

const samePoint = (a: WorldPoint, b: WorldPoint): boolean => a.x === b.x && a.y === b.y;

/** Ramer–Douglas–Peucker, iterative stack version to survive huge rings. */
const simplify = (points: WorldPoint[], tolerance: number): WorldPoint[] => {
  const count = points.length;
  if (tolerance <= 0 || count < 3) return points;

  const keep: boolean[] = [];
  for (let i = 0; i < count; i++) keep.push(false);
  keep[0] = true;
  keep[count - 1] = true;

  const stack: number[] = [0, count - 1];
  while (stack.length > 0) {
    const last = stack.pop() as number;
    const first = stack.pop() as number;
    if (first >= last - 1) continue;

    const start = points[first];
    const end = points[last];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = Math.sqrt(dx * dx + dy * dy);

    let maxDistance = -1;
    let maxIndex = -1;

    for (let i = first + 1; i < last; i++) {
      const px = points[i].x - start.x;
      const py = points[i].y - start.y;
      let distance: number;
      if (length === 0) {
        distance = Math.sqrt(px * px + py * py);
      } else {
        distance = Math.abs(py * dx - px * dy) / length;
      }
      if (distance > maxDistance) {
        maxDistance = distance;
        maxIndex = i;
      }
    }

    if (maxDistance > tolerance && maxIndex > 0) {
      keep[maxIndex] = true;
      stack.push(first, maxIndex);
      stack.push(maxIndex, last);
    }
  }

  const result: WorldPoint[] = [];
  for (let i = 0; i < count; i++) {
    if (keep[i]) result.push(points[i]);
  }
  return result;
};

/**
 * True for a `[lng, lat, ...]` array.
 *
 * Deliberately avoids `typeof value === "object"`: Babel answers that with its
 * Symbol-aware typeof helper, and the ExtendScript bundle must stay helper-free.
 */
const isPosition = (value: unknown): boolean => {
  if (!value) return false;
  if (typeof value === "number" || typeof value === "string") return false;
  const candidate = value as number[];
  return candidate.length >= 2 && typeof candidate[0] === "number";
};

/** Projects a GeoJSON position into world pixels at `mapSize`. */
const toWorld = (position: number[], mapSize: number): WorldPoint => {
  const projected = projectCoordinate(position[0], clampLatitude(position[1]), mapSize);
  return { x: projected.x, y: projected.y };
};

/** Projects, de-duplicates and simplifies one ring. */
const ringToWorld = (ring: number[][], mapSize: number, tolerance: number): WorldPoint[] => {
  const points: WorldPoint[] = [];
  for (let i = 0; i < ring.length; i++) {
    if (!isPosition(ring[i])) continue;
    const point = toWorld(ring[i], mapSize);
    if (points.length > 0 && samePoint(points[points.length - 1], point)) continue;
    points.push(point);
  }
  return simplify(points, tolerance);
};

/** Projects + simplifies one polygon's rings; returns null when nothing draws. */
const polygonToWorld = (
  rings: number[][][],
  mapSize: number,
  tolerance: number
): WorldPoint[][] | null => {
  const converted: WorldPoint[][] = [];
  for (let r = 0; r < rings.length; r++) {
    const ring = ringToWorld(rings[r], mapSize, tolerance);
    if (ring.length >= 3) converted.push(ring);
  }
  return converted.length > 0 ? converted : null;
};

const appendGeometry = (
  shapes: PendingShape[],
  geometry: { type: string; coordinates?: unknown },
  name: string,
  mapSize: number,
  tolerance: number
): void => {
  const type = geometry.type;
  const coordinates = geometry.coordinates as number[][] | number[][][] | number[][][][] | undefined;
  if (!coordinates) return;

  if (type === "Polygon") {
    const polygon = polygonToWorld(coordinates as number[][][], mapSize, tolerance);
    if (polygon) shapes.push({ name: name, polygons: [polygon], closed: true });
    return;
  }

  if (type === "MultiPolygon") {
    // Every polygon stays in this one feature entry: one shape layer with one
    // vector group per polygon (island nations would otherwise create hundreds
    // of layers).
    const polygons = coordinates as number[][][][];
    const converted: WorldPoint[][][] = [];
    for (let p = 0; p < polygons.length; p++) {
      const polygon = polygonToWorld(polygons[p], mapSize, tolerance);
      if (polygon) converted.push(polygon);
    }
    if (converted.length > 0) shapes.push({ name: name, polygons: converted, closed: true });
    return;
  }

  if (type === "LineString") {
    const line = ringToWorld(coordinates as number[][], mapSize, tolerance);
    if (line.length >= 2) shapes.push({ name: name, polygons: [[line]], closed: false });
    return;
  }

  if (type === "MultiLineString") {
    const lines = coordinates as number[][][];
    const converted: WorldPoint[][][] = [];
    for (let l = 0; l < lines.length; l++) {
      const line = ringToWorld(lines[l], mapSize, tolerance);
      if (line.length >= 2) converted.push([line]);
    }
    if (converted.length > 0) shapes.push({ name: name, polygons: converted, closed: false });
  }
};

/* -------------------------------------------------------------------------- */
/* Shape layer construction                                                   */
/* -------------------------------------------------------------------------- */

interface DrawnLayer {
  layer: AVLayer;
  vertices: number;
}

/**
 * Zoom-compensated length expression (ES3-safe, works in both the JS and the
 * Legacy ExtendScript expression engines).
 *
 * MapPivot's Scale multiplies every child layer, so a 4 px border drawn at
 * world scale would become a hairline zoomed out and a slab zoomed in. Dividing
 * by the pivot's scale cancels that multiplier and keeps the on-screen weight
 * constant at any zoom level.
 */
export const scaleCompensatedExpression = (baseLength: number): string => {
  const base = exprNumber(baseLength > 0 ? baseLength : 1);
  return [
    "// Mihirlayers zoom-compensated width (constant on-screen weight)",
    'var s = thisComp.layer("' + MAP_PIVOT_LAYER_NAME + '").transform.scale[0] / 100;',
    "s > 0.00001 ? " + base + " / s : " + base,
  ].join("\n");
};

/** Sets a 1D length property to `value` and keeps it zoom-compensated. */
const setCompensatedLength = (property: OneDProperty, value: number): void => {
  property.setValue(value);
  property.expression = scaleCompensatedExpression(value);
  property.expressionEnabled = true;
};

/** Bounding-box centre of a feature, in world pixels. */
const polygonsCenter = (polygons: WorldPoint[][][]): WorldPoint => {
  let minX = 0;
  let minY = 0;
  let maxX = 0;
  let maxY = 0;
  let found = false;

  for (let p = 0; p < polygons.length; p++) {
    const rings = polygons[p];
    if (!rings) continue;
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      if (!ring) continue;
      for (let v = 0; v < ring.length; v++) {
        const point = ring[v];
        if (!found) {
          minX = point.x;
          maxX = point.x;
          minY = point.y;
          maxY = point.y;
          found = true;
        } else {
          if (point.x < minX) minX = point.x;
          if (point.x > maxX) maxX = point.x;
          if (point.y < minY) minY = point.y;
          if (point.y > maxY) maxY = point.y;
        }
      }
    }
  }

  if (!found) return { x: 0, y: 0 };
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
};

/**
 * Adds one closed/open path to a vector group and returns its vertex count.
 *
 * Vertices are written in **layer space**: world pixels minus the feature's
 * centre, so they stay small and precise (see the file header).
 */
const addPathToVectors = (
  vectors: PropertyGroup,
  ring: WorldPoint[],
  closed: boolean,
  center: WorldPoint
): number => {
  const pathGroup = vectors.addProperty("ADBE Vector Shape - Group") as PropertyGroup;
  const shapeProp = pathGroup.property("ADBE Vector Shape") as Property;
  const shape = new Shape();
  const shapeVertices: [number, number][] = [];
  const tangents: [number, number][] = [];

  for (let v = 0; v < ring.length; v++) {
    shapeVertices.push([ring[v].x - center.x, ring[v].y - center.y]);
    tangents.push([0, 0]);
  }

  shape.vertices = shapeVertices;
  shape.inTangents = tangents;
  shape.outTangents = tangents;
  shape.closed = closed;
  shapeProp.setValue(shape);
  return ring.length;
};

/** Turns the stroke into a dashed stroke (dash/gap scale with the border). */
const addDashes = (
  stroke: PropertyGroup,
  baseWidth: number,
  dashLength?: number,
  gapLength?: number
): void => {
  let dashes: PropertyGroup | null = null;
  try {
    dashes = stroke.property("ADBE Vector Stroke Dashes") as PropertyGroup | null;
  } catch (error) {
    dashes = null;
  }
  if (!dashes) return;

  const dash = dashes.addProperty("ADBE Vector Stroke Dash 1") as OneDProperty;
  setCompensatedLength(
    dash,
    dashLength !== undefined && dashLength > 0 ? dashLength : baseWidth * DASH_LENGTH_FACTOR
  );

  const gap = dashes.addProperty("ADBE Vector Stroke Gap 1") as OneDProperty;
  setCompensatedLength(
    gap,
    gapLength !== undefined && gapLength > 0 ? gapLength : baseWidth * DASH_GAP_FACTOR
  );
};

/**
 * Builds ONE shape layer for a feature.
 *
 * Every polygon of the feature (a `MultiPolygon` can hold hundreds, e.g. island
 * nations) becomes its own `ADBE Vector Group` inside that single layer, with
 * the outer ring and its holes in the same group so the even-odd fill rule
 * punches the holes correctly. One layer per feature keeps a country border to
 * a handful of layers instead of thousands.
 */
const createShapeLayer = (
  comp: CompItem,
  pivot: AVLayer,
  name: string,
  polygons: WorldPoint[][][],
  center: WorldPoint,
  style: DrawStyleOptions
): DrawnLayer => {
  const layer = comp.layers.addShape();
  layer.name = name;
  layer.threeDLayer = true;
  layer.autoOrient = AutoOrientType.NO_AUTO_ORIENT;

  // Parent FIRST. Parenting re-expresses Position in the parent's space, so
  // doing it before the transform writes below keeps [center.x, center.y] a
  // pivot-local value instead of a comp-space one AE would re-derive.
  layer.parent = pivot;

  // Layer space origin = the feature's own centre; path vertices are relative
  // to it. -1 Z keeps the border in front of the coplanar tile layers.
  layer.anchorPoint.setValue([0, 0, 0]);
  layer.position.setValue([center.x, center.y, BORDER_Z_OFFSET]);
  layer.scale.setValue([100, 100, 100]);

  // Borders must never end up under the tile mosaic, whatever order Finalize
  // adds tiles in; tiles.ts also re-sinks tiles below every `draw_*`/label layer.
  layer.moveToBeginning();

  const contents = layer.property("ADBE Root Vectors Group") as PropertyGroup;
  const closed = style.closePath !== false;
  let vertices = 0;

  for (let p = 0; p < polygons.length; p++) {
    const rings = polygons[p];
    if (!rings || rings.length === 0) continue;

    const group = contents.addProperty("ADBE Vector Group") as PropertyGroup;
    const vectors = group.property("ADBE Vectors Group") as PropertyGroup;

    let added = 0;
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      if (ring.length < 2) continue;
      vertices += addPathToVectors(vectors, ring, closed, center);
      added++;
    }

    if (added === 0) {
      // Nothing drawable in this polygon: drop the empty group again.
      group.remove();
      continue;
    }

    if (style.fill) {
      const fill = vectors.addProperty("ADBE Vector Graphic - Fill") as PropertyGroup;
      (fill.property("ADBE Vector Fill Color") as Property).setValue(style.fillColor);
      (fill.property("ADBE Vector Fill Opacity") as OneDProperty).setValue(style.fillOpacity);
      // Even-odd fill so inner rings (holes) punch through the outer ring.
      try {
        (fill.property("ADBE Vector Fill Rule") as OneDProperty).setValue(2);
      } catch (error) {
        /* older AE builds don't expose the fill rule */
      }
    }

    if (style.stroke) {
      const stroke = vectors.addProperty("ADBE Vector Graphic - Stroke") as PropertyGroup;
      (stroke.property("ADBE Vector Stroke Color") as Property).setValue(style.strokeColor);
      const baseWidth = style.strokeWidth > 0 ? style.strokeWidth : DEFAULT_DRAW_STYLE.strokeWidth;
      // Screen-space width: the expression divides by MapPivot's scale.
      setCompensatedLength(
        stroke.property("ADBE Vector Stroke Width") as OneDProperty,
        baseWidth
      );
      (stroke.property("ADBE Vector Stroke Opacity") as OneDProperty).setValue(style.strokeOpacity);
      if (style.dashed) addDashes(stroke, baseWidth, style.dashLength, style.dashGap);
    }
  }

  return { layer, vertices };
};

/**
 * "Easy Ease": zero velocity at each key, with AE's standard 33.33% influence.
 * Used for the route reveal so the line accelerates out of the origin and eases
 * into the destination instead of running at a constant speed.
 */
const applyEasyEase = (property: OneDProperty): void => {
  const ease = new KeyframeEase(0, 33.33);
  const count = property.numKeys;
  for (let key = 1; key <= count; key++) {
    property.setTemporalEaseAtKey(key, [ease], [ease]);
  }
};

/**
 * Adds a Trim Paths operator to every vector group of the layer, so a
 * multi-polygon feature animates as one path.
 * End defaults to **100%**, never 0%: a freshly drawn border is fully visible at
 * 0:00:00:00 (soloed included) and only an explicit `trimDuration` animates the
 * reveal from `trimStart` to 100%.
 */
const addTrimPaths = (
  layer: AVLayer,
  duration: number,
  startTime: number,
  options: DrawOptions
): void => {
  const contents = layer.property("ADBE Root Vectors Group") as PropertyGroup;
  const type =
    options.trimLinear === false ? KeyframeInterpolationType.BEZIER : KeyframeInterpolationType.LINEAR;
  const startPercent = options.trimStart !== undefined ? options.trimStart : 0;

  for (let i = 1; i <= contents.numProperties; i++) {
    const group = contents.property(i) as PropertyGroup | null;
    if (!group) continue;

    let vectors: PropertyGroup | null = null;
    try {
      vectors = group.property("ADBE Vectors Group") as PropertyGroup;
    } catch (error) {
      vectors = null;
    }
    if (!vectors) continue;

    const trim = vectors.addProperty("ADBE Vector Filter - Trim") as PropertyGroup;
    const start = trim.property("ADBE Vector Trim Start") as OneDProperty;
    const end = trim.property("ADBE Vector Trim End") as OneDProperty;

    start.setValue(startPercent);
    // Visible immediately: 100% by default, ready for the user to keyframe.
    end.setValue(100);

    if (duration > 0) {
      start.setValueAtTime(startTime, startPercent);
      end.setValueAtTime(startTime, startPercent);
      end.setValueAtTime(startTime + duration, 100);

      end.setInterpolationTypeAtKey(1, type, type);
      end.setInterpolationTypeAtKey(2, type, type);
      if (type === KeyframeInterpolationType.BEZIER) applyEasyEase(end);
    }
  }
};

/* -------------------------------------------------------------------------- */
/* Feature walking                                                            */
/* -------------------------------------------------------------------------- */

interface PendingShape {
  name: string;
  /**
   * One entry per polygon (each an array of rings: outer first, then holes).
   * A `Polygon` has one entry, a `MultiPolygon` one per polygon, and a
   * `(Multi)LineString` one entry per line with a single open ring. All of them
   * end up as separate vector groups inside ONE shape layer.
   */
  polygons: WorldPoint[][][];
  /** True for (multi)polygons, false for lines: controls fill vs stroke-only. */
  closed: boolean;
}

const featureName = (properties: unknown, index: number): string => {
  const props = properties as { name?: string; NAME?: string; title?: string } | null;
  const name = props && (props.name || props.NAME || props.title);
  return name && name.length > 0 ? name : "Feature " + (index + 1);
};

const collectShapes = (
  geojson: GeojsonLike,
  mapSize: number,
  tolerance: number
): PendingShape[] => {
  const shapes: PendingShape[] = [];

  if (!geojson) return shapes;

  if (geojson.type === "FeatureCollection") {
    const features = geojson.features || [];
    for (let i = 0; i < features.length; i++) {
      const feature = features[i];
      if (!feature || !feature.geometry) continue;
      const name = featureName(feature.properties, i);
      appendGeometry(shapes, feature.geometry, name, mapSize, tolerance);
    }
    return shapes;
  }

  if (geojson.type === "Feature") {
    if (geojson.geometry) {
      appendGeometry(shapes, geojson.geometry, featureName(geojson.properties, 0), mapSize, tolerance);
    }
    return shapes;
  }

  appendGeometry(shapes, geojson, "Geometry", mapSize, tolerance);
  return shapes;
};

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Draws a GeoJSON FeatureCollection (or a single feature/geometry) as native AE
 * Shape Layers parented to the MapPivot.
 */
export const drawGeoJsonFeatures = (
  compId: number,
  geojson: GeojsonLike,
  options: DrawOptions = {}
): DrawResult => {
  const comp = getCompById(compId);
  const pivot = getMapPivot(comp);
  const config = readSettings(pivot);
  const opts = options || {};

  const style: DrawStyleOptions = {
    fill: opts.fill !== undefined ? opts.fill : DEFAULT_DRAW_STYLE.fill,
    fillColor: opts.fillColor || DEFAULT_DRAW_STYLE.fillColor,
    fillOpacity: opts.fillOpacity !== undefined ? opts.fillOpacity : DEFAULT_DRAW_STYLE.fillOpacity,
    stroke: opts.stroke !== undefined ? opts.stroke : DEFAULT_DRAW_STYLE.stroke,
    strokeColor: opts.strokeColor || DEFAULT_DRAW_STYLE.strokeColor,
    strokeOpacity:
      opts.strokeOpacity !== undefined ? opts.strokeOpacity : DEFAULT_DRAW_STYLE.strokeOpacity,
    strokeWidth: opts.strokeWidth !== undefined ? opts.strokeWidth : DEFAULT_DRAW_STYLE.strokeWidth,
    closePath: opts.closePath !== undefined ? opts.closePath : DEFAULT_DRAW_STYLE.closePath,
    dashed: opts.dashed !== undefined ? opts.dashed : DEFAULT_DRAW_STYLE.dashed,
    dashLength: opts.dashLength,
    dashGap: opts.dashGap,
  };

  const tolerance =
    opts.simplifyTolerance !== undefined ? opts.simplifyTolerance : DEFAULT_SIMPLIFY_TOLERANCE;

  const shapes = collectShapes(geojson, config.globalMapSize, tolerance);
  if (shapes.length === 0) {
    fail("no drawable Polygon, MultiPolygon, LineString or MultiLineString found");
  }

  const prefix = opts.layerPrefix || "draw_";
  const startTime = opts.startTime !== undefined ? opts.startTime : comp.time;
  const trimDuration = opts.trimDuration !== undefined ? opts.trimDuration : 0;

  const layers: string[] = [];
  let vertices = 0;

  app.beginUndoGroup("Mihirlayers: Draw GeoJSON");
  try {
    for (let i = 0; i < shapes.length; i++) {
      const shape = shapes[i];
      const layerStyle: DrawStyleOptions = {
        fill: shape.closed && style.fill,
        fillColor: style.fillColor as [number, number, number],
        fillOpacity: style.fillOpacity,
        stroke: style.stroke,
        strokeColor: style.strokeColor as [number, number, number],
        strokeOpacity: style.strokeOpacity,
        strokeWidth: style.strokeWidth,
        closePath: shape.closed,
        dashed: style.dashed,
        dashLength: style.dashLength,
        dashGap: style.dashGap,
      };

      // The layer's local origin: the feature's own bounding-box centre, so the
      // stored vertices stay small (see the file header).
      const center = polygonsCenter(shape.polygons);

      const drawn = createShapeLayer(
        comp,
        pivot,
        prefix + shape.name,
        shape.polygons,
        center,
        layerStyle
      );
      vertices += drawn.vertices;

      // Always present, End at 100%: the border shows at frame 0 and the user
      // can keyframe the reveal whenever they want one.
      addTrimPaths(drawn.layer, trimDuration, startTime, opts);

      layers.push(drawn.layer.name);
    }
  } finally {
    app.endUndoGroup();
  }

  return { compId: comp.id, layers, vertices };
};

/* -------------------------------------------------------------------------- */
/* Routes (flight arcs / road routes)                                         */
/* -------------------------------------------------------------------------- */

export const DEFAULT_ROUTE_STYLE: DrawStyleOptions = {
  fill: false,
  fillColor: [0.29, 0.58, 0.95],
  fillOpacity: 0,
  stroke: true,
  strokeColor: [1, 0.82, 0.25],
  strokeOpacity: 100,
  strokeWidth: 5,
  closePath: false,
  dashed: false,
};

/**
 * The auto-orienting icon null.
 *
 * Unparented and 2D on purpose: its Position and Rotation are expressions in
 * *comp* space, so the user simply parents an airplane/car graphic to it and the
 * graphic follows the reveal. `Rotation Offset` lets them correct for artwork
 * that does not point along +X.
 */
const addRouteIconNull = (comp: CompItem, route: AVLayer, name: string): AVLayer => {
  const layer = comp.layers.addNull();
  layer.name = name;
  layer.threeDLayer = false;
  layer.autoOrient = AutoOrientType.NO_AUTO_ORIENT;
  // Anchor at the origin: the icon swings around the point on the route.
  layer.anchorPoint.setValue([0, 0]);

  // Effects (and their handles) must be created before the transform writes.
  addSlider(layer, "Rotation Offset").setValue(0);

  try {
    layer.moveBefore(route);
  } catch (error) {
    /* already on top */
  }

  const refs = trimRefsOf(route);

  const position = (layer.property(TRANSFORM_GROUP) as PropertyGroup).property(
    "ADBE Position"
  ) as Property;
  position.expression = routeIconPositionExpression(route.name, refs);
  position.expressionEnabled = true;

  const rotation = transformProperty(layer, "ADBE Rotate Z");
  rotation.expression = routeIconRotationExpression(route.name, refs);
  rotation.expressionEnabled = true;

  return layer;
};

/** Keeps a generated layer name short, single-line and non-empty. */
const trimLayerName = (value: string): string => {
  let out = "";
  const limit = Math.min(value.length, 64);
  for (let i = 0; i < limit; i++) {
    const ch = value.charAt(i);
    out += ch === "\n" || ch === "\r" || ch === "\t" ? " " : ch;
  }
  return out.length > 0 ? out : "Route";
};

/**
 * Draws an A → B route (flight arc or road route) as one open, stroke-only shape
 * layer parented to MapPivot, plus an optional auto-orienting icon null.
 *
 * Shares the whole draw pipeline with borders: centred vertices, `-1` Z offset,
 * zoom-compensated stroke and "always above the tiles" layer order.
 */
export const drawRoute = (
  compId: number,
  geojson: GeojsonLike,
  options: RouteOptions = {}
): RouteResult => {
  const comp = getCompById(compId);
  const pivot = getMapPivot(comp);
  const config = readSettings(pivot);
  const opts = options || {};

  const tolerance =
    opts.simplifyTolerance !== undefined ? opts.simplifyTolerance : DEFAULT_SIMPLIFY_TOLERANCE;
  const shapes = collectShapes(geojson, config.globalMapSize, tolerance);
  if (shapes.length === 0) {
    fail("route geometry has no LineString or MultiLineString to draw");
  }

  // One feature per route, but merge anyway so a multi-part line stays ONE
  // layer (and one trim) — the icon null follows the first group.
  const polygons: WorldPoint[][][] = [];
  for (let i = 0; i < shapes.length; i++) {
    const shape = shapes[i];
    for (let p = 0; p < shape.polygons.length; p++) polygons.push(shape.polygons[p]);
  }

  const style: DrawStyleOptions = {
    fill: false,
    fillColor: opts.fillColor || DEFAULT_ROUTE_STYLE.fillColor,
    fillOpacity: 0,
    stroke: opts.stroke !== undefined ? opts.stroke : true,
    strokeColor: opts.strokeColor || DEFAULT_ROUTE_STYLE.strokeColor,
    strokeOpacity:
      opts.strokeOpacity !== undefined ? opts.strokeOpacity : DEFAULT_ROUTE_STYLE.strokeOpacity,
    strokeWidth:
      opts.strokeWidth !== undefined && opts.strokeWidth > 0
        ? opts.strokeWidth
        : DEFAULT_ROUTE_STYLE.strokeWidth,
    closePath: false,
    dashed: opts.dashed !== undefined ? opts.dashed : DEFAULT_ROUTE_STYLE.dashed,
    dashLength: opts.dashLength,
    dashGap: opts.dashGap,
  };

  // AE layer names are best kept short and free of the characters that make the
  // generated expressions hard to read; the expressions quote whatever is left.
  const name = trimLayerName(opts.name || shapes[0].name || "Route");
  const prefix = opts.layerPrefix || "route_";
  const startTime = opts.startTime !== undefined ? opts.startTime : comp.time;
  const trimDuration = opts.trimDuration !== undefined ? opts.trimDuration : 0;

  let routeLayerName = "";
  let iconLayerName: string | null = null;
  let vertices = 0;

  app.beginUndoGroup("Mihirlayers: Draw Route");
  try {
    const drawn = createShapeLayer(
      comp,
      pivot,
      prefix + name,
      polygons,
      polygonsCenter(polygons),
      style
    );
    vertices = drawn.vertices;
    routeLayerName = drawn.layer.name;

    // Animate the reveal: End 0% -> 100% with Easy Ease (or static 100%).
    addTrimPaths(drawn.layer, trimDuration, startTime, {
      trimLinear: opts.trimLinear,
      trimStart: 0,
    });

    if (opts.addIconNull !== false) {
      const icon = addRouteIconNull(comp, drawn.layer, "route_icon_" + name);
      iconLayerName = icon.name;
    }
  } finally {
    app.endUndoGroup();
  }

  return { compId: comp.id, routeLayer: routeLayerName, iconLayer: iconLayerName, vertices };
};

/**
 * Convenience: draws a boundary and marks its centre with a snapped label slider
 * pair, so a searched place becomes a border + a movable label in one call.
 */
export const ensureGeoLayerFolder = (name: string): number => {
  const folderName = name || "Mihirlayers Geo";
  const root = app.project.rootFolder;
  for (let i = 1; i <= root.numItems; i++) {
    const item = root.item(i);
    if (item && item.typeName === "Folder" && item.name === folderName) {
      return item.id;
    }
  }
  return app.project.items.addFolder(folderName).id;
};
