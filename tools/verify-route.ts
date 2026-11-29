/**
 * Golden-value checks for the routing / simplification / cache-id features.
 *
 * Run with:  npm run verify:route        (node >= 22.6, type stripping)
 *
 * Covers the three things that are easy to get subtly wrong and impossible to
 * eyeball from the panel:
 *
 *  1. the great-circle arc really is a 96-segment geodesic between the two cities
 *     (including the antimeridian unwrap),
 *  2. Douglas–Peucker brings a 50k-vertex ring under the 3,500-vertex budget
 *     without collapsing it,
 *  3. a style cache id never leaks a `key=` credential into a file name,
 *  4. Terrarium RGB decodes to meters and normalises to the 0..255 greyscale AE
 *     expects for a Displacement Map (including ocean clamping),
 *  5. the generated callout (sourceRectAtTime) and heightmap (cross-comp) AE
 *     expressions are valid ES3 with no localized property names,
 *  6. the four editorial palettes recolour a vector style and each gets its own
 *     deterministic styleCacheId.
 */

import { ARC_SEGMENTS, greatCircleArc, greatCircleDistanceKm, unwrapLongitudes } from "../src/js/core/geodesic.ts";
import {
  DEFAULT_VERTEX_BUDGET,
  geojsonVertexCount,
  simplifyGeoJson,
  simplifyGeometry,
  simplifyRing,
} from "../src/js/core/geo.ts";
import { cacheSafeToken, shortHash, stripUrlSecrets, styleCacheIdFor } from "../src/js/core/cacheIds.ts";
import {
  clampTerrariumZoom,
  heightmapCacheId,
  metersToGray,
  parseHeightmapCacheId,
  terrariumToGray,
  terrariumToMeters,
  TERRARIUM_MAX_ZOOM,
} from "../src/js/core/terrarium.ts";
import {
  EDITORIAL_PALETTES,
  applyPaletteToLayers,
  getEditorialPalette,
  paletteVariant,
} from "../src/js/core/palettes.ts";
import {
  crossCompSliderExpression,
  sourceRectBarPositionExpression,
  sourceRectBarSizeExpression,
  sourceRectPositionExpression,
  sourceRectSizeExpression,
} from "../src/jsx/aeft/expressions.ts";
import {
  exprNumber,
  quoteForExpression,
  routeIconPositionExpression,
  routeIconRotationExpression,
  trimRefsOf,
} from "../src/jsx/aeft/expressions.ts";

let checks = 0;
let failures = 0;

const ok = (condition: boolean, label: string): void => {
  checks++;
  if (!condition) {
    failures++;
    console.log(`FAIL ${label}`);
  }
};

const near = (actual: number, expected: number, tolerance: number, label: string): void => {
  checks++;
  if (!(Math.abs(actual - expected) <= tolerance)) {
    failures++;
    console.log(`FAIL ${label}: got ${actual}, expected ${expected} (±${tolerance})`);
  }
};

const equal = (actual: unknown, expected: unknown, label: string): void => {
  checks++;
  if (actual !== expected) {
    failures++;
    console.log(`FAIL ${label}: got ${String(actual)}, expected ${String(expected)}`);
  }
};

/* -- 1. great-circle arc -------------------------------------------------- */

const delhi = { lng: 77.209, lat: 28.6139 };
const newYork = { lng: -74.006, lat: 40.7128 };

const arc = greatCircleArc(delhi, newYork);
equal(arc.length, ARC_SEGMENTS + 1, "arc vertex count is ARC_SEGMENTS + 1");
ok(arc.length >= 96, "arc has at least 96 coordinates");

let valid = true;
for (const point of arc) {
  if (!isFinite(point.lng) || !isFinite(point.lat)) valid = false;
  if (Math.abs(point.lat) > 90 || Math.abs(point.lng) > 360) valid = false;
}
ok(valid, "every arc coordinate is finite and in range");

near(arc[0].lng, delhi.lng, 1e-9, "arc starts at the origin (lng)");
near(arc[0].lat, delhi.lat, 1e-9, "arc starts at the origin (lat)");
near(arc[arc.length - 1].lat, newYork.lat, 1e-9, "arc ends at the destination (lat)");

// Delhi -> New York crosses the Atlantic: the arc must reach far north of both.
let maxLat = -90;
for (const point of arc) if (point.lat > maxLat) maxLat = point.lat;
ok(maxLat > 60, `arc bulges towards the pole (max lat ${maxLat.toFixed(1)}° > 60°)`);

// Consecutive longitudes must be continuous (unwrapped) — no 359° jumps.
let longestLngJump = 0;
for (let i = 1; i < arc.length; i++) {
  const jump = Math.abs(arc[i].lng - arc[i - 1].lng);
  if (jump > longestLngJump) longestLngJump = jump;
}
ok(longestLngJump <= 180, `longitudes stay continuous (max step ${longestLngJump.toFixed(1)}°)`);

// The great-circle distance is shorter than going through a cartesian average.
const km = greatCircleDistanceKm(delhi, newYork);
near(km, 11750, 250, "Delhi -> New York great-circle distance");

// Antimeridian: Tokyo -> Los Angeles must stay unwrapped and continuous.
const tokyo = { lng: 139.69, lat: 35.69 };
const la = { lng: -118.24, lat: 34.05 };
const pacific = greatCircleArc(tokyo, la);
let pacificJump = 0;
for (let i = 1; i < pacific.length; i++) {
  const jump = Math.abs(pacific[i].lng - pacific[i - 1].lng);
  if (jump > pacificJump) pacificJump = jump;
}
ok(pacificJump <= 180, `antimeridian arc is unwrapped (max step ${pacificJump.toFixed(1)}°)`);
ok(
  pacific.some((point) => point.lng > 180 || point.lng < -180) ||
    pacific[pacific.length - 1].lng < -118,
  "antimeridian arc keeps a continuous run of longitudes"
);

const unwrapped = unwrapLongitudes([
  { lng: 179, lat: 0 },
  { lng: -179, lat: 0 },
  { lng: -177, lat: 0 },
]);
equal(unwrapped[1].lng, 181, "unwrapLongitudes crosses 180° eastwards");
equal(unwrapped[2].lng, 183, "unwrapLongitudes keeps stepping eastwards");

// A degenerate arc (same point twice) must not divide by zero.
const degenerate = greatCircleArc(tokyo, tokyo);
equal(degenerate.length, ARC_SEGMENTS + 1, "degenerate arc still returns every vertex");
ok(
  degenerate.every((point) => isFinite(point.lng) && isFinite(point.lat)),
  "degenerate arc coordinates are finite"
);

/* -- 2. Douglas–Peucker on a synthetic 50,000-vertex polygon --------------- */

const SYNTHETIC_VERTICES = 50_000;

/** A wobbly circle: 50k vertices, so the DP budget has real work to do. */
const buildSyntheticPolygon = (count: number): [number, number][] => {
  const ring: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    // Radius wobble keeps the silhouette interesting (and DP honest).
    const radius = 2 + 0.25 * Math.sin(angle * 40) + 0.1 * Math.cos(angle * 111);
    ring.push([angle, radius]);
  }
  ring.push(ring[0]);
  return ring;
};

const synthetic: [number, number][] = buildSyntheticPolygon(SYNTHETIC_VERTICES);
const polygonGeoJson = {
  type: "Polygon",
  coordinates: [synthetic],
} as unknown as Parameters<typeof simplifyGeoJson>[0];

const beforeCount = geojsonVertexCount(polygonGeoJson);
equal(beforeCount, SYNTHETIC_VERTICES + 1, "synthetic polygon starts with 50,001 vertices");

const simplified = simplifyGeoJson(polygonGeoJson, { vertexBudget: DEFAULT_VERTEX_BUDGET });
const afterCount = geojsonVertexCount(simplified);
ok(
  afterCount <= DEFAULT_VERTEX_BUDGET,
  `simplified to ${afterCount} vertices (budget ${DEFAULT_VERTEX_BUDGET})`
);
ok(afterCount >= 40, `simplified ring is still a real shape (${afterCount} vertices)`);

const simplifiedRing = (simplified as unknown as { coordinates: [number, number][][] })
  .coordinates[0];
const originalRing = synthetic;
const spanOf = (ring: [number, number][]): [number, number, number, number] => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of ring) {
    minX = Math.min(minX, point[0]);
    maxX = Math.max(maxX, point[0]);
    minY = Math.min(minY, point[1]);
    maxY = Math.max(maxY, point[1]);
  }
  return [minX, minY, maxX, maxY];
};
const a = spanOf(originalRing);
const b = spanOf(simplifiedRing);
// DP drops vertices, so the extremes may move by a fraction of the shape's own
// size — but the silhouette must not shift by anything visible.
const edgeTolerance = (a[2] - a[0]) * 0.01;
near(b[0], a[0], edgeTolerance, "simplified ring keeps its west edge");
near(b[1], a[1], edgeTolerance, "simplified ring keeps its south edge");
near(b[2], a[2], edgeTolerance, "simplified ring keeps its east edge");
near(b[3], a[3], edgeTolerance, "simplified ring keeps its north edge");
ok(simplifiedRing[0][0] === simplifiedRing[simplifiedRing.length - 1][0], "ring stays closed");

// A LineString (a road route) is simplified too, and stays a line.
const roadLine = [];
for (let i = 0; i < 20_000; i++) {
  roadLine.push([i * 0.0001, Math.sin(i * 0.01) * 0.01]);
}
const lineGeoJson = {
  type: "LineString",
  coordinates: roadLine,
} as unknown as Parameters<typeof simplifyGeoJson>[0];
const simplifiedLine = simplifyGeoJson(lineGeoJson, { vertexBudget: 2_000 }) as unknown as {
  coordinates: unknown[];
};
ok(simplifiedLine.coordinates.length <= 2_000, "LineString respects its vertex budget");
ok(simplifiedLine.coordinates.length >= 2, "simplified LineString still has two endpoints");

// Small geometry is left alone (no needless reshaping).
const smallGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0, 0],
    ],
  ],
} as unknown as Parameters<typeof simplifyGeometry>[0];
const untouched = simplifyGeometry(smallGeometry, { vertexBudget: DEFAULT_VERTEX_BUDGET });
equal(geojsonVertexCount(untouched as never), 5, "small polygon is not thinned out");

// Tiny islands are dropped from very fragmented MultiPolygons.
const fragmented: number[][][][] = [];
for (let i = 0; i < 80; i++) {
  const scale = i === 0 ? 1 : 0.0005; // one real landmass, 79 specks
  const cx = i * 0.001;
  fragmented.push([
    [
      [cx, 0],
      [cx + scale, 0],
      [cx + scale, scale],
      [cx, scale],
      [cx, 0],
    ],
  ]);
}
const fragmentedGeoJson = {
  type: "MultiPolygon",
  coordinates: fragmented,
} as unknown as Parameters<typeof simplifyGeoJson>[0];
const reduced = simplifyGeoJson(fragmentedGeoJson, { vertexBudget: 1000 }) as unknown as {
  coordinates: unknown[];
};
equal(reduced.coordinates.length, 1, "sub-pixel islands dropped, landmass kept");

// DP on a straight line collapses to its endpoints.
const straight = [
  [0, 0],
  [1, 0],
  [2, 0],
  [3, 0],
  [4, 0],
] as [number, number][];
equal(simplifyRing(straight, 0.0001, 1).length, 2, "collinear run collapses to two vertices");

/* -- 2b. a France-sized MultiPolygon really does reach the budget --------- */

/** ~113k vertices spread over 120 polygons, the size of a real country border. */
const franceLike: number[][][][] = [];
let madeVertices = 0;
for (let p = 0; p < 120; p++) {
  const perRing = p === 0 ? 100_000 : 110;
  const ring: number[][] = [];
  const cx = -5 + (p % 12) * 0.9;
  const cy = 42 + Math.floor(p / 12) * 0.7;
  const radius = p === 0 ? 6 : 0.02;
  for (let i = 0; i < perRing; i++) {
    const angle = (i / perRing) * Math.PI * 2;
    ring.push([
      cx + Math.cos(angle) * radius * (1 + 0.1 * Math.sin(angle * 7)),
      cy + Math.sin(angle) * radius * (1 + 0.1 * Math.cos(angle * 5)),
    ]);
  }
  ring.push(ring[0]);
  madeVertices += ring.length;
  franceLike.push([ring]);
}

const franceGeoJson = {
  type: "MultiPolygon",
  coordinates: franceLike,
} as unknown as Parameters<typeof simplifyGeoJson>[0];

const franceBefore = geojsonVertexCount(franceGeoJson);
ok(franceBefore > 100_000, `France-like input has ${franceBefore} vertices`);

const franceAfter = simplifyGeoJson(franceGeoJson, { vertexBudget: DEFAULT_VERTEX_BUDGET });
const franceCount = geojsonVertexCount(franceAfter);
ok(
  franceCount <= DEFAULT_VERTEX_BUDGET,
  `France-like border simplifies to ${franceCount} vertices (budget ${DEFAULT_VERTEX_BUDGET})`
);
ok(franceCount > 100, `France-like border keeps real detail (${franceCount} vertices)`);
const francePolys = (franceAfter as unknown as { coordinates: unknown[] }).coordinates;
ok(francePolys.length >= 1, "France-like border keeps its main landmass");

/* -- 3. style cache ids --------------------------------------------------- */

const maptilerUrl = "https://api.maptiler.com/maps/dataviz-dark/style.json?key=SECRET123";
const id = styleCacheIdFor("maptiler-dataviz-dark", maptilerUrl, "");

ok(id.indexOf("SECRET123") === -1, "cache id does not contain the API key");
ok(id.indexOf("key=") === -1, "cache id does not contain a key= parameter");
ok(/^[a-z0-9_-]+$/.test(id), `cache id is file-name safe (${id})`);
ok(id.indexOf("maptiler-dataviz-dark") === 0, "cache id keeps the preset name readable");

const otherKey = styleCacheIdFor(
  "maptiler-dataviz-dark",
  "https://api.maptiler.com/maps/dataviz-dark/style.json?key=OTHER999",
  ""
);
equal(id, otherKey, "the same style with a different key shares cached tiles");

const otherStyle = styleCacheIdFor(
  "maptiler-dataviz-dark",
  "https://api.maptiler.com/maps/dataviz-light/style.json?key=SECRET123",
  ""
);
ok(otherStyle !== id, "a different style URL gets a different cache id");

const tweaked = styleCacheIdFor("liberty", "https://tiles.openfreemap.org/styles/liberty", "l1_w0_g0");
ok(tweaked.indexOf("l1_w0_g0") >= 0, "tweaks are part of the cache id");
ok(styleCacheIdFor("liberty", "https://tiles.openfreemap.org/styles/liberty", "") !== tweaked, "tweaks change the cache id");

equal(
  stripUrlSecrets("https://x.test/s.json?key=abc&style=1&apiKey=zzz"),
  "https://x.test/s.json?style=1",
  "stripUrlSecrets removes only credential params"
);
equal(cacheSafeToken("MapTiler Dataviz Dark!"), "maptiler-dataviz-dark", "preset ids become safe tokens");
ok(shortHash("abc") === shortHash("abc") && shortHash("abc") !== shortHash("abd"), "shortHash is stable and distinct");

/* -- 4. route icon expressions (the exact strings AE will evaluate) -------- */

/**
 * Minimal stand-in for AE's property graph: a Shape layer's group is
 * `[Shape Group, Fill, Stroke, Trim Paths]`, and Trim Paths holds `[Start, End]`,
 * which is exactly the layout draw.ts builds.
 */
const mockProperty = (
  matchName: string,
  children: Array<ReturnType<typeof mockProperty>> = []
) => ({
  matchName,
  numProperties: children.length,
  property(index: number | string): ReturnType<typeof mockProperty> | null {
    if (typeof index === "string") {
      if (index === "ADBE Vectors Group") return children.length > 0 ? children[0] : null;
      return null;
    }
    return children[index - 1] ?? null;
  },
});

const pathProp = mockProperty("ADBE Vector Shape");
const shapeGroup = mockProperty("ADBE Vector Shape - Group", [pathProp]);
const fill = mockProperty("ADBE Vector Graphic - Fill");
const stroke = mockProperty("ADBE Vector Graphic - Stroke");
const trim = mockProperty("ADBE Vector Filter - Trim", [
  mockProperty("ADBE Vector Trim Start"),
  mockProperty("ADBE Vector Trim End"),
  mockProperty("ADBE Vector Trim Offset"),
]);
const vectors = mockProperty("ADBE Vectors Group", [shapeGroup, fill, stroke, trim]);
const vectorGroup = mockProperty("ADBE Vector Group", [vectors]);
const contents = mockProperty("ADBE Root Vectors Group", [vectorGroup]);
const mockRouteLayer = {
  property: (matchName: string) => (matchName === "ADBE Root Vectors Group" ? contents : null),
};

const refs = trimRefsOf(mockRouteLayer as unknown as AVLayer);
equal(refs.groupIndex, 1, "trim refs: vector group index");
equal(refs.pathIndex, 1, "trim refs: shape group index");
equal(refs.trimIndex, 4, "trim refs: trim operator index");
equal(refs.trimEndIndex, 2, "trim refs: Trim End index");

const positionExpr = routeIconPositionExpression("route_Delhi to New York", refs);
const rotationExpr = routeIconRotationExpression("route_Delhi to New York", refs);

ok(
  positionExpr.indexOf('thisComp.layer("route_Delhi to New York")') >= 0,
  "position expression references the route layer by name"
);
ok(
  positionExpr.indexOf("group.content(4).content(2) / 100") >= 0,
  "position expression reads Trim End by index"
);
ok(
  positionExpr.indexOf("group.content(1).content(1).path") >= 0,
  "position expression resolves the path by index"
);
ok(positionExpr.indexOf("pointOnPath(") >= 0, "position expression uses pointOnPath");
ok(positionExpr.indexOf("route.toComp(") >= 0, "position expression converts to comp space");
ok(positionExpr.trim().endsWith("[c[0], c[1]]"), "position expression returns a 2D point");

ok(rotationExpr.indexOf("Math.atan2(") >= 0, "rotation expression uses atan2");
ok(
  rotationExpr.indexOf("route.toComp([a[0], a[1], 0])") >= 0 &&
    rotationExpr.indexOf("route.toComp([b[0], b[1], 0])") >= 0,
  "rotation expression converts BOTH finite-difference points to comp space"
);
ok(
  rotationExpr.indexOf('effect("Rotation Offset")(1)') >= 0,
  "rotation expression adds the Rotation Offset slider"
);
ok(
  rotationExpr.indexOf("var t0 = Math.max(0, t - d);") >= 0 &&
    rotationExpr.indexOf("var t1 = Math.min(1, t + d);") >= 0,
  "rotation expression samples a symmetric window around the reveal"
);
ok(
  rotationExpr.indexOf("180 / Math.PI") >= 0,
  "rotation expression converts radians to degrees"
);

// Both expressions must be ES3-safe: no template literals, arrows, let/const,
// and no optional chaining (the Legacy ExtendScript engine rejects all of them).
for (const [label, source] of [
  ["position", positionExpr],
  ["rotation", rotationExpr],
] as Array<[string, string]>) {
  ok(source.indexOf("=>") === -1, `${label} expression has no arrow functions`);
  ok(!/\blet\b|\bconst\b/.test(source), `${label} expression has no let/const`);
  ok(source.indexOf("?.") === -1, `${label} expression has no optional chaining`);
  ok(source.indexOf("`") === -1, `${label} expression has no template literals`);
}

equal(quoteForExpression('route "A"\\B'), '"route \\"A\\"\\\\B"', "expression quoting escapes quotes and backslashes");
equal(exprNumber(4), "4", "exprNumber keeps integers clean");
equal(exprNumber(1e-7), "0.0001", "exprNumber never emits an exponent");

/* -- 5. Terrarium elevation -> greyscale heightmap ------------------------ */

equal(TERRARIUM_MAX_ZOOM, 15, "Terrarium caps at z15");
equal(clampTerrariumZoom(18), 15, "clampTerrariumZoom caps deep zooms");
equal(clampTerrariumZoom(-3), 0, "clampTerrariumZoom floors at 0");

// 0 m encodes as R=128, G=0, B=0 => 128 * 256 + 0 + 0 - 32768 = 0
near(terrariumToMeters(128, 0, 0), 0, 1e-9, "Terrarium 0 m decodes to sea level");
// One meter is 1/256 of a blue step: 128*256 + 1 + 0 - 32768 = 1
near(terrariumToMeters(128, 1, 0), 1, 1e-9, "Terrarium decodes whole meters");
// Fractional meter from the blue channel.
near(terrariumToMeters(128, 0, 128), 0.5, 1e-9, "Terrarium decodes fractional meters");
// 3000 m => 3000 + 32768 = 35768 = 139*256 + 184 => R=139, G=184, B=0
const m3000 = 3000;
const packed = m3000 + 32768;
equal(terrariumToMeters(Math.floor(packed / 256), packed % 256, 0), m3000, "Terrarium packs 3000 m round-trip");
// 6000 m => 38768 = 151*256 + 112
const packed6000 = 6000 + 32768;
equal(
  terrariumToMeters(Math.floor(packed6000 / 256), packed6000 % 256, 0),
  6000,
  "Terrarium packs 6000 m round-trip"
);

// Ocean: anything below the window floor is pure black.
equal(metersToGray(-120, 0, 6000), 0, "below-minimum ocean is black");
equal(metersToGray(0, 0, 6000), 0, "sea level is black at the default floor");
equal(metersToGray(3000, 0, 6000), 128, "3000 m is mid grey");
equal(metersToGray(6000, 0, 6000), 255, "6000 m is white");
equal(metersToGray(9000, 0, 6000), 255, "peaks above the window clip to white");
equal(metersToGray(1500, 0, 3000), 128, "a narrower window keeps the same ramp shape");
equal(metersToGray(-50, 0, 6000), 0, "negative elevations clamp to black");
// Degenerate window: a hard threshold instead of a divide-by-zero.
equal(metersToGray(100, 500, 500), 0, "degenerate window stays black below the threshold");
equal(metersToGray(600, 500, 500), 255, "degenerate window turns white above it");

// Full decode path: a Terrarium pixel straight to a byte.
equal(terrariumToGray(128, 0, 0, 0, 6000), 0, "terrariumToGray: sea level pixel");
equal(terrariumToGray(Math.floor(packed / 256), packed % 256, 0, 0, 6000), 128, "terrariumToGray: 3000 m pixel");

// Cache keys never collide with visual tiles and carry the window.
equal(heightmapCacheId(0, 6000), "heightmap_0_6000", "heightmap cache id carries the window");
equal(heightmapCacheId(0, 6000), heightmapCacheId(0, 6000), "heightmap cache id is deterministic");
ok(heightmapCacheId(0, 6000) !== heightmapCacheId(500, 6000), "different windows get different cache ids");
ok(heightmapCacheId(0, 6000).indexOf("heightmap_") === 0, "heightmap cache ids are prefixed");
equal(heightmapCacheId(500, 400).indexOf("heightmap_500_"), 0, "an inverted window is normalised");
const parsed = parseHeightmapCacheId("heightmap_200_4200");
ok(parsed !== null && parsed.min === 200 && parsed.max === 4200, "cache id round-trips");

/* -- 6. callout / heightmap expressions ----------------------------------- */

const rectExpr = sourceRectSizeExpression("label_Delhi", 24, 12);
ok(rectExpr.indexOf('thisComp.layer("label_Delhi").sourceRectAtTime(time, false)') > 0, "sourceRect expression targets the text layer");
ok(rectExpr.trim().endsWith("[r.width + 24, r.height + 12]"), "pill size adds 12/6 px padding per side");
ok(rectExpr.indexOf("sourceRect") > 0 && rectExpr.indexOf("sourceRectAtTime") > 0, "pill uses sourceRectAtTime");

const posExpr = sourceRectPositionExpression("label_Delhi", -2, 0);
ok(posExpr.trim().endsWith("[r.left + r.width / 2 + -2, r.top + r.height / 2 + 0]"), "plate is centred on the text box");

const barSizeExpr = sourceRectBarSizeExpression("label_Delhi", 4, 12);
ok(barSizeExpr.trim().endsWith("[4, r.height + 12]"), "badge bar keeps a fixed 4 px width");

const barPosExpr = sourceRectBarPositionExpression("label_Delhi", 16, 4);
ok(barPosExpr.trim().endsWith("[r.left - 16 + 4 / 2, r.top + r.height / 2]"), "badge bar hugs the plate's left edge");

const sliderLink = crossCompSliderExpression("Mapcomp 12", "Latitude");
ok(sliderLink.indexOf('comp("Mapcomp 12").layer("MapPivot").effect("Latitude")(1)') > 0, "heightmap slider links to the source comp");
ok(sliderLink.indexOf('layer("MapPivot")') > 0, "heightmap link targets the MapPivot null");
ok(sliderLink.indexOf("(\"Slider\")") === -1, "heightmap link uses the locale-proof index, not the localized Slider name");

for (const [label, source] of [
  ["pill size", rectExpr],
  ["plate position", posExpr],
  ["badge bar size", barSizeExpr],
  ["badge bar position", barPosExpr],
  ["heightmap link", sliderLink],
] as Array<[string, string]>) {
  ok(source.indexOf("=>") === -1, `${label} expression has no arrow functions`);
  ok(!/\blet\b|\bconst\b/.test(source), `${label} expression has no let/const`);
  ok(source.indexOf("?.") === -1, `${label} expression has no optional chaining`);
  ok(source.indexOf("`") === -1, `${label} expression has no template literals`);
}

/* -- 7. editorial palettes ------------------------------------------------ */

equal(EDITORIAL_PALETTES.length, 4, "four editorial palettes ship");
const paletteIds = EDITORIAL_PALETTES.map((palette) => palette.id);
equal(paletteIds.join(","), "editorial-print,dark-neon,vintage-parchment,monochrome-blueprint", "palette ids are the documented ones");

const print = getEditorialPalette("editorial-print");
ok(print !== undefined, "editorial-print palette exists");
equal(print!.land, "#F4F1EA", "Editorial Print land colour");
equal(print!.water, "#C9D8E0", "Editorial Print water colour");
equal(print!.accent, "#5A626A", "Editorial Print border colour");

const neon = getEditorialPalette("dark-neon")!;
equal(neon.land, "#0B0E14", "Dark Neon land colour");
equal(neon.water, "#06080D", "Dark Neon water colour");
equal(neon.accent, "#2A3F5F", "Dark Neon accent colour");

const parchment = getEditorialPalette("vintage-parchment")!;
equal(parchment.land, "#E8DEC8", "Vintage Parchment land colour");
equal(parchment.water, "#B7C4C2", "Vintage Parchment water colour");
equal(parchment.accent, "#7A6348", "Vintage Parchment border colour");

const blueprint = getEditorialPalette("monochrome-blueprint")!;
equal(blueprint.land, "#0F233D", "Monochrome Blueprint land colour");
equal(blueprint.water, "#0A182B", "Monochrome Blueprint water colour");
equal(blueprint.accent, "#5D8BB8", "Monochrome Blueprint linework colour");

equal(getEditorialPalette("nope"), undefined, "unknown palette id resolves to undefined");

// Transform a Liberty-shaped style and check each layer family got recoloured.
const baseStyle = {
  version: 8,
  layers: [
    { id: "background", type: "background", paint: { "background-color": "#d8d8d8" } },
    { id: "water", type: "fill", paint: { "fill-color": "#a0c8f0" } },
    { id: "landcover_grass", type: "fill", paint: { "fill-color": "#c8e6c9" } },
    { id: "waterway", type: "line", paint: { "line-color": "#a0c8f0" } },
    { id: "boundary_state", type: "line", paint: { "line-color": "#888888" } },
    { id: "highway_primary", type: "line", paint: { "line-color": "#ffffff" } },
    { id: "place_label_city", type: "symbol", paint: { "text-color": "#000000" } },
  ],
};

const printed = applyPaletteToLayers(baseStyle, "editorial-print");
equal(printed.layers![0].paint!["background-color"], "#F4F1EA", "palette recolours the background");
equal(printed.layers![1].paint!["fill-color"], "#C9D8E0", "palette recolours water fills");
equal(printed.layers![2].paint!["fill-color"], "#EDE9DF", "palette recolours landcover");
equal(printed.layers![3].paint!["line-color"], "#C9D8E0", "palette recolours waterways");
equal(printed.layers![4].paint!["line-color"], "#5A626A", "palette recolours boundaries");
equal(printed.layers![5].paint!["line-color"], "#5A626A", "palette recolours roads");
equal(printed.layers![6].paint!["text-color"], "#22262B", "palette recolours labels");
equal(printed.layers![6].paint!["text-halo-color"], "#F4F1EA", "palette gives labels a halo");

// Input untouched (MapLibre keeps a live reference to what it was given).
equal(baseStyle.layers[0].paint["background-color"], "#d8d8d8", "palette transform does not mutate its input");
ok(printed !== baseStyle, "palette transform returns a new object");

const blueprintStyled = applyPaletteToLayers(baseStyle, "monochrome-blueprint");
equal(blueprintStyled.layers![0].paint!["background-color"], "#0F233D", "blueprint palette applied");
equal(applyPaletteToLayers(baseStyle, "unknown").layers![0].paint!["background-color"], "#d8d8d8", "unknown palette leaves the style alone");

// Per-palette cache ids: unique, deterministic, and free of any URL secret.
const paletteStyleId = (id: string): string =>
  styleCacheIdFor(id, "https://tiles.openfreemap.org/styles/liberty", paletteVariant("", id));
const paletteCacheIds = paletteIds.map(paletteStyleId);
equal(new Set(paletteCacheIds).size, 4, "each palette gets a unique styleCacheId");
equal(paletteStyleId("editorial-print"), paletteStyleId("editorial-print"), "palette cache ids are deterministic");
ok(paletteCacheIds.every((id) => /^[a-z0-9_-]+$/.test(id)), "palette cache ids are file-name safe");
equal(paletteVariant("l1_w0_g0", "dark-neon"), "l1_w0_g0_dark-neon", "tweaks and palette combine in the cache variant");
equal(paletteVariant("", "dark-neon"), "dark-neon", "palette alone is a valid variant");
equal(paletteVariant("l0_w0_g0", undefined), "l0_w0_g0", "no palette keeps the plain tweak variant");

/* -- summary -------------------------------------------------------------- */

if (failures === 0) {
  console.log(`OK — ${checks} routing/simplification/cache checks passed`);
} else {
  console.log(`${failures} of ${checks} checks FAILED`);
  process.exit(1);
}
