/**
 * frameFit.ts — pixel size of the dashed composition viewfinder.
 *
 * Pure maths, computed in TypeScript instead of CSS: AE's CEF Chromium build does
 * not reliably support `cqw`/`cqh` container-query units, and with them the frame
 * collapsed to a 0×0 dot (which also made the preview zoom and the comp zoom
 * collapse onto the same number, because the measured width was 0).
 *
 * The frame is the largest box that fits the map viewport at the comp's exact
 * aspect ratio: 92% of the stage width and 78% of its height, then clamped to a
 * usable minimum.
 */

export interface StageSize {
  w: number;
  h: number;
}

export interface FramePixels {
  width: number;
  height: number;
}

/** Fraction of the stage width / height the viewfinder may occupy. */
export const FRAME_MAX_WIDTH_FRACTION = 0.92;
export const FRAME_MAX_HEIGHT_FRACTION = 0.78;

/** Smallest viewfinder edge, so it never degenerates on a tiny panel. */
export const FRAME_MIN_EDGE = 120;

/**
 * @returns the viewfinder size in CSS pixels, or null while the stage has no
 *          measurable size (the frame is hidden instead of drawn at 0×0).
 */
export const fitFrame = (
  stage: StageSize,
  compWidth: number,
  compHeight: number
): FramePixels | null => {
  if (!isFinite(stage.w) || !isFinite(stage.h)) return null;
  if (stage.w <= 0 || stage.h <= 0) return null;
  if (!isFinite(compWidth) || !isFinite(compHeight)) return null;
  if (compWidth <= 0 || compHeight <= 0) return null;

  const ratio = compWidth / compHeight;
  const maxW = stage.w * FRAME_MAX_WIDTH_FRACTION;
  const maxH = stage.h * FRAME_MAX_HEIGHT_FRACTION;
  const width = Math.max(FRAME_MIN_EDGE, Math.round(Math.min(maxW, maxH * ratio)));
  const height = Math.max(FRAME_MIN_EDGE, Math.round(width / ratio));

  return { width, height };
};

/**
 * Zoom offset that maps preview pixels onto comp pixels:
 * `log2(compWidth / frameWidth)`.
 *
 * Returns 0 until the frame has a real size, so it can never be reported as a
 * meaningless infinite/NaN zoom.
 */
export const frameZoomOffset = (frameWidth: number, compWidth: number): number => {
  if (!isFinite(frameWidth) || !isFinite(compWidth)) return 0;
  if (frameWidth <= 0 || compWidth <= 0) return 0;
  return Math.log2(compWidth / frameWidth);
};
