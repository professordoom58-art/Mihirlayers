/**
 * sequenceRenderer.ts — frame-by-frame PNG sequence rendering for Finalize.
 *
 * Instead of hugging the camera with hundreds of 3D tile layers, this renders the
 * whole move once, straight from the evaluated MapPivot keyframes, into one PNG
 * per comp frame. After Effects then holds a single 2D layer: flat RAM, no
 * per-layer expression evaluation, and instant scrubbing at any comp length.
 *
 * Design notes
 * ------------
 * - **One** offscreen MapLibre map, created at comp resolution with
 *   `preserveDrawingBuffer` and `pixelRatio: 1`. Memory stays at roughly one
 *   frame's canvas (~8 MB at 1080p) however long the move is, where the tile
 *   pipeline needs a map per worker plus a PNG per tile.
 * - Frames are captured strictly sequentially: `jumpTo` → wait for `idle` →
 *   `toDataURL`. Nothing in between, so no frame can be captured mid-render.
 * - The output folder is recreated on every run, so re-rendering a shortened comp
 *   cannot leave stale frames from the longer one behind.
 * - The offscreen map is destroyed in `finally`: a leaked WebGL context is enough
 *   to blank a CEP panel after a couple of finalizes.
 */

import { Map as MapLibreMap } from "maplibre-gl";

import { buffer, fs, path } from "../lib/cep/node";
import { ensureLocalProxy, proxyTransformRequest } from "./localProxy";
import {
  SEQUENCE_FOLDER,
  sequenceFolderName,
  sequenceFrameCount,
  sequenceFrameFileName,
  sequenceMapZoom,
} from "./sequenceNames";
import type { FrameSample } from "./types";
import type { StyleSource } from "./tileRenderer";

/** How long one frame may take to finish loading tiles before we give up. */
const FRAME_IDLE_TIMEOUT_MS = 30_000;

export interface SequenceCompInfo {
  name: string;
  width: number;
  height: number;
  duration: number;
  frameRate: number;
}

export interface SequenceRenderRequest {
  comp: SequenceCompInfo;
  /** Style to render: a URL or a full style object (what the tile pool takes too). */
  style: StyleSource;
  /** Evaluated camera frames, oldest first, one per comp frame. */
  frames: FrameSample[];
  /** Cache root; frames land in `<cacheDir>/sequences/<comp>_<style>/`. */
  cacheDir: string;
  /** Style cache id (from `styleCacheId`), part of the folder name. */
  styleCacheId: string;
  /** Explicit frame folder, overriding the derived `<cacheDir>/sequences/...`. */
  outDir?: string;
  signal?: AbortSignal;
  /** Called after each written frame with a 1-based `done` count. */
  onProgress?: (done: number, total: number) => void;
}

export interface SequenceRenderResult {
  /** Absolute path of the frame folder that was written. */
  directory: string;
  frameCount: number;
  firstFramePath: string;
  lastFramePath: string;
}

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
};

/** Recursive delete that works on every Node version CEP ships. */
const removeDir = (dir: string): void => {
  if (!fs.existsSync(dir)) return;

  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir) as string[];
  } catch (error) {
    entries = [];
  }

  for (let i = 0; i < entries.length; i++) {
    const child = path.join(dir, entries[i]);
    let isDir = false;
    try {
      isDir = fs.lstatSync(child).isDirectory();
    } catch (error) {
      isDir = false;
    }
    if (isDir) removeDir(child);
    else {
      try {
        fs.unlinkSync(child);
      } catch (error) {
        /* already gone */
      }
    }
  }

  try {
    fs.rmdirSync(dir);
  } catch (error) {
    /* something still holds it: the write below will surface the problem */
  }
};

const ensureDir = (dir: string): void => {
  if (!dir || fs.existsSync(dir)) return;
  fs.mkdirSync(dir, { recursive: true } as never);
};

const writePng = (dataUrl: string, filePath: string): void => {
  const base64 = dataUrl.indexOf(",") >= 0 ? dataUrl.slice(dataUrl.indexOf(",") + 1) : dataUrl;
  const data = buffer.Buffer.from(base64, "base64");
  if (data.length === 0) throw new Error("Produced an empty frame PNG for " + filePath);
  fs.writeFileSync(filePath, data);
};

/** Resolves when the map has nothing left to load; rejects on timeout. */
const waitForIdle = (map: MapLibreMap, timeoutMs: number): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Timed out waiting for a map frame to finish rendering"));
    }, timeoutMs);

    map.once("idle", () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    });
  });

/** Frame folder for one comp + style, under `<cacheDir>/sequences/`. */
export const sequenceOutputDir = (
  cacheDir: string,
  compName: string,
  styleCacheId: string
): string => path.join(cacheDir, SEQUENCE_FOLDER, sequenceFolderName(compName, styleCacheId));

/**
 * Renders every frame into `<cacheDir>/sequences/<comp>_<style>/frame_00000.png …`.
 *
 * @throws {DOMException} named "AbortError" when `signal` fires mid-render
 */
export const renderMapSequence = async (
  request: SequenceRenderRequest
): Promise<SequenceRenderResult> => {
  const { comp, style, frames, cacheDir, styleCacheId, outDir, signal, onProgress } = request;

  await ensureLocalProxy();
  throwIfAborted(signal);

  const total = frames.length > 0 ? frames.length : sequenceFrameCount(comp.duration, comp.frameRate);
  const directory = outDir && outDir.length > 0 ? outDir : sequenceOutputDir(cacheDir, comp.name, styleCacheId);

  // Start from a clean folder: a shorter move must not inherit a longer one's
  // frames (AE's sequence import would happily load them).
  removeDir(directory);
  ensureDir(directory);

  const container = document.createElement("div");
  container.style.position = "fixed";
  container.style.left = "-10000px";
  container.style.top = "0";
  container.style.width = Math.max(1, comp.width) + "px";
  container.style.height = Math.max(1, comp.height) + "px";
  document.body.appendChild(container);

  let map: MapLibreMap | null = null;

  try {
    map = new MapLibreMap({
      container,
      style: style as never,
      center: [0, 0],
      zoom: 0,
      bearing: 0,
      pitch: 0,
      // Capture needs the backing buffer; 1:1 pixels keep memory flat and the
      // output exactly comp-sized (no devicePixelRatio surprises).
      pixelRatio: 1,
      fadeDuration: 0,
      attributionControl: false,
      interactive: false,
      // MapLibre 6 takes the WebGL context attributes here.
      canvasContextAttributes: { preserveDrawingBuffer: true, antialias: false },
      transformRequest: proxyTransformRequest,
    });

    // First frame: make sure the style itself is parsed before jumping anywhere.
    // A cached style is already loaded, so check first and never risk waiting for
    // an `idle` that has already fired.
    if (!map.isStyleLoaded()) {
      await waitForIdle(map, FRAME_IDLE_TIMEOUT_MS);
    }
    throwIfAborted(signal);

    let firstFramePath = "";
    let lastFramePath = "";

    for (let i = 0; i < total; i++) {
      throwIfAborted(signal);

      const frame = frames[i];
      if (frame) {
        const idle = waitForIdle(map, FRAME_IDLE_TIMEOUT_MS);
        map.jumpTo({
          center: [frame.lng, frame.lat],
          // `frame.zoom` is comp zoom; rendering at comp width needs no offset,
          // which is exactly what keeps borders/routes/labels pixel-locked.
          zoom: sequenceMapZoom(frame.zoom, comp.width, comp.width),
          bearing: frame.bearing,
          pitch: frame.pitch,
        });
        // A hold key moves the camera zero pixels, so MapLibre would never render
        // and `idle` would never fire: force the repaint that always ends in idle.
        map.triggerRepaint();
        await idle;
      }

      throwIfAborted(signal);

      const filePath = path.join(directory, sequenceFrameFileName(i));
      writePng(map.getCanvas().toDataURL("image/png"), filePath);

      if (i === 0) firstFramePath = filePath;
      lastFramePath = filePath;

      if (onProgress) onProgress(i + 1, total);
    }

    if (!firstFramePath) throw new Error("No frames were rendered");

    return {
      directory,
      frameCount: total,
      firstFramePath,
      lastFramePath,
    };
  } finally {
    if (map) {
      try {
        map.remove();
      } catch (error) {
        /* already gone */
      }
    }
    if (container.parentNode) container.parentNode.removeChild(container);
  }
};

/** Lists the rendered frame files in a sequence folder (for verification/tests). */
export const listSequenceFrames = (directory: string): string[] => {
  try {
    if (!fs.existsSync(directory)) return [];
    const entries = fs.readdirSync(directory) as string[];
    const frames: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      if (/^frame_\d{5}\.png$/i.test(entries[i])) frames.push(entries[i]);
    }
    frames.sort();
    return frames;
  } catch (error) {
    return [];
  }
};
