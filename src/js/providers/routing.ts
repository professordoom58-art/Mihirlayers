/**
 * routing.ts — Flight Arcs and Road Routes between two places.
 *
 * Two free, keyless sources:
 *  - Flight Arc: computed locally as a great-circle geodesic (SLERP on the unit
 *    sphere, 96 segments), so it always works, even offline and across oceans.
 *  - Road Route: the public OSRM demo server (driving profile), fetched through
 *    the loopback proxy so CEP's TLS stack is never involved.
 *
 * Both return a one-feature `FeatureCollection` with a `LineString`, which is
 * exactly what the host's `drawRoute()` consumes.
 */

import { proxify } from "../core/localProxy";
import { simplifyGeometry } from "../core/geo";
import { ARC_SEGMENTS, greatCircleArc, greatCircleDistanceKm } from "../core/geodesic";
import type { GeojsonLike } from "../core/types";

export type RouteMode = "arc" | "road";

export interface RouteEndpoint {
  /** Display name, used for the layer name and status messages. */
  name: string;
  lng: number;
  lat: number;
}

export interface BuiltRoute {
  geojson: GeojsonLike;
  /** Human-readable description of what was generated (for the status bar). */
  summary: string;
  /** Great-circle length in km (only meaningful for the arc). */
  distanceKm: number;
}

export interface RouteBuildOptions {
  /** Abort a slow OSRM request. */
  signal?: AbortSignal;
  /** Vertex budget for the road polyline before it reaches AE. */
  vertexBudget?: number;
}

const OSRM_BASE = "https://router.project-osrm.org/route/v1/driving";
const OSRM_TIMEOUT_MS = 15_000;

/** Road polylines are simplified to this before drawing (AE stays responsive). */
export const ROAD_VERTEX_BUDGET = 4000;

/** Wraps a coordinate list as a `FeatureCollection` with one `LineString`. */
const lineFeatureCollection = (coordinates: [number, number][], name: string): GeojsonLike => ({
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { name, kind: "route" },
      geometry: { type: "LineString", coordinates },
    },
  ],
});

/**
 * Great-circle Flight Arc between two places.
 *
 * The longitudes come back unwrapped (continuous), so a route that crosses the
 * antimeridian is drawn as one continuous curve instead of wrapping the wrong
 * way around the world in Web Mercator.
 */
export const flightArcRoute = (
  from: RouteEndpoint,
  to: RouteEndpoint,
  segments: number = ARC_SEGMENTS
): GeojsonLike => {
  const arc = greatCircleArc(from, to, segments);
  const coordinates: [number, number][] = [];
  for (let i = 0; i < arc.length; i++) {
    coordinates.push([arc[i].lng, arc[i].lat]);
  }
  return lineFeatureCollection(coordinates, from.name + " to " + to.name);
};

/* -------------------------------------------------------------------------- */
/* OSRM road route                                                            */
/* -------------------------------------------------------------------------- */

interface OsrmWaypoint {
  name?: string;
}

interface OsrmRoute {
  distance?: number;
  duration?: number;
  geometry?: { type: string; coordinates?: [number, number][] };
}

interface OsrmResponse {
  code?: string;
  message?: string;
  routes?: OsrmRoute[];
  waypoints?: OsrmWaypoint[];
}

/** Thrown when OSRM has no usable route (an ocean crossing, an island, …). */
export class NoRoadRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoRoadRouteError";
  }
}

const osrmUrl = (from: RouteEndpoint, to: RouteEndpoint): string =>
  OSRM_BASE +
  "/" +
  from.lng.toFixed(6) +
  "," +
  from.lat.toFixed(6) +
  ";" +
  to.lng.toFixed(6) +
  "," +
  to.lat.toFixed(6) +
  "?overview=full&geometries=geojson&alternatives=false&steps=false";

/** Fetches with an abort + timeout, through the loopback proxy inside CEP. */
const fetchOsrm = async (url: string, signal?: AbortSignal): Promise<OsrmResponse> => {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), OSRM_TIMEOUT_MS);

  const onAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort);
  }

  try {
    const response = await fetch(proxify(url), {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(`OSRM responded HTTP ${response.status}`);
    }
    return (await response.json()) as OsrmResponse;
  } finally {
    window.clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
};

/**
 * Road route along the driving network.
 *
 * @throws {NoRoadRouteError} when OSRM finds no driveable connection — the panel
 *         turns that into "…try Flight Arc instead".
 */
export const roadRoute = async (
  from: RouteEndpoint,
  to: RouteEndpoint,
  options: RouteBuildOptions = {}
): Promise<{ geojson: GeojsonLike; distanceKm: number }> => {
  let data: OsrmResponse;
  try {
    data = await fetchOsrm(osrmUrl(from, to), options.signal);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new NoRoadRouteError(
      `The road router is unreachable (${reason}). Switch to Flight Arc (Great Circle) and try again.`
    );
  }

  const routes = data.routes ?? [];
  if (!routes.length || data.code !== "Ok" || !routes[0].geometry) {
    const code = data.code ?? "NoRoute";
    throw new NoRoadRouteError(
      `No road route exists between "${from.name}" and "${to.name}" (OSRM: ${code}). ` +
        "This usually means the two places are separated by water — switch to Flight Arc (Great Circle)."
    );
  }

  const coordinates = routes[0].geometry.coordinates ?? [];
  if (coordinates.length < 2) {
    throw new NoRoadRouteError(
      `OSRM returned an empty route geometry for "${from.name}" → "${to.name}". Try Flight Arc (Great Circle).`
    );
  }

  const line = {
    type: "LineString" as const,
    coordinates: coordinates as unknown as number[][],
  };

  // Long cross-country drives come back with tens of thousands of points; DP
  // keeps the shape while making the After Effects shape layer usable.
  const simplified = simplifyGeometry(line, {
    vertexBudget: options.vertexBudget ?? ROAD_VERTEX_BUDGET,
  });

  return {
    geojson: lineFeatureCollection(
      (simplified as unknown as { coordinates: [number, number][] }).coordinates,
      from.name + " to " + to.name
    ),
    distanceKm: (routes[0].distance ?? 0) / 1000,
  };
};

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Builds a route in the requested mode.
 *
 * The summary carries the measured length so the status bar can show something
 * concrete ("great-circle 5,842 km · 97 vertices").
 */
export const buildRoute = async (
  mode: RouteMode,
  from: RouteEndpoint,
  to: RouteEndpoint,
  options: RouteBuildOptions = {}
): Promise<BuiltRoute> => {
  if (!isFinite(from.lng) || !isFinite(from.lat) || !isFinite(to.lng) || !isFinite(to.lat)) {
    throw new Error("Route endpoints are not valid coordinates");
  }

  if (mode === "road") {
    const road = await roadRoute(from, to, options);
    const count = vertexCountOf(road.geojson);
    return {
      geojson: road.geojson,
      summary:
        `road route ${from.name} → ${to.name} · ` +
        Math.round(road.distanceKm).toLocaleString() +
        ` km · ${count} vertices`,
      distanceKm: road.distanceKm,
    };
  }

  const geojson = flightArcRoute(from, to);
  const distanceKm = greatCircleDistanceKm(from, to);
  return {
    geojson,
    summary:
      `great-circle arc ${from.name} → ${to.name} · ` +
      Math.round(distanceKm).toLocaleString() +
      ` km · ${vertexCountOf(geojson)} vertices`,
    distanceKm,
  };
};

/** Positions in the first LineString of a route collection. */
const vertexCountOf = (geojson: GeojsonLike): number => {
  const feature = (geojson.features ?? [])[0];
  const geometry = (feature?.geometry ?? {}) as { coordinates?: unknown[] };
  return geometry.coordinates ? geometry.coordinates.length : 0;
};
