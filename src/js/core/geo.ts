/**
 * geo.ts — small GeoJSON helpers for the panel.
 *
 * The panel needs to frame a loaded/searched geometry, report how heavy a draw is
 * before sending it to After Effects, and simplify it — a raw country border
 * (France: ~113k vertices) makes AE crawl, while a simplified one is visually
 * identical at any sane frame size.
 *
 * The Douglas–Peucker implementation here is dependency-free and also used by
 * `tools/verify-route.ts`.
 */

import type { Geometry, Position } from "geojson";
import type { GeojsonLike } from "./types";

export type Bounds2D = [number, number, number, number]; // west, south, east, north

const walkPositions = (value: unknown, visit: (position: Position) => void): void => {
  if (!Array.isArray(value)) return;
  if (typeof value[0] === "number" && typeof value[1] === "number") {
    visit(value as Position);
    return;
  }
  for (const child of value) walkPositions(child, visit);
};

const visitGeometry = (geometry: unknown, visit: (position: Position) => void): void => {
  if (!geometry || typeof geometry !== "object") return;
  const candidate = geometry as { coordinates?: unknown; geometries?: unknown[] };
  if (candidate.coordinates) walkPositions(candidate.coordinates, visit);
  if (candidate.geometries) {
    for (const child of candidate.geometries) visitGeometry(child, visit);
  }
};

/** Geographic bounds of any FeatureCollection / Feature / Geometry. */
export const geojsonBounds = (geojson: GeojsonLike | null): Bounds2D | null => {
  if (!geojson) return null;

  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;

  const visit = (position: Position): void => {
    const lng = position[0];
    const lat = position[1];
    if (!isFinite(lng) || !isFinite(lat)) return;
    if (lng < west) west = lng;
    if (lng > east) east = lng;
    if (lat < south) south = lat;
    if (lat > north) north = lat;
  };

  const value = geojson as unknown as {
    type?: string;
    features?: Array<{ geometry?: unknown }>;
    geometry?: unknown;
    coordinates?: unknown;
  };

  if (value.features) {
    for (const feature of value.features) visitGeometry(feature.geometry, visit);
  } else if (value.geometry) {
    visitGeometry(value.geometry, visit);
  } else {
    visitGeometry(value, visit);
  }

  if (!isFinite(west) || !isFinite(south) || !isFinite(east) || !isFinite(north)) return null;
  return [west, south, east, north];
};

/** Total number of coordinates in a collection (a rough complexity measure). */
export const geojsonVertexCount = (geojson: GeojsonLike | null): number => {
  let count = 0;
  const visit = (): void => {
    count++;
  };

  const value = geojson as unknown as {
    features?: Array<{ geometry?: unknown }>;
    geometry?: unknown;
    coordinates?: unknown;
    geometries?: unknown[];
  } | null;

  if (!value) return 0;
  if (value.features) {
    for (const feature of value.features) visitGeometry(feature.geometry, visit);
  } else if (value.geometry) {
    visitGeometry(value.geometry, visit);
  } else {
    visitGeometry(value, visit);
  }
  return count;
};

/** Wraps any geometry in a one-feature collection (the host's input shape). */
export const geometryToFeatureCollection = (
  geometry: Geometry,
  name: string
): GeojsonLike => ({
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name },
      geometry: geometry as unknown as { type: string; coordinates?: unknown },
    },
  ],
});

/** Parses a `.geojson`/`.json` string and rejects obvious non-GeoJSON payloads. */
export const parseGeoJson = (text: string): GeojsonLike => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error("File is not valid JSON");
  }

  const candidate = parsed as { type?: string };
  if (!candidate || typeof candidate.type !== "string") {
    throw new Error("File is not GeoJSON (missing `type`)");
  }
  if (candidate.type === "FeatureCollection") return parsed as GeojsonLike;
  if (candidate.type === "Feature") return parsed as GeojsonLike;

  const geometry = candidate.type as string;
  const drawable = ["Polygon", "MultiPolygon", "LineString", "MultiLineString"];
  if (drawable.indexOf(geometry) === -1) {
    throw new Error(`Unsupported GeoJSON geometry type "${geometry}"`);
  }
  return parsed as GeojsonLike;
};

/* -------------------------------------------------------------------------- */
/* Douglas–Peucker simplification                                             */
/* -------------------------------------------------------------------------- */

/**
 * Vertex budget applied before geometry is sent to After Effects.
 *
 * 3,500 total vertices is the sweet spot: a country outline stays crisp at 1080p
 * while the shape layer stays fast to build, scrub and render.
 */
export const DEFAULT_VERTEX_BUDGET = 3500;

export interface SimplifyOptions {
  /** Target total vertex count across the whole geometry. */
  vertexBudget?: number;
  /**
   * Polygons whose bounding box is smaller than this fraction of the geometry's
   * overall diagonal are dropped when a MultiPolygon is very fragmented.
   */
  minIslandFraction?: number;
  /** Only drop tiny islands above this polygon count. */
  maxPolygonsBeforeIslandDrop?: number;
  /** Skip simplification entirely. */
  disabled?: boolean;
}

const DEFAULT_MIN_ISLAND_FRACTION = 0.004;
const DEFAULT_MAX_POLYGONS_BEFORE_ISLAND_DROP = 60;

/** Vertex count for a coordinate array of any nesting depth. */
const countPoints = (coordinates: unknown): number => {
  if (!Array.isArray(coordinates)) return 0;
  if (typeof coordinates[0] === "number") return 1;
  let total = 0;
  for (let i = 0; i < coordinates.length; i++) total += countPoints(coordinates[i]);
  return total;
};

const isPosition = (value: unknown): value is Position =>
  Array.isArray(value) && typeof value[0] === "number" && typeof value[1] === "number";

/** Bounding box diagonal of a ring, in degrees. */
const ringSpan = (ring: Position[]): number => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i++) {
    const point = ring[i];
    if (!isPosition(point)) continue;
    if (point[0] < minX) minX = point[0];
    if (point[0] > maxX) maxX = point[0];
    if (point[1] < minY) minY = point[1];
    if (point[1] > maxY) maxY = point[1];
  }
  if (!isFinite(minX) || !isFinite(minY)) return 0;
  const dx = maxX - minX;
  const dy = maxY - minY;
  return Math.sqrt(dx * dx + dy * dy);
};

/** Largest outer-ring bbox diagonal across a set of polygons. */
const polygonsSpan = (polygons: Position[][][]): number => {
  let span = 0;
  for (let p = 0; p < polygons.length; p++) {
    const rings = polygons[p];
    if (!rings || rings.length === 0) continue;
    const outer = ringSpan(rings[0]);
    if (outer > span) span = outer;
  }
  return span;
};

const samePoint = (a: Position, b: Position): boolean => a[0] === b[0] && a[1] === b[1];

const isFinitePosition = (position: Position): boolean =>
  Array.isArray(position) && isFinite(position[0]) && isFinite(position[1]);

/** Drops NaN/invalid positions and consecutive duplicates. */
export const cleanRing = (ring: Position[]): Position[] => {
  const out: Position[] = [];
  if (!Array.isArray(ring)) return out;
  for (let i = 0; i < ring.length; i++) {
    if (!isFinitePosition(ring[i])) continue;
    if (out.length > 0 && samePoint(out[out.length - 1], ring[i])) continue;
    out.push(ring[i]);
  }
  return out;
};

/**
 * Ramer–Douglas–Peucker on one ring.
 *
 * Iterative (an explicit stack), so a 100k-vertex coastline cannot blow the JS
 * call stack. `cosLat` flattens longitudes before distances are measured,
 * otherwise a degree of longitude near the poles looks as long as one at the
 * equator and the wrong vertices get dropped.
 */
export const simplifyRing = (ring: Position[], tolerance: number, cosLat: number): Position[] => {
  const count = ring.length;
  if (tolerance <= 0 || count < 3) return ring;

  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < count; i++) {
    xs.push(ring[i][0] * cosLat);
    ys.push(ring[i][1]);
  }

  const keep: boolean[] = [];
  for (let i = 0; i < count; i++) keep.push(false);
  keep[0] = true;
  keep[count - 1] = true;

  const stack: number[] = [0, count - 1];
  while (stack.length > 0) {
    const last = stack.pop() as number;
    const first = stack.pop() as number;
    if (first >= last - 1) continue;

    const ax = xs[first];
    const ay = ys[first];
    const dx = xs[last] - ax;
    const dy = ys[last] - ay;
    const length = Math.sqrt(dx * dx + dy * dy);

    let worst = -1;
    let worstIndex = -1;

    for (let i = first + 1; i < last; i++) {
      const px = xs[i] - ax;
      const py = ys[i] - ay;
      const distance = length === 0 ? Math.sqrt(px * px + py * py) : Math.abs(py * dx - px * dy) / length;
      if (distance > worst) {
        worst = distance;
        worstIndex = i;
      }
    }

    if (worst > tolerance && worstIndex > 0) {
      keep[worstIndex] = true;
      stack.push(first, worstIndex);
      stack.push(worstIndex, last);
    }
  }

  const result: Position[] = [];
  for (let i = 0; i < count; i++) {
    if (keep[i]) result.push(ring[i]);
  }
  return result;
};

/** Simplifies every ring of every polygon with one tolerance. */
const simplifyPolygons = (
  polygons: Position[][][],
  tolerance: number,
  cosLat: number,
  closed: boolean
): Position[][][] => {
  const out: Position[][][] = [];
  for (let p = 0; p < polygons.length; p++) {
    const rings = polygons[p];
    const keptRings: Position[][] = [];
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      const simplified = simplifyRing(ring, tolerance, cosLat);
      // A closed ring needs 4 positions (A..B..C..A); if simplification ate it,
      // keep the original rather than emitting a degenerate shape.
      const usable = closed ? simplified.length >= 4 : simplified.length >= 2;
      keptRings.push(usable ? simplified : ring);
    }
    if (keptRings.length > 0) out.push(keptRings);
  }
  return out;
};

const cleanPolygon = (rings: Position[][]): Position[][] => {
  if (!Array.isArray(rings)) return [];
  const out: Position[][] = [];
  for (let r = 0; r < rings.length; r++) {
    const cleaned = cleanRing(rings[r] || []);
    if (cleaned.length >= 3) out.push(cleaned);
  }
  return out;
};

/**
 * Drops sub-pixel islands from very fragmented MultiPolygons.
 *
 * A country such as France (with its overseas territories) arrives as dozens of
 * polygons, most of them a few hundred metres across: invisible at any frame
 * size, but each one is a vector group AE has to build and render. The largest
 * polygon is always kept.
 */
const dropTinyIslands = (
  polygons: Position[][][],
  minFraction: number,
  above: number
): Position[][][] => {
  if (polygons.length <= above) return polygons;

  const overall = polygonsSpan(polygons);
  if (overall <= 0) return polygons;
  const minimum = overall * minFraction;

  let largestIndex = 0;
  let largestSpan = -1;
  for (let i = 0; i < polygons.length; i++) {
    const span = ringSpan(polygons[i][0]);
    if (span > largestSpan) {
      largestSpan = span;
      largestIndex = i;
    }
  }

  const kept: Position[][][] = [];
  for (let i = 0; i < polygons.length; i++) {
    if (i === largestIndex || ringSpan(polygons[i][0]) >= minimum) kept.push(polygons[i]);
  }
  return kept;
};

/** Mean latitude of every position in a coordinates tree (for the cosLat scale). */
const meanLatitude = (coordinates: unknown): number => {
  let sum = 0;
  let count = 0;
  const walk = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    if (isPosition(value)) {
      if (isFinite(value[1])) {
        sum += value[1];
        count++;
      }
      return;
    }
    for (let i = 0; i < value.length; i++) walk(value[i]);
  };
  walk(coordinates);
  return count > 0 ? sum / count : 0;
};

/** Bbox diagonal of a coordinates tree, in degrees. */
const coordinatesSpan = (coordinates: unknown): number => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const walk = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    if (isPosition(value)) {
      const x = value[0];
      const y = value[1];
      if (isFinite(x) && isFinite(y)) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      return;
    }
    for (let i = 0; i < value.length; i++) walk(value[i]);
  };
  walk(coordinates);
  if (!isFinite(minX) || !isFinite(minY)) return 1;
  const dx = (maxX - minX) * 0.5; // half, because longitudes are flattened
  const dy = maxY - minY;
  return Math.max(1e-7, Math.sqrt(dx * dx + dy * dy));
};

/** Applies cleaning, island dropping and DP to one coordinates tree. */
const simplifyCoordinates = (
  coordinates: unknown,
  type: string,
  tolerance: number,
  cosLat: number,
  minIslandFraction: number,
  islandDropAbove: number
): unknown => {
  if (type === "Polygon") {
    const rings = cleanPolygon(coordinates as Position[][]);
    if (rings.length === 0) return coordinates;
    const out = simplifyPolygons([rings], tolerance, cosLat, true);
    return out[0] || rings;
  }

  if (type === "MultiPolygon") {
    const raw = coordinates as Position[][][];
    const polygons: Position[][][] = [];
    for (let i = 0; i < raw.length; i++) {
      const rings = cleanPolygon(raw[i]);
      if (rings.length > 0) polygons.push(rings);
    }
    if (polygons.length === 0) return coordinates;
    return simplifyPolygons(
      dropTinyIslands(polygons, minIslandFraction, islandDropAbove),
      tolerance,
      cosLat,
      true
    );
  }

  if (type === "LineString") {
    const line = cleanRing(coordinates as Position[]);
    return line.length >= 3 ? simplifyRing(line, tolerance, cosLat) : line;
  }

  if (type === "MultiLineString") {
    const raw = coordinates as Position[][];
    const lines: Position[][] = [];
    for (let i = 0; i < raw.length; i++) {
      const line = cleanRing(raw[i]);
      const simplified = line.length >= 3 ? simplifyRing(line, tolerance, cosLat) : line;
      if (simplified.length >= 2) lines.push(simplified);
    }
    return lines;
  }

  return coordinates;
};

/**
 * Simplifies one geometry (Polygon / MultiPolygon / LineString /
 * MultiLineString). Other geometry types come back untouched.
 *
 * The tolerance is chosen **dynamically**: it starts at a tiny fraction of the
 * geometry's own extent and grows until the whole geometry fits the vertex
 * budget, so a city boundary keeps every wiggle while a 113k-vertex coastline
 * collapses to a crisp silhouette.
 */
export const simplifyGeometry = <G extends Geometry>(
  geometry: G,
  options: SimplifyOptions = {}
): G => {
  if (!geometry || options.disabled) return geometry;

  const budget = options.vertexBudget ?? DEFAULT_VERTEX_BUDGET;
  const minIslandFraction = options.minIslandFraction ?? DEFAULT_MIN_ISLAND_FRACTION;
  const islandDropAbove = options.maxPolygonsBeforeIslandDrop ?? DEFAULT_MAX_POLYGONS_BEFORE_ISLAND_DROP;

  const coordinates = (geometry as unknown as { coordinates?: unknown }).coordinates;
  if (!coordinates) return geometry;

  const type = geometry.type;
  if (
    type !== "Polygon" &&
    type !== "MultiPolygon" &&
    type !== "LineString" &&
    type !== "MultiLineString"
  ) {
    return geometry;
  }

  if (countPoints(coordinates) <= budget) {
    // Small enough already: only tidy it up (invalid points / duplicates), never
    // reshape what the user gave us. Island dropping still applies, because 80
    // specks are cheap in vertices but expensive as 80 vector groups in AE.
    const cleaned = simplifyCoordinates(
      coordinates,
      type,
      0,
      1,
      minIslandFraction,
      islandDropAbove
    );
    return { ...(geometry as object), coordinates: cleaned } as G;
  }

  const cosLat = Math.max(0.05, Math.cos((meanLatitude(coordinates) * Math.PI) / 180));
  const span = coordinatesSpan(coordinates);

  let tolerance = Math.max(1e-7, span * 0.00005);
  let simplified: unknown = coordinates;

  for (let attempt = 0; attempt < 24; attempt++) {
    simplified = simplifyCoordinates(
      coordinates,
      type,
      tolerance,
      cosLat,
      minIslandFraction,
      islandDropAbove
    );
    if (countPoints(simplified) <= budget) break;
    tolerance *= 1.8;
  }

  // DP alone can bottom out above a very tight budget (a 113k-vertex coastline
  // with genuine detail). A final uniform decimation guarantees the budget while
  // keeping the silhouette: vertices are spread evenly along every ring.
  const decimated = enforceBudget(simplified, type, budget);

  return { ...(geometry as object), coordinates: decimated } as G;
};

/**
 * Guarantees a vertex budget by thinning rings uniformly.
 *
 * Only used when Douglas–Peucker has already done its best and the geometry is
 * still above budget; taking every n-th vertex preserves the overall silhouette
 * far better than truncating the ring or dropping whole islands.
 */
const enforceBudget = (coordinates: unknown, type: string, budget: number): unknown => {
  const total = countPoints(coordinates);
  if (total <= budget || total === 0) return coordinates;

  const stride = Math.max(2, Math.ceil(total / budget));
  const thin = (ring: Position[], closed: boolean): Position[] => {
    if (ring.length <= 4) return ring;
    const out: Position[] = [ring[0]];
    for (let i = stride; i < ring.length - 1; i += stride) out.push(ring[i]);
    out.push(ring[ring.length - 1]);
    // A closed ring must keep at least a triangle plus its closing vertex.
    return closed && out.length < 4 ? ring : out;
  };

  if (type === "Polygon") {
    const rings = coordinates as Position[][];
    const out: Position[][] = [];
    for (let r = 0; r < rings.length; r++) out.push(thin(rings[r], true));
    return out;
  }

  if (type === "MultiPolygon") {
    const polygons = coordinates as Position[][][];
    const out: Position[][][] = [];
    for (let p = 0; p < polygons.length; p++) {
      const rings: Position[][] = [];
      for (let r = 0; r < polygons[p].length; r++) rings.push(thin(polygons[p][r], true));
      out.push(rings);
    }
    return out;
  }

  if (type === "LineString") {
    return thin(coordinates as Position[], false);
  }

  if (type === "MultiLineString") {
    const lines = coordinates as Position[][];
    const out: Position[][] = [];
    for (let l = 0; l < lines.length; l++) out.push(thin(lines[l], false));
    return out;
  }

  return coordinates;
};

/**
 * Simplifies every geometry in a FeatureCollection / Feature / bare geometry.
 * Returns a new object; the caller's data is never mutated.
 */
export const simplifyGeoJson = (
  geojson: GeojsonLike | null,
  options: SimplifyOptions = {}
): GeojsonLike | null => {
  if (!geojson || options.disabled) return geojson;

  const value = geojson as unknown as {
    type: string;
    features?: Array<{ geometry?: Geometry | null; properties?: unknown }>;
    geometry?: Geometry | null;
    coordinates?: unknown;
  };

  if (value.features) {
    const features: Array<{ type: "Feature"; properties: unknown; geometry: Geometry | null }> = [];
    for (let i = 0; i < value.features.length; i++) {
      const feature = value.features[i];
      features.push({
        type: "Feature",
        properties: feature.properties ?? null,
        geometry: feature.geometry ? simplifyGeometry(feature.geometry, options) : null,
      });
    }
    return { type: "FeatureCollection", features } as unknown as GeojsonLike;
  }

  if (value.geometry) {
    return {
      type: "Feature",
      properties: null,
      geometry: simplifyGeometry(value.geometry, options),
    } as unknown as GeojsonLike;
  }

  if (value.type && value.coordinates) {
    return simplifyGeometry(value as unknown as Geometry, options) as unknown as GeojsonLike;
  }

  return geojson;
};
