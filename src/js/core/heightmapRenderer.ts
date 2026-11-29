/**
 * heightmapRenderer.ts — turns AWS Terrarium tiles into greyscale heightmap PNGs.
 *
 * A Terrarium tile is a normal satellite-free PNG that encodes a 16-bit height in
 * its RGB channels. For AE's Displacement Map / CC Glass / Trapcode Mir we need a
 * plain 8-bit greyscale image instead: black at `minElevation`, white at
 * `maxElevation`, which is exactly what a displacement map expects.
 *
 * The decoded tiles are written to the same tile cache as the visual tiles, but
 * under a `heightmap_<min>_<max>` id, so the two can never collide.
 */

import { buffer, fs, path } from "../lib/cep/node";
import { proxify } from "./localProxy";
import {
  clampTerrariumZoom,
  heightmapCacheId,
  metersToGray,
  normaliseElevationRange,
  terrariumTileUrl,
  terrariumToMeters,
} from "./terrarium";
import { tileCacheFileName } from "./tileRenderer";
import type { RenderProgress } from "./tileRenderer";
import type { TileCoord } from "./types";

/** How many tile downloads are in flight at once. */
const MAX_PARALLEL = 4;
const FETCH_TIMEOUT_MS = 20_000;

export interface HeightmapRenderOptions {
  minElevation: number;
  maxElevation: number;
  /** Tile pixel size, only used for the cache file name. */
  tileSize?: number;
  signal?: AbortSignal;
  /** Called after each tile (cached or newly decoded). */
  onProgress?: (progress: RenderProgress) => void;
}

export interface HeightmapTileResult<T extends TileCoord = TileCoord> {
  tile: T;
  /** Absolute path of the greyscale PNG on disk. */
  path: string;
  tileSize: number;
  cached: boolean;
  /** Size of the decoded source image (for the host's layer scale maths). */
  imageWidth: number;
  imageHeight: number;
}

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
};

const ensureDir = (dir: string): void => {
  if (!dir) return;
  if (typeof fs.existsSync === "function" && fs.existsSync(dir)) return;
  fs.mkdirSync(dir, { recursive: true } as never);
};

/** Fetches one PNG through the loopback proxy (CEP's CEF cannot do TLS here). */
const fetchPng = async (url: string, signal?: AbortSignal): Promise<Blob> => {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const onAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort);
  }

  try {
    const response = await fetch(proxify(url), { signal: controller.signal });
    if (!response.ok) {
      throw new Error("Heightmap tile request failed (HTTP " + response.status + ") for " + url);
    }
    return await response.blob();
  } finally {
    window.clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
};

/** Decodes a PNG blob into pixels, without needing MapLibre or WebGL. */
const decodeBlob = async (blob: Blob): Promise<ImageData> => {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    try {
      return drawToImageData(bitmap, bitmap.width, bitmap.height);
    } finally {
      if (typeof bitmap.close === "function") bitmap.close();
    }
  }

  // Fallback for builds without createImageBitmap: an <img> plus an object URL.
  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("Could not decode a heightmap PNG"));
      element.src = url;
    });
    return drawToImageData(image, image.naturalWidth, image.naturalHeight);
  } finally {
    URL.revokeObjectURL(url);
  }
};

const drawToImageData = (
  source: CanvasImageSource,
  width: number,
  height: number
): ImageData => {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not get a 2D canvas context for heightmap decoding");
  context.drawImage(source, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height);
};

/** Rewrites RGBA Terrarium pixels as opaque greyscale elevation. */
export const terrariumPixelsToGray = (
  data: ImageData,
  minElevation: number,
  maxElevation: number
): ImageData => {
  const range = normaliseElevationRange(minElevation, maxElevation);
  const source = data.data;
  const out = new Uint8ClampedArray(source.length);

  for (let i = 0; i < source.length; i += 4) {
    const gray = metersToGray(
      terrariumToMeters(source[i], source[i + 1], source[i + 2]),
      range.min,
      range.max
    );
    out[i] = gray;
    out[i + 1] = gray;
    out[i + 2] = gray;
    out[i + 3] = 255;
  }

  return new ImageData(out, data.width, data.height);
};

const writePng = (dataUrl: string, filePath: string): void => {
  const base64 = dataUrl.indexOf(",") >= 0 ? dataUrl.slice(dataUrl.indexOf(",") + 1) : dataUrl;
  const data = buffer.Buffer.from(base64, "base64");
  if (data.length === 0) throw new Error("Produced an empty heightmap PNG for " + filePath);
  fs.writeFileSync(filePath, data);
};

/** Renders one greyscale heightmap PNG, reusing it when it already exists. */
export const renderHeightmapTile = async <T extends TileCoord>(
  tile: T,
  cacheDir: string,
  options: HeightmapRenderOptions
): Promise<HeightmapTileResult<T>> => {
  const range = normaliseElevationRange(options.minElevation, options.maxElevation);
  const cacheId = heightmapCacheId(range.min, range.max);
  const tileSize = Math.max(64, Math.round(options.tileSize ?? 512));
  const filePath = path.join(cacheDir, tileCacheFileName(cacheId, tileSize, tile));

  if (fs.existsSync(filePath)) {
    return { tile, path: filePath, tileSize, cached: true, imageWidth: tileSize, imageHeight: tileSize };
  }

  throwIfAborted(options.signal);
  ensureDir(cacheDir);

  const z = clampTerrariumZoom(tile.z);
  const blob = await fetchPng(terrariumTileUrl(z, tile.x, tile.y), options.signal);
  throwIfAborted(options.signal);

  const pixels = await decodeBlob(blob);
  const gray = terrariumPixelsToGray(pixels, range.min, range.max);

  const canvas = document.createElement("canvas");
  canvas.width = gray.width;
  canvas.height = gray.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not get a 2D canvas context to write the heightmap");
  context.putImageData(gray, 0, 0);

  writePng(canvas.toDataURL("image/png"), filePath);

  return {
    tile,
    path: filePath,
    tileSize,
    cached: false,
    imageWidth: gray.width,
    imageHeight: gray.height,
  };
};

/**
 * Renders every planned tile into the cache with bounded concurrency and reports
 * progress after each one (cached tiles included, so the bar always advances).
 */
export const renderHeightmapTilesToCache = async <T extends TileCoord>(
  tiles: T[],
  cacheDir: string,
  options: HeightmapRenderOptions
): Promise<Array<HeightmapTileResult<T>>> => {
  const results: Array<HeightmapTileResult<T>> = [];
  const total = tiles.length;
  let next = 0;
  let done = 0;
  let cached = 0;
  let rendered = 0;

  const report = (result: HeightmapTileResult<T>): void => {
    done++;
    if (result.cached) cached++;
    else rendered++;
    if (options.onProgress) {
      options.onProgress({
        done,
        total,
        cached,
        rendered,
        tile: result.tile,
        path: result.path,
      });
    }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      throwIfAborted(options.signal);
      const index = next++;
      if (index >= total) return;
      const result = await renderHeightmapTile(tiles[index], cacheDir, options);
      results[index] = result;
      report(result);
    }
  };

  const workers: Array<Promise<void>> = [];
  const parallel = Math.min(MAX_PARALLEL, Math.max(1, total));
  for (let i = 0; i < parallel; i++) workers.push(worker());

  const settled = await Promise.allSettled(workers);
  const failure = settled.find((entry) => entry.status === "rejected");
  if (failure && failure.status === "rejected") throw failure.reason;

  return results;
};
