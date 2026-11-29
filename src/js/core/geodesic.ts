/**
 * geodesic.ts — pure great-circle maths for flight arcs.
 *
 * No imports, no side effects: the panel uses this to build a Flight Arc
 * GeoJSON LineString, and `tools/verify-route.ts` imports it directly under
 * Node to check the maths without a browser or After Effects.
 *
 * The arc is a spherical linear interpolation (SLERP) between the two cities
 * projected onto the unit sphere, which is the exact geodesic on a sphere. 96
 * segments is smooth enough that the curve reads as a smooth bezier in AE at
 * 1080p, while staying cheap to draw as a vector path.
 */

/** Default number of interpolation steps (=> `ARC_SEGMENTS + 1` vertices). */
export const ARC_SEGMENTS = 96;

/** A WGS84 coordinate in degrees. */
export type GeodesicPoint = { lng: number; lat: number };

const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
const EARTH_RADIUS_KM = 6371.0088;

const clamp = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value;

/** Wraps a longitude into `(-180, 180]`. */
export const wrapLongitude = (lng: number): number => {
  let value = lng;
  while (value > 180) value -= 360;
  while (value <= -180) value += 360;
  return value;
};

/**
 * Makes a run of longitudes continuous.
 *
 * A great circle that crosses the antimeridian (Tokyo -> Los Angeles) produces
 * longitudes that jump from +179 to -179. In Web Mercator that jump is half the
 * world wide, so a straight segment would wrap the wrong way around the globe.
 * Unwrapping lets consecutive longitudes differ by less than 180 degrees, which
 * is exactly what the projected MapPivot geometry needs.
 */
export const unwrapLongitudes = (points: GeodesicPoint[]): GeodesicPoint[] => {
  const out: GeodesicPoint[] = [];
  let previous: number | null = null;

  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    let lng = point.lng;
    if (previous !== null) {
      while (lng - previous > 180) lng -= 360;
      while (lng - previous < -180) lng += 360;
    }
    out.push({ lng, lat: point.lat });
    previous = lng;
  }

  return out;
};

/** Unit vector on the sphere for a lng/lat pair. */
const toVector = (point: GeodesicPoint): [number, number, number] => {
  const lng = point.lng * DEG;
  const lat = clamp(point.lat, -89.999999, 89.999999) * DEG;
  const cosLat = Math.cos(lat);
  return [cosLat * Math.cos(lng), cosLat * Math.sin(lng), Math.sin(lat)];
};

/** Inverse of `toVector`. */
const toPoint = (vector: [number, number, number]): GeodesicPoint => {
  const length = Math.sqrt(vector[0] * vector[0] + vector[1] * vector[1] + vector[2] * vector[2]);
  if (length < 1e-12) return { lng: 0, lat: 0 };
  const x = vector[0] / length;
  const y = vector[1] / length;
  const z = vector[2] / length;
  return {
    lng: Math.atan2(y, x) * RAD,
    lat: Math.atan2(z, Math.sqrt(x * x + y * y)) * RAD,
  };
};

/** Great-circle distance between two coordinates, in kilometres. */
export const greatCircleDistanceKm = (a: GeodesicPoint, b: GeodesicPoint): number => {
  const va = toVector(a);
  const vb = toVector(b);
  const dot = clamp(va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2], -1, 1);
  return Math.acos(dot) * EARTH_RADIUS_KM;
};

/**
 * SLERP between two coordinates on the unit sphere.
 *
 * @param from start coordinate
 * @param to   end coordinate
 * @param segments number of steps (default 96); the result holds
 *                 `segments + 1` coordinates, first == `from`, last == `to`
 * @returns coordinates with continuous (unwrapped) longitudes
 */
export const greatCircleArc = (
  from: GeodesicPoint,
  to: GeodesicPoint,
  segments: number = ARC_SEGMENTS
): GeodesicPoint[] => {
  const steps = Math.max(1, Math.round(segments));
  const a = toVector(from);
  const b = toVector(to);

  const dot = clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1);
  const omega = Math.acos(dot);
  const sinOmega = Math.sin(omega);

  const points: GeodesicPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;

    if (sinOmega < 1e-9) {
      // Coincident (or antipodal-degenerate) endpoints: a straight interpolation
      // of the two unit vectors is exactly right / the only stable answer.
      const mixed: [number, number, number] = [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
      ];
      points.push(toPoint(mixed));
      continue;
    }

    const wa = Math.sin((1 - t) * omega) / sinOmega;
    const wb = Math.sin(t * omega) / sinOmega;
    points.push(
      toPoint([a[0] * wa + b[0] * wb, a[1] * wa + b[1] * wb, a[2] * wa + b[2] * wb])
    );
  }

  const unwrapped = unwrapLongitudes(points);
  // Endpoints are authoritative (SLERP is accurate to ~1e-12, but an exact
  // start/end keeps the drawn route on the searched coordinates).
  unwrapped[0] = { lng: from.lng, lat: from.lat };
  unwrapped[unwrapped.length - 1] = {
    lng: shortestEndLongitude(unwrapped, from.lng, to.lng),
    lat: to.lat,
  };
  return unwrapped;
};

/**
 * Endpoint longitude nearest to the previous point, so the closing vertex does
 * not snap back across the antimeridian.
 */
const shortestEndLongitude = (
  points: GeodesicPoint[],
  fromLng: number,
  toLng: number
): number => {
  const previous = points.length > 1 ? points[points.length - 2].lng : fromLng;
  let value = toLng;
  while (value - previous > 180) value -= 360;
  while (value - previous < -180) value += 360;
  return value;
};
