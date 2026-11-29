/**
 * sequenceNames.ts — pure naming/counting helpers for the PNG-sequence pipeline.
 *
 * Import-free so `tools/verify-route.ts` can assert the zero-padded frame names,
 * the frame count and the per-style output folder without a browser, a canvas or
 * After Effects.
 */

/** Frames are numbered with five digits: frame_00000.png … frame_29999.png. */
export const SEQUENCE_FRAME_PADDING = 5;

/** File-name prefix for a rendered frame. */
export const SEQUENCE_FRAME_PREFIX = "frame_";

/** Node in the cache tree that holds every rendered sequence. */
export const SEQUENCE_FOLDER = "sequences";

/**
 * Number of frames a composition needs.
 *
 * AE's frame count for a duration is `duration * frameRate`, rounded to the
 * nearest whole frame; a comp shorter than one frame still renders one.
 */
export const sequenceFrameCount = (duration: number, frameRate: number): number => {
  if (!isFinite(duration) || !isFinite(frameRate)) return 1;
  if (duration <= 0 || frameRate <= 0) return 1;
  return Math.max(1, Math.round(duration * frameRate));
};

/** `frame_00000.png` for index 0, `frame_00299.png` for index 299. */
export const sequenceFrameFileName = (frameIndex: number): string => {
  const index = isFinite(frameIndex) && frameIndex > 0 ? Math.floor(frameIndex) : 0;
  let digits = String(index);
  while (digits.length < SEQUENCE_FRAME_PADDING) digits = "0" + digits;
  return SEQUENCE_FRAME_PREFIX + digits + ".png";
};

/** Inverse of `sequenceFrameFileName`; -1 for anything that is not a frame. */
export const sequenceFrameIndexOf = (fileName: string): number => {
  if (!fileName || fileName.indexOf(SEQUENCE_FRAME_PREFIX) !== 0) return -1;
  if (fileName.length < SEQUENCE_FRAME_PREFIX.length + 4) return -1;
  const digits = fileName.substring(SEQUENCE_FRAME_PREFIX.length, fileName.lastIndexOf("."));
  if (!/^\d+$/.test(digits)) return -1;
  const index = Number(digits);
  return isFinite(index) ? index : -1;
};

/** Lowercase, filesystem-safe token (`a-z0-9-_`), never empty. */
export const safeFileToken = (value: string): string => {
  const lowered = (value || "").toLowerCase();
  let out = "";
  let lastSep = false;

  for (let i = 0; i < lowered.length; i++) {
    const code = lowered.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isLetter = code >= 97 && code <= 122;
    if (isDigit || isLetter || code === 95) {
      out += lowered.charAt(i);
      lastSep = false;
    } else if (!lastSep && out.length > 0) {
      out += "-";
      lastSep = true;
    }
  }

  while (out.length > 0) {
    const last = out.charAt(out.length - 1);
    if (last !== "-" && last !== "_") break;
    out = out.substring(0, out.length - 1);
  }
  return out.length > 0 ? out : "map";
};

/**
 * Folder name for one comp + style: `<safeCompName>_<styleCacheId>`.
 *
 * The style id is part of the name, so two styles never overwrite each other's
 * frames — and clearing "old frames from a longer move" can never delete another
 * style's output.
 */
export const sequenceFolderName = (compName: string, styleCacheId: string): string =>
  safeFileToken(compName) + "_" + safeFileToken(styleCacheId);

/**
 * MapLibre zoom for a rendered frame.
 *
 * The MapPivot sliders hold *comp* zoom (a 1920-wide comp at zoom 9 shows twice
 * the ground of a 960-wide preview at the same number). Rendering straight into a
 * comp-sized canvas therefore needs no conversion — `compZoom` **is** the MapLibre
 * zoom — but the helper makes that invariant explicit and testable, and keeps the
 * maths correct if a smaller proxy canvas is ever used.
 */
export const sequenceMapZoom = (compZoom: number, compWidth: number, renderWidth: number): number => {
  if (!isFinite(compZoom)) return 0;
  if (!isFinite(compWidth) || !isFinite(renderWidth) || compWidth <= 0 || renderWidth <= 0) {
    return compZoom;
  }
  // Math.log2 does not exist in ES3/ES5, which is what the host bundle targets.
  return compZoom + Math.log(compWidth / renderWidth) / Math.LN2;
};
