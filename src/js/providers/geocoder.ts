/**
 * geocoder.ts — free place search with boundary polygons. No API keys.
 *
 * Primary provider: Photon (Komoot) — fast autocomplete-style prefix search.
 * Fallback / boundary provider: Nominatim (OpenStreetMap), asked for
 * `polygon_geojson=1` so a country/state/city border can be drawn in AE.
 *
 * Nominatim's usage policy requires an identifying User-Agent and low request
 * volume, so requests go through Node's https module when running inside CEP
 * (the browser `fetch` cannot set that header).
 */

import { https } from "../lib/cep/node";
import { isLocalProxyActive, proxify } from "../core/localProxy";
import { DEFAULT_VERTEX_BUDGET, simplifyGeometry } from "../core/geo";
import type { Feature, FeatureCollection, Geometry, MultiPolygon, Polygon } from "geojson";

export interface GeoSearchResult {
  id: string;
  /** Short display name, e.g. "Berlin". */
  name: string;
  /** Full display label, e.g. "Berlin, Deutschland". */
  label: string;
  lng: number;
  lat: number;
  /** Suggested MapLibre zoom for this kind of place. */
  zoom: number;
  /** Photon/Nominatim feature class, e.g. "country", "city". */
  kind: string;
  bbox?: [number, number, number, number];
  /** Boundary geometry when the provider returned one. */
  geometry?: Geometry | null;
  /**
   * OpenStreetMap element identity, when the provider exposed it (Photon does).
   * Needed for a *direct* Nominatim lookup by id, because Photon only ever
   * returns Point geometries — searching by label could pick the wrong place.
   */
  osmType?: "N" | "W" | "R";
  osmId?: number;
}

const USER_AGENT =
  "Mihirlayers/0.1 (open-source After Effects map extension; +https://github.com/mihirlayers)";

const PHOTON_ENDPOINT = "https://photon.komoot.io/api/";
const NOMINATIM_ENDPOINT = "https://nominatim.openstreetmap.org/search";
const NOMINATIM_LOOKUP_ENDPOINT = "https://nominatim.openstreetmap.org/lookup";

/* -------------------------------------------------------------------------- */
/* HTTP                                                                       */
/* -------------------------------------------------------------------------- */

const hasCepNode = (): boolean =>
  typeof window !== "undefined" && !!window.cep && typeof https.get === "function";

const nodeGetText = (url: string, redirectsLeft = 2): Promise<string> => {
  return new Promise<string>((resolve, reject) => {
    const request = https.get(
      url,
      {
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/json",
          "Accept-Language": "en",
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;

        if (status >= 300 && status < 400 && response.headers.location && redirectsLeft > 0) {
          response.resume();
          const next = new URL(response.headers.location, url).toString();
          nodeGetText(next, redirectsLeft - 1).then(resolve, reject);
          return;
        }

        if (status !== 200) {
          response.resume();
          reject(new Error(`HTTP ${status} from ${url}`));
          return;
        }

        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => resolve(body));
      }
    );

    request.on("error", (error: Error) => reject(error));
    request.setTimeout(12_000, () => {
      request.destroy(new Error(`Request timed out: ${url}`));
    });
  });
};

const fetchJson = async <T>(url: string, signal?: AbortSignal): Promise<T> => {
  const response = await fetch(url, { signal, headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return (await response.json()) as T;
};

/**
 * JSON GET with three transports, in order of reliability inside CEP:
 *
 * 1. Node `https` (no CEF TLS involved) while a CEP host is present.
 * 2. `fetch` through the loopback proxy (still no CEF TLS: Node does the work).
 * 3. plain `fetch` (dev browser).
 */
const getJson = async <T>(url: string, signal?: AbortSignal): Promise<T> => {
  let firstError: unknown = null;

  if (hasCepNode()) {
    try {
      const text = await nodeGetText(url);
      return JSON.parse(text) as T;
    } catch (error) {
      firstError = error;
    }
  }

  if (isLocalProxyActive()) {
    try {
      return await fetchJson<T>(proxify(url), signal);
    } catch (error) {
      if (!firstError) firstError = error;
    }
  }

  try {
    return await fetchJson<T>(url, signal);
  } catch (error) {
    throw firstError || error;
  }
};

const qs = (params: Record<string, string | number>): string => {
  const parts: string[] = [];
  for (const key of Object.keys(params)) {
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`);
  }
  return parts.join("&");
};

/* -------------------------------------------------------------------------- */
/* Photon (Komoot)                                                            */
/* -------------------------------------------------------------------------- */

interface PhotonFeature {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: {
    osm_id?: number;
    osm_type?: string;
    osm_key?: string;
    osm_value?: string;
    name?: string;
    street?: string;
    city?: string;
    district?: string;
    county?: string;
    state?: string;
    country?: string;
    postcode?: string;
    type?: string;
    extent?: [number, number, number, number];
  };
}

interface PhotonResponse {
  type: "FeatureCollection";
  features: PhotonFeature[];
}

const ZOOM_BY_KIND: Record<string, number> = {
  country: 3.5,
  state: 5,
  region: 5,
  county: 7,
  district: 9.5,
  city: 9.5,
  town: 11,
  village: 12,
  locality: 11,
  street: 14,
  house: 16,
};

const zoomForKind = (kind: string): number => ZOOM_BY_KIND[kind] ?? 12;

/** Photon spells the element type as N/W/R (sometimes lowercase). */
const osmTypeOf = (value: string | undefined): "N" | "W" | "R" | undefined => {
  if (!value) return undefined;
  const upper = value.toUpperCase();
  if (upper === "N" || upper === "W" || upper === "R") return upper as "N" | "W" | "R";
  return undefined;
};

const photonLabel = (props: PhotonFeature["properties"]): { name: string; label: string } => {
  const name = props.name ?? props.street ?? props.city ?? "Unknown place";
  const parts: string[] = [];
  for (const value of [name, props.city, props.state, props.country]) {
    if (value && parts.indexOf(value) === -1) parts.push(value);
  }
  return { name, label: parts.join(", ") };
};

const searchPhoton = async (
  query: string,
  limit: number,
  signal?: AbortSignal
): Promise<GeoSearchResult[]> => {
  const url =
    PHOTON_ENDPOINT +
    "?" +
    qs({
      q: query,
      limit,
      lang: "en",
      // No `layer` filter: Photon only accepts one layer per parameter, so a
      // comma-separated list answers HTTP 400 ("Unknown layer type …") and every
      // search silently fell back to Nominatim. Leaving it out returns all
      // layers, which is what a place search wants anyway.
    });

  const data = await getJson<PhotonResponse>(url, signal);
  const results: GeoSearchResult[] = [];

  for (const feature of data.features ?? []) {
    if (!feature.geometry || feature.geometry.type !== "Point") continue;
    const props = feature.properties ?? {};
    const kind = props.osm_value ?? props.type ?? "place";
    const { name, label } = photonLabel(props);
    results.push({
      id: `photon:${props.osm_type ?? "x"}/${props.osm_id ?? results.length}`,
      name,
      label,
      lng: feature.geometry.coordinates[0],
      lat: feature.geometry.coordinates[1],
      zoom: zoomForKind(kind),
      kind,
      bbox: props.extent,
      geometry: null,
      // Kept so `fetchBoundaryGeoJson()` can ask Nominatim for this exact
      // element's polygon instead of guessing from the label.
      osmType: osmTypeOf(props.osm_type),
      osmId: typeof props.osm_id === "number" ? props.osm_id : undefined,
    });
  }

  return results;
};

/* -------------------------------------------------------------------------- */
/* Nominatim (OpenStreetMap)                                                  */
/* -------------------------------------------------------------------------- */

interface NominatimEntry {
  place_id: number;
  display_name: string;
  name?: string;
  lat: string;
  lon: string;
  type?: string;
  class?: string;
  /** OSM element ref: `node` | `way` | `relation` plus its numeric id. */
  osm_type?: string;
  osm_id?: number;
  boundingbox?: [string, string, string, string];
  geojson?: Geometry;
}

/** Nominatim spells the element type out; Photon uses the single letter. */
const osmTypeFromNominatim = (value: string | undefined): "N" | "W" | "R" | undefined => {
  if (value === "node") return "N";
  if (value === "way") return "W";
  if (value === "relation") return "R";
  return undefined;
};

const nominatimSearch = async (
  query: string,
  limit: number,
  polygon: boolean,
  signal?: AbortSignal
): Promise<NominatimEntry[]> => {
  const url =
    NOMINATIM_ENDPOINT +
    "?" +
    qs({
      q: query,
      format: "jsonv2",
      limit,
      addressdetails: 0,
      "accept-language": "en",
      polygon_geojson: polygon ? 1 : 0,
    });

  return await getJson<NominatimEntry[]>(url, signal);
};

/** Nominatim `/lookup` for one OSM element, with `polygon_geojson`. */
const nominatimLookup = async (
  osmType: "N" | "W" | "R",
  osmId: number,
  signal?: AbortSignal
): Promise<NominatimEntry[]> => {
  const url =
    NOMINATIM_LOOKUP_ENDPOINT +
    "?" +
    qs({
      // e.g. R1234 — relation 1234
      osm_ids: osmType + String(osmId),
      format: "json",
      polygon_geojson: 1,
      addressdetails: 0,
      "accept-language": "en",
    });

  return await getJson<NominatimEntry[]>(url, signal);
};

const bboxFromNominatim = (
  entry: NominatimEntry
): [number, number, number, number] | undefined => {
  const box = entry.boundingbox;
  if (!box || box.length !== 4) return undefined;
  // Nominatim order: [south, north, west, east]
  const south = Number(box[0]);
  const north = Number(box[1]);
  const west = Number(box[2]);
  const east = Number(box[3]);
  if (![south, north, west, east].every((value) => isFinite(value))) return undefined;
  return [west, south, east, north];
};

const searchNominatim = async (
  query: string,
  limit: number,
  signal?: AbortSignal
): Promise<GeoSearchResult[]> => {
  const entries = await nominatimSearch(query, limit, false, signal);
  return entries.map((entry) => ({
    id: `nominatim:${entry.place_id}`,
    name: entry.name || entry.display_name.split(",")[0].trim(),
    label: entry.display_name,
    lng: Number(entry.lon),
    lat: Number(entry.lat),
    zoom: zoomForKind(entry.type ?? "place"),
    kind: entry.type ?? entry.class ?? "place",
    bbox: bboxFromNominatim(entry),
    geometry: null,
    // Lets `fetchBoundaryGeoJson()` look the exact element up, even when the
    // result came from the fallback provider.
    osmType: osmTypeFromNominatim(entry.osm_type),
    osmId: typeof entry.osm_id === "number" ? entry.osm_id : undefined,
  }));
};

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

export interface SearchOptions {
  limit?: number;
  signal?: AbortSignal;
}

/**
 * Searches for places. Photon first (fast, tolerant); Nominatim when Photon
 * fails or returns nothing, so a search never silently returns zero results
 * because of one provider being down.
 */
export const searchPlaces = async (
  query: string,
  options: SearchOptions = {}
): Promise<GeoSearchResult[]> => {
  const text = query.trim();
  if (text.length < 2) return [];

  const limit = options.limit ?? 6;
  const seen: Record<string, boolean> = {};
  const merged: GeoSearchResult[] = [];

  const push = (results: GeoSearchResult[]): void => {
    for (const result of results) {
      const key = result.label.toLowerCase();
      if (seen[key]) continue;
      seen[key] = true;
      merged.push(result);
    }
  };

  try {
    push(await searchPhoton(text, limit, options.signal));
  } catch (error) {
    // Photon is down or blocked; Nominatim below is the fallback.
  }

  if (merged.length === 0) {
    try {
      push(await searchNominatim(text, limit, options.signal));
    } catch (error) {
      if (merged.length === 0) throw error;
    }
  }

  return merged.slice(0, limit);
};

const isBoundary = (geometry: Geometry | undefined | null): geometry is Polygon | MultiPolygon =>
  !!geometry && (geometry.type === "Polygon" || geometry.type === "MultiPolygon");

/**
 * Returns a boundary polygon for a search result: the provider's own geometry if
 * it had one, otherwise a Nominatim lookup by label.
 */
export const resolveBoundary = async (
  result: GeoSearchResult,
  options: SearchOptions = {}
): Promise<Geometry | null> => {
  if (isBoundary(result.geometry)) return result.geometry;

  const entries = await nominatimSearch(result.label, 3, true, options.signal);
  let fallback: Geometry | null = null;

  for (const entry of entries) {
    if (!entry.geojson) continue;
    if (isBoundary(entry.geojson)) return entry.geojson;
    if (!fallback && entry.geojson.type === "LineString") fallback = entry.geojson;
  }

  return fallback;
};

/**
 * Boundary polygon for a search result, as a one-feature collection ready for
 * `drawGeoJsonFeatures()`.
 *
 * Photon (the primary provider) only returns Point geometries, so a successful
 * search never carries a polygon and "Draw Border" used to fail with
 * "No boundary polygon available". This resolves it on demand:
 *
 *  1. the result's own geometry, if a provider already supplied one;
 *  2. Nominatim `/lookup?osm_ids=<type><id>` for the exact OSM element
 *     (relations = admin boundaries, ways = closed areas / coastlines);
 *  3. a Nominatim search by label, as a last resort.
 *
 * The geometry is Douglas–Peucker simplified on the way out: a country border
 * arrives with ~100k vertices and AE cannot animate that comfortably, while
 * 3,500 is visually identical at any frame size.
 *
 * @returns null when nothing polygonal could be found (e.g. a single node)
 */
export const fetchBoundaryGeoJson = async (
  result: GeoSearchResult,
  options: SearchOptions = {}
): Promise<FeatureCollection | null> => {
  const boundary = async (): Promise<Geometry | null> => {
    if (isBoundary(result.geometry)) return result.geometry;

    if (result.osmType && typeof result.osmId === "number" && result.osmType !== "N") {
      try {
        const entries = await nominatimLookup(result.osmType, result.osmId, options.signal);
        for (const entry of entries) {
          if (isBoundary(entry.geojson)) return entry.geojson;
        }
      } catch (error) {
        // Lookup failed (rate limit / offline): still try the label search below.
      }
    }

    return resolveBoundary(result, options);
  };

  const geometry = await boundary();
  if (!geometry) return null;

  return geometryToFeatureCollection(
    simplifyGeometry(geometry, { vertexBudget: DEFAULT_VERTEX_BUDGET }),
    result.name
  );
};

/** Wraps a geometry in a one-feature collection, ready for `drawGeoJsonFeatures`. */
export const geometryToFeatureCollection = (
  geometry: Geometry,
  name: string
): FeatureCollection => {
  const feature: Feature = {
    type: "Feature",
    properties: { name },
    geometry,
  };
  return { type: "FeatureCollection", features: [feature] };
};
