/**
 * tileRenderer.ts — renders individual map tiles into a disk cache.
 *
 * The panel never renders a full frame. Each tile the camera needs is rendered
 * once by an offscreen MapLibre map into a PNG, and After Effects then places
 * those PNGs as 3D layers (see src/jsx/aeft/tiles.ts).
 *
 * Design notes
 * ------------
 * - A small pool (max 4) of offscreen maps is reused, because creating a WebGL
 *   map costs ~100ms and leaks GPU memory if churned.
 * - `preserveDrawingBuffer` is required, otherwise `toDataURL()` returns a
 *   blank image once the frame has been presented.
 * - Readiness is an `idle` event (no tiles pending, nothing animating) never a
 *   fixed sleep, with a hard timeout so a broken style cannot hang finalize.
 * - Tiles are rendered with bearing 0 / pitch 0: rotation and tilt are applied
 *   by the MapPivot in AE, so the cache stays reusable across camera paths.
 * - The captured PNG may be larger than `tileSize` on HiDPI displays
 *   (devicePixelRatio). That is intentional and lossless: the host scales each
 *   tile layer by its *actual* image width.
 */

import { Map as MapLibreMap, getVersion, setWorkerUrl, type MapOptions, type StyleSpecification } from "maplibre-gl";
// CEP loads panels from `file://`, where `new Worker("file:///…")` throws a
// SecurityError — MapLibre 6 no longer inlines its worker, so a plain asset URL
// leaves every map blank inside After Effects. We therefore inline the whole
// self-contained worker bundle as text (`?raw`) and hand MapLibre a Blob URL:
// blob: workers are always same-origin with the document, so CEF allows them.
// The bundle has no top-level import/export, so it runs as a classic worker.
import maplibreWorkerCode from "maplibre-gl/dist/maplibre-gl-worker.mjs?raw";

import { buffer, fs, os, path } from "../lib/cep/node";
import { ensureLocalProxy, proxyTransformRequest } from "./localProxy";
import { DEFAULT_TILE_SIZE, tileWorldCenter, unprojectCoordinate, worldSize } from "./projection";
import type { TileCoord } from "./types";

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

export const DEFAULT_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
export const DEFAULT_STYLE_ID = "openfreemap_liberty";

const MAX_RENDERERS = 4;
const IDLE_TIMEOUT_MS = 15_000;

/** A style can be a URL string or an in-memory (already tweaked) style object. */
export type StyleSource = string | StyleSpecification;

const MAPLIBRE_VERSION = (() => {
  try {
    return getVersion() ?? "6";
  } catch (error) {
    return "6";
  }
})();

export const getMapLibreVersion = (): string => MAPLIBRE_VERSION;

/* -------------------------------------------------------------------------- */
/* One-time MapLibre worker configuration                                     */
/* -------------------------------------------------------------------------- */

let workerConfigured = false;
let workerObjectUrl: string | null = null;

/**
 * Points MapLibre at a Blob-URL worker built from the inlined worker bundle.
 * Must run once before the first `new MapLibreMap(...)`, otherwise every map
 * tries to spawn a `file://` worker, which CEF blocks.
 *
 * The URL is deliberately never revoked: MapLibre creates (and destroys) one
 * worker per map, and the pool plus the preview map create several over a
 * session.
 */
export const configureMapLibreWorker = (): void => {
  if (workerConfigured) return;
  workerConfigured = true;

  if (typeof document === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) {
    // No DOM (node/browser-less import of this module): MapLibre's own default
    // URL is the best available fallback.
    return;
  }

  const blob = new Blob([maplibreWorkerCode], { type: "application/javascript" });
  workerObjectUrl = URL.createObjectURL(blob);
  setWorkerUrl(workerObjectUrl);
};

/** The Blob URL handed to MapLibre (null before configuration). */
export const getMapWorkerUrl = (): string | null => workerObjectUrl;

/* -------------------------------------------------------------------------- */
/* Cache helpers                                                              */
/* -------------------------------------------------------------------------- */

/** `<cacheDir>/<styleId>_<tileSize>_<z>_<x>_<y>.png` */
export const tileCacheFileName = (styleId: string, tileSize: number, tile: TileCoord): string =>
  styleId + "_" + tileSize + "_" + tile.z + "_" + tile.x + "_" + tile.y + ".png";

export const tileCacheFilePath = (
  cacheDir: string,
  styleId: string,
  tileSize: number,
  tile: TileCoord
): string => path.join(cacheDir, tileCacheFileName(styleId, tileSize, tile));

/**
 * Fallback cache location when the AE project has never been saved:
 * `<home>/Mihirlayers/tiles`. The panel prefers `<project>/Mihirlayers_Cache`
 * (from the host's `getProjectCacheDir()`) and only falls back to this.
 *
 * Every step is guarded because `npm run dev` runs the panel in a plain browser
 * where the Node modules are stubs — this must never throw at render time.
 */
export const defaultTileCacheDir = (): string => {
  const join = (base: string): string =>
    typeof path.join === "function" ? path.join(base, "Mihirlayers", "tiles") : "Mihirlayers/tiles";

  try {
    if (typeof os.homedir === "function") return join(os.homedir());
  } catch (error) {
    /* no node: fall through */
  }

  try {
    if (typeof os.tmpdir === "function") return join(os.tmpdir());
  } catch (error) {
    /* no node: fall through */
  }

  return "Mihirlayers/tiles";
};

const ensureDir = (dir: string): void => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
};

/* -------------------------------------------------------------------------- */
/* Cancellation + readiness                                                   */
/* -------------------------------------------------------------------------- */

const abortedError = (): Error => {
  const error = new Error("Tile rendering cancelled");
  error.name = "AbortError";
  return error;
};

export const isAbortError = (error: unknown): boolean =>
  !!error && (error as { name?: string }).name === "AbortError";

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal && signal.aborted) throw abortedError();
};

/**
 * Resolves once the map has nothing left to load or paint.
 *
 * `idle` is the primary signal, but it only fires on a busy -> idle
 * *transition*: if the map already sits on the requested view it never fires
 * again. A cheap poll covers that case, and a hard timeout guarantees a broken
 * style can never hang a finalize run. Listeners, intervals, timers and the
 * abort listener are removed on every exit path.
 */
const waitForSettle = (
  map: MapLibreMap,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal
): Promise<void> => {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let stable = 0;

    const cleanup = (): void => {
      window.clearTimeout(timer);
      window.clearInterval(poll);
      map.off("idle", onIdle);
      map.off("error", onError);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };

    const onIdle = (): void => finish();

    const onAbort = (): void => finish(abortedError());

    const onError = (event: unknown): void => {
      const detail = (event as { error?: Error })?.error;
      finish(
        new Error(
          "MapLibre error while rendering " + label + ": " + (detail?.message ?? String(detail))
        )
      );
    };

    // Two consecutive clean polls: the first may land before the jumpTo-driven
    // render frame, the second proves the canvas is actually up to date.
    const poll = window.setInterval(() => {
      if (settled) return;
      if (map.loaded() && map.areTilesLoaded()) {
        stable++;
        if (stable >= 2) finish();
      } else {
        stable = 0;
      }
    }, 75);

    const timer = window.setTimeout(() => {
      finish(new Error("Timed out after " + timeoutMs + "ms while rendering " + label));
    }, timeoutMs);

    map.on("idle", onIdle);
    map.on("error", onError);
    if (signal) {
      if (signal.aborted) {
        finish(abortedError());
        return;
      }
      signal.addEventListener("abort", onAbort);
    }
  });
};

/* -------------------------------------------------------------------------- */
/* Renderer pool                                                              */
/* -------------------------------------------------------------------------- */

interface RendererSlot {
  id: number;
  container: HTMLDivElement;
  map: MapLibreMap | null;
  /** Identity of the style currently loaded (the caller's styleId). */
  styleId: string | null;
  busy: boolean;
}

interface Waiter {
  resolve: (slot: RendererSlot) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const slots: RendererSlot[] = [];
const waiters: Waiter[] = [];

const createSlot = (index: number, tileSize: number): RendererSlot => {
  const container = document.createElement("div");
  container.setAttribute("aria-hidden", "true");
  container.style.position = "fixed";
  container.style.left = "-100000px";
  container.style.top = "0px";
  container.style.width = tileSize + "px";
  container.style.height = tileSize + "px";
  container.style.pointerEvents = "none";
  container.style.opacity = "0";
  document.body.appendChild(container);

  return { id: index, container, map: null, styleId: null, busy: false };
};

const acquire = (tileSize: number, signal?: AbortSignal): Promise<RendererSlot> => {
  throwIfAborted(signal);

  for (let i = 0; i < slots.length; i++) {
    if (!slots[i].busy) {
      slots[i].busy = true;
      return Promise.resolve(slots[i]);
    }
  }

  if (slots.length < MAX_RENDERERS) {
    const slot = createSlot(slots.length, tileSize);
    slot.busy = true;
    slots.push(slot);
    return Promise.resolve(slot);
  }

  return new Promise<RendererSlot>((resolve, reject) => {
    const waiter: Waiter = {
      resolve: (slot) => {
        slot.busy = true;
        resolve(slot);
      },
      reject,
      signal,
    };

    if (signal) {
      waiter.onAbort = () => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(abortedError());
      };
      signal.addEventListener("abort", waiter.onAbort);
    }

    waiters.push(waiter);
  });
};

const release = (slot: RendererSlot): void => {
  slot.busy = false;
  for (;;) {
    const waiter = waiters.shift();
    if (!waiter) return;
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    if (waiter.signal && waiter.signal.aborted) {
      // Cancelled while queued; try the next waiter instead.
      continue;
    }
    waiter.resolve(slot);
    return;
  }
};

/** Returns true when the container size actually changed. */
const setContainerSize = (slot: RendererSlot, size: number): boolean => {
  const css = size + "px";
  if (slot.container.style.width === css && slot.container.style.height === css) {
    return false;
  }
  slot.container.style.width = css;
  slot.container.style.height = css;
  return true;
};

const createMap = (slot: RendererSlot, style: StyleSource): MapLibreMap => {
  configureMapLibreWorker();

  const options: MapOptions = {
    container: slot.container,
    style: style as MapOptions["style"],
    interactive: false,
    attributionControl: false,
    trackResize: false,
    refreshExpiredTiles: false,
    fadeDuration: 0,
    maxZoom: 22,
    // Every style/tile/glyph/sprite request goes through the loopback proxy when
    // it is active (CEP), so CEF never has to make the TLS request itself. No-op
    // in a plain browser.
    transformRequest: proxyTransformRequest,
    canvasContextAttributes: { preserveDrawingBuffer: true },
  };

  return new MapLibreMap(options);
};

/** Creates or re-styles a slot's map and resolves once it is idle. */
const prepareSlot = async (
  slot: RendererSlot,
  style: StyleSource,
  styleId: string,
  tileSize: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<MapLibreMap> => {
  // Make sure the CEP loopback proxy is listening before the first tile request.
  await ensureLocalProxy();

  const resized = setContainerSize(slot, tileSize);
  throwIfAborted(signal);

  if (!slot.map) {
    slot.map = createMap(slot, style);
    slot.styleId = styleId;
    await waitForSettle(slot.map, timeoutMs, "initial style", signal);
    return slot.map;
  }

  const map = slot.map;
  // The canvas must be re-sized to the container, otherwise the capture would
  // cover a different geographic extent than the tile we asked for.
  if (resized) {
    map.resize();
  }

  if (slot.styleId !== styleId) {
    const idle = waitForSettle(map, timeoutMs, "style " + styleId, signal);
    map.setStyle(style as Parameters<MapLibreMap["setStyle"]>[0], { diff: false });
    slot.styleId = styleId;
    await idle;
  }

  return map;
};

/* -------------------------------------------------------------------------- */
/* Public rendering API                                                       */
/* -------------------------------------------------------------------------- */

export interface RenderTileOptions {
  /** Pixel size of the captured tile image (default 512). */
  tileSize?: number;
  /** Hard timeout for a single tile. Default 15s. */
  timeoutMs?: number;
  /** Cancels the render (queue wait, idle wait and capture). */
  signal?: AbortSignal;
}

export interface RenderTileResult<T extends TileCoord = TileCoord> {
  /** The tile that was rendered, keeping any extra fields of the input type. */
  tile: T;
  /** Pixel size of the PNG that was written. */
  tileSize: number;
  path: string;
  /** True when the PNG already existed on disk. */
  cached: boolean;
  /** Round-trip time for freshly rendered tiles, in ms. */
  durationMs: number;
}

/**
 * Map zoom at which a `tileSize`-pixel canvas covers exactly this tile's extent.
 * For 512px tiles this is simply `z`; for 256px sources it is `z - 1`.
 */
export const renderZoomForTile = (z: number, tileSize: number): number => {
  return z + Math.log(tileSize / DEFAULT_TILE_SIZE) / Math.LN2;
};

/** Geographic centre of a tile, computed in Mercator space (not lat averaging). */
export const tileCenterLngLat = (tile: TileCoord): { lng: number; lat: number } => {
  const world = worldSize(tile.z, DEFAULT_TILE_SIZE);
  const center = tileWorldCenter(tile.z, tile.x, tile.y, DEFAULT_TILE_SIZE);
  return unprojectCoordinate(center, world);
};

const writePng = (dataUrl: string, filePath: string): void => {
  const base64 = dataUrl.indexOf(",") >= 0 ? dataUrl.slice(dataUrl.indexOf(",") + 1) : dataUrl;
  const data = buffer.Buffer.from(base64, "base64");
  if (data.length === 0) {
    throw new Error("MapLibre produced an empty PNG for " + filePath);
  }
  fs.writeFileSync(filePath, data);
};

/** Accepts either the options object or a bare AbortSignal. */
const asRenderOptions = (value: RenderTileOptions | AbortSignal): RenderTileOptions => {
  if (value && typeof (value as AbortSignal).aborted === "boolean") {
    return { signal: value as AbortSignal };
  }
  return (value as RenderTileOptions) || {};
};

/**
 * Renders one tile into `<cacheDir>/<styleId>_<tileSize>_<z>_<x>_<y>.png`,
 * reusing the file when it already exists.
 *
 * The fifth argument accepts either a `RenderTileOptions` object or a bare
 * `AbortSignal` for convenience.
 */
export const renderTileToCache = async <T extends TileCoord>(
  tile: T,
  styleSource: StyleSource,
  styleId: string,
  cacheDir: string,
  optionsOrSignal: RenderTileOptions | AbortSignal = {}
): Promise<RenderTileResult<T>> => {
  const options = asRenderOptions(optionsOrSignal);
  const tileSize = Math.max(64, Math.round(options.tileSize ?? DEFAULT_TILE_SIZE));
  const timeoutMs = options.timeoutMs ?? IDLE_TIMEOUT_MS;
  const signal = options.signal;
  const filePath = tileCacheFilePath(cacheDir, styleId, tileSize, tile);

  if (fs.existsSync(filePath)) {
    return { tile, tileSize, path: filePath, cached: true, durationMs: 0 };
  }

  throwIfAborted(signal);
  ensureDir(cacheDir);

  const started = Date.now();
  const slot = await acquire(tileSize, signal);
  try {
    const map = await prepareSlot(slot, styleSource, styleId, tileSize, timeoutMs, signal);

    const center = tileCenterLngLat(tile);
    const done = waitForSettle(map, timeoutMs, labelFor(tile), signal);

    map.jumpTo({
      center: [center.lng, center.lat],
      zoom: renderZoomForTile(tile.z, tileSize),
      bearing: 0,
      pitch: 0,
    });

    await done;
    throwIfAborted(signal);

    writePng(map.getCanvas().toDataURL("image/png"), filePath);
    return { tile, tileSize, path: filePath, cached: false, durationMs: Date.now() - started };
  } finally {
    release(slot);
  }
};

const labelFor = (tile: TileCoord): string => "tile " + tile.z + "/" + tile.x + "/" + tile.y;

export interface RenderProgress {
  done: number;
  total: number;
  cached: number;
  rendered: number;
  tile: TileCoord;
  /** Path of the tile that just finished. */
  path: string;
}

/**
 * Renders many tiles through the pool with bounded concurrency, reporting
 * progress after each tile. Cached tiles are still reported (cheaply), so the
 * progress bar advances consistently. An aborted signal stops the queue.
 */
export const renderTilesToCache = async <T extends TileCoord>(
  tiles: T[],
  styleSource: StyleSource,
  styleId: string,
  cacheDir: string,
  onProgress?: (progress: RenderProgress) => void,
  options: RenderTileOptions = {}
): Promise<Array<RenderTileResult<T>>> => {
  const results: Array<RenderTileResult<T>> = [];
  let next = 0;
  let done = 0;
  let cached = 0;
  let rendered = 0;
  const signal = options.signal;

  const concurrency = Math.min(MAX_RENDERERS, Math.max(1, tiles.length));

  const worker = async (): Promise<void> => {
    for (;;) {
      if (signal && signal.aborted) return;
      const index = next++;
      if (index >= tiles.length) return;
      const result = await renderTileToCache(tiles[index], styleSource, styleId, cacheDir, options);
      results[index] = result;
      done++;
      if (result.cached) cached++;
      else rendered++;
      if (onProgress) {
        onProgress({
          done,
          total: tiles.length,
          cached,
          rendered,
          tile: result.tile,
          path: result.path,
        });
      }
    }
  };

  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < concurrency; i++) workers.push(worker());

  const settled = await Promise.allSettled(workers);
  const failure = settled.find((entry) => entry.status === "rejected");
  if (failure && failure.status === "rejected") throw failure.reason;

  return results;
};

/**
 * Destroys every pooled map and removes its container, releasing the WebGL
 * contexts. Call on panel unload (and whenever the style/terrain changes).
 */
export const disposePool = (): void => {
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (slot.map) {
      try {
        slot.map.remove();
      } catch (error) {
        /* map already gone */
      }
      slot.map = null;
    }
    if (slot.container.parentNode) {
      slot.container.parentNode.removeChild(slot.container);
    }
  }
  slots.length = 0;

  while (waiters.length > 0) {
    const waiter = waiters.shift();
    if (waiter) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.reject(new Error("Renderer pool disposed"));
    }
  }
};

/** Backwards-compatible alias. */
export const disposeTileRenderers = disposePool;
