/**
 * Golden-value checks for src/js/core/projection.ts
 *
 * Run with:  npm run verify:projection      (node >= 22.6, type stripping)
 *
 * These are the numbers the AE expressions and the tile planner both rely on,
 * so they are asserted explicitly rather than eyeballed.
 */

import {
  DEFAULT_TILE_SIZE,
  MAX_LATITUDE,
  TILE_WINDOW_MIN_SECONDS,
  TILE_WINDOW_PADDING,
  clampLatitude,
  getViewFootprint,
  getVisibleTileRange,
  getVisibleTiles,
  normalizeBearing,
  padTileWindow,
  projectCoordinate,
  tileCount,
  tileKey,
  tileLayerName,
  tileToBounds,
  tileWorldCenter,
  tilesForRange,
  unprojectCoordinate,
  worldSize,
} from "../src/js/core/projection.ts";

let failures = 0;
let checks = 0;

const near = (actual: number, expected: number, tolerance: number, label: string): void => {
  checks++;
  const ok = Math.abs(actual - expected) <= tolerance;
  if (!ok) {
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

const ok = (condition: boolean, label: string): void => {
  checks++;
  if (!condition) {
    failures++;
    console.log(`FAIL ${label}`);
  }
};

/* -- 1. projection -------------------------------------------------------- */

const W = worldSize(0, 512); // 512
const center = projectCoordinate(0, 0, W);
near(center.x, 256, 1e-9, "project(0,0).x at z0");
near(center.y, 256, 1e-9, "project(0,0).y at z0");

const mercatorEdge = projectCoordinate(0, MAX_LATITUDE, W);
near(mercatorEdge.y, 0, 1e-6, "project(0, 85.05112878).y == north edge");

const clampedOverPole = projectCoordinate(0, 90, W);
near(clampedOverPole.y, 0, 1e-6, "latitude clamp beyond the pole");

// Longitude wraps into [-180, 180), so +180 lands on the antimeridian (x = 0).
const antimeridian = projectCoordinate(180, 0, W);
near(antimeridian.x, 0, 1e-9, "project(180,0).x wraps to the antimeridian");
near(projectCoordinate(-180, 0, W).x, antimeridian.x, 1e-9, "±180 project to the same x");
near(projectCoordinate(179, 0, W).x, 510.5778, 0.01, "project(179,0).x is near the east edge");

/* -- 2. round trip -------------------------------------------------------- */

const samples = [
  [0, 0],
  [-122.4194, 37.7749],
  [151.2093, -33.8688],
  [13.405, 52.52],
  [-0.1276, 51.5072],
  [179.9999, 0.0001],
  [-179.9999, -0.0001],
  [37.6173, 55.7558],
];

for (const [lng, lat] of samples) {
  const projected = projectCoordinate(lng, lat, worldSize(14, 512));
  const back = unprojectCoordinate(projected, worldSize(14, 512));
  near(back.lng, lng, 1e-9, `round trip lng ${lng}`);
  near(back.lat, lat, 1e-9, `round trip lat ${lat}`);
}

/* -- 3. tile addressing --------------------------------------------------- */

equal(tileCount(0), 1, "tileCount(0)");
equal(tileCount(12), 4096, "tileCount(12)");
equal(worldSize(12, 512), 2097152, "worldSize(12,512)");

const worldTile = tileToBounds(0, 0, 0);
near(worldTile.west, -180, 1e-9, "tile z0 west");
near(worldTile.east, 180, 1e-9, "tile z0 east");
near(worldTile.north, MAX_LATITUDE, 1e-6, "tile z0 north");
near(worldTile.south, -MAX_LATITUDE, 1e-6, "tile z0 south");

const berlinTile = tileToBounds(12, 2200, 1343);
ok(berlinTile.west < berlinTile.east, "tile bounds are ordered");
ok(berlinTile.west > -180 && berlinTile.east < 180, "tile bounds inside the world");

equal(tileKey(12, 2200, 1343), "12_2200_1343", "tileKey");
equal(tileLayerName(12, 2200, 1343), "tile_12_2200_1343", "tileLayerName");

/* -- 4. top-down footprint is exactly the comp rectangle ------------------ */

const comp = { w: 1920, h: 1080 };
const topDown = { lng: 13.405, lat: 52.52, zoom: 12, bearing: 0, pitch: 0 };
const fpTopDown = getViewFootprint(topDown, comp.w, comp.h);
const centerPx = projectCoordinate(topDown.lng, topDown.lat, worldSize(12, 512));

near(fpTopDown.maxX - fpTopDown.minX, comp.w, 0.01, "top-down footprint width == comp width");
near(fpTopDown.maxY - fpTopDown.minY, comp.h, 0.01, "top-down footprint height == comp height");
near((fpTopDown.minX + fpTopDown.maxX) / 2, centerPx.x, 0.01, "footprint centred on lng");
near((fpTopDown.minY + fpTopDown.maxY) / 2, centerPx.y, 0.01, "footprint centred on lat");
equal(fpTopDown.horizon, false, "top-down has no horizon");

/* -- 5. bearing rotates the footprint ------------------------------------ */

const rotated = getViewFootprint({ ...topDown, bearing: 90 }, comp.w, comp.h);
near(rotated.maxX - rotated.minX, comp.h, 0.01, "bearing 90 swaps width");
near(rotated.maxY - rotated.minY, comp.w, 0.01, "bearing 90 swaps height");

/* -- 6. pitch extends the footprint toward the horizon ------------------- */

const pitched = getViewFootprint({ ...topDown, pitch: 45 }, comp.w, comp.h);
ok(pitched.maxY - pitched.minY > comp.h, "pitch 45 grows the footprint");
ok(
  centerPx.y - pitched.minY > pitched.maxY - centerPx.y,
  "pitch 45 reaches further behind the camera than ahead of it"
);
equal(pitched.horizon, false, "pitch 45 stays below the horizon");

/* -- 7. extreme pitch is bounded, not infinite --------------------------- */

const extreme = getViewFootprint({ ...topDown, pitch: 80 }, comp.w, comp.h);
equal(extreme.horizon, true, "pitch 80 crosses the horizon");
ok(isFinite(extreme.minY) && isFinite(extreme.maxY), "horizon footprint stays finite");

/* -- 8. visible tiles tile the footprint without gaps ------------------- */

const view12 = { lng: 13.405, lat: 52.52, zoom: 12, bearing: 0, pitch: 0 };
const range12 = getVisibleTileRange(view12, comp.w, comp.h);
equal(range12.z, 12, "tile zoom matches camera zoom");
equal(range12.minX, Math.floor(fpTopDown.minX / DEFAULT_TILE_SIZE) - 1, "range minX includes pad");
equal(range12.maxX, Math.ceil(fpTopDown.maxX / DEFAULT_TILE_SIZE) - 1 + 1, "range maxX includes pad");
equal(range12.count, (range12.maxX - range12.minX + 1) * (range12.maxY - range12.minY + 1), "count matches range");

const tiles12 = getVisibleTiles(view12, comp.w, comp.h);
equal(tiles12.length, range12.count, "tile count");

let coversWest = false;
let coversEast = false;
let coversNorth = false;
let coversSouth = false;
for (const tile of tiles12) {
  if (tile.worldX <= fpTopDown.minX) coversWest = true;
  if (tile.worldX + tile.tileSize >= fpTopDown.maxX) coversEast = true;
  if (tile.worldY <= fpTopDown.minY) coversNorth = true;
  if (tile.worldY + tile.tileSize >= fpTopDown.maxY) coversSouth = true;
}
ok(coversWest && coversEast && coversNorth && coversSouth, "tiles fully cover the footprint");

// No gaps: every tile must be on the same grid.
let gridAligned = true;
for (const tile of tiles12) {
  if (tile.worldX % tile.tileSize !== 0 || tile.worldY % tile.tileSize !== 0) gridAligned = false;
  if (tile.worldSize !== worldSize(12, 512)) gridAligned = false;
}
ok(gridAligned, "tiles are grid aligned in world pixels");

/* -- 9. antimeridian wrap ----------------------------------------------- */

const acrossDateLine = { lng: 179.98, lat: 0, zoom: 5, bearing: 0, pitch: 0 };
const wrapped = getVisibleTiles(acrossDateLine, comp.w, comp.h);
let sawWrapped = false;
let sawUnwrappedIndex = false;
for (const tile of wrapped) {
  if (tile.x === 0 && tile.worldX > 0) sawWrapped = true;
  ok(tile.x >= 0 && tile.x < tileCount(tile.z), "wrapped x is normalised");
  // worldTileX is the un-wrapped index the host uses for placement
  equal(tile.worldX, tile.worldTileX * tile.tileSize, "worldX = worldTileX * tileSize");
  if (tile.worldTileX !== tile.x) sawUnwrappedIndex = true;
}
ok(sawWrapped, "antimeridian produces wrapped tiles on the west edge");
ok(sawUnwrappedIndex, "antimeridian tiles keep an un-wrapped worldTileX for placement");

/* islands of the same row must be placed on both sides, not collapsed */
const unwrappedKeys: Record<string, boolean> = {};
let distinctPlacements = 0;
for (const tile of wrapped) {
  const key = tile.z + "/" + tile.worldTileX + "/" + tile.y;
  if (!unwrappedKeys[key]) {
    unwrappedKeys[key] = true;
    distinctPlacements++;
  }
}
equal(distinctPlacements, wrapped.length, "every planned tile has a unique placement key");

/* -- 10. coverage cap --------------------------------------------------- */

let threw = false;
try {
  getVisibleTiles({ lng: 0, lat: 0, zoom: 14, bearing: 0, pitch: 85 }, 8000, 8000, {
    maxTiles: 50,
  });
} catch (error) {
  threw = true;
}
ok(threw, "maxTiles guard throws instead of exhausting memory");

/* -- 11. misc clamps ---------------------------------------------------- */

near(clampLatitude(95), MAX_LATITUDE, 1e-12, "clampLatitude");
near(normalizeBearing(-10), 350, 1e-12, "normalizeBearing");
near(normalizeBearing(725), 5, 1e-12, "normalizeBearing wraps over 360");

const padded = tilesForRange({ z: 3, tileSize: 512, minX: 0, maxX: 2, minY: 0, maxY: 1, count: 6 });
equal(padded.length, 6, "tilesForRange count");

/* -- 12. renderer invariant --------------------------------------------- */
// tileRenderer positions a map over exactly one tile by centring on
// unproject(tileWorldCenter) at zoom = z (512px tiles). That only lands on the
// tile if the round trip below is exact.
for (const tile of [
  { z: 0, x: 0, y: 0 },
  { z: 12, x: 2200, y: 1343 },
  { z: 16, x: 34290, y: 20920 },
]) {
  const world = worldSize(tile.z, 512);
  const centerPx = tileWorldCenter(tile.z, tile.x, tile.y, 512);
  const centerLngLat = unprojectCoordinate(centerPx, world);
  const back = projectCoordinate(centerLngLat.lng, centerLngLat.lat, world);
  near(back.x, centerPx.x, 1e-6, `tile centre round trip x z${tile.z}`);
  near(back.y, centerPx.y, 1e-6, `tile centre round trip y z${tile.z}`);
}

/* -- 13. tile visibility windows (layer in/out points) -------------------- */
// Every tile layer is trimmed to the window in which the camera needs it, so AE
// can skip the other few hundred instead of evaluating them on every frame.
equal(TILE_WINDOW_PADDING, 0.5, "tile window padding is 0.5 s");

const windowPadded = padTileWindow(2, 4, 10);
near(windowPadded.start, 1.5, 1e-9, "window start is padded by -0.5 s");
near(windowPadded.end, 4.5, 1e-9, "window end is padded by +0.5 s");

const atStart = padTileWindow(0, 3, 10);
near(atStart.start, 0, 1e-9, "a window at t=0 clamps to 0");

const atEnd = padTileWindow(8, 10, 10);
near(atEnd.end, 10, 1e-9, "a window at the comp end clamps to the duration");
ok(atEnd.end <= 10, "out-point never exceeds the comp duration");

const single = padTileWindow(5, 5, 10);
near(single.start, 4.5, 1e-9, "a single-sample tile still gets a start");
near(single.end, 5.5, 1e-9, "a single-sample tile still gets an end");
ok(single.end > single.start, "a single-sample window is never empty");

const tiny = padTileWindow(5, 5, 10, 0);
ok(
  tiny.end - tiny.start >= TILE_WINDOW_MIN_SECONDS - 1e-9,
  "zero padding still honours the minimum window length"
);

const shortComp = padTileWindow(0.2, 0.2, 0.3);
ok(shortComp.end > shortComp.start, "a very short comp never inverts its window");
ok(shortComp.end <= 0.3 + 1e-9, "a very short comp keeps the window inside it");

const junk = padTileWindow(NaN, NaN, 10);
ok(isFinite(junk.start) && isFinite(junk.end) && junk.end > junk.start, "NaN sample times fall back safely");

// Ordering invariant for any input: 0 <= start < end <= duration.
const cases: Array<[number, number, number]> = [
  [0, 10, 10],
  [3, 3, 10],
  [9.9, 10, 10],
  [0, 0, 10],
  [4.2, 7.7, 10],
  [1, 2, 1.5],
];
for (const [first, last, duration] of cases) {
  const window = padTileWindow(first, last, duration);
  ok(window.start >= 0, `window start >= 0 (${first}..${last} of ${duration})`);
  ok(window.end > window.start, `window end > start (${first}..${last} of ${duration})`);
  ok(window.end <= Math.max(duration, window.start) + 1e-9, `window end <= duration (${first}..${last} of ${duration})`);
}

console.log(
  failures === 0
    ? `\nOK — ${checks} projection checks passed`
    : `\n${failures}/${checks} projection checks FAILED`
);
process.exit(failures === 0 ? 0 : 1);
