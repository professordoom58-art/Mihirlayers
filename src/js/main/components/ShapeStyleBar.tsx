/**
 * ShapeStyleBar — the shape-style strip that sits next to "Draw Border".
 *
 * It collects everything `drawGeoJsonFeatures` needs to style a boundary before
 * the user clicks: stroke colour + width, fill colour + opacity, and a dashed
 * toggle. The values are screen pixels, because the drawn shape layers carry a
 * zoom-compensated Stroke Width expression (see src/jsx/aeft/draw.ts).
 *
 * Colours are hex here (what `<input type="color">` speaks) and converted to
 * After Effects' 0..1 RGB triples by `hexToRgb` at draw time.
 */

import { useEffect, useRef, useState } from "react";

export interface ShapeStyle {
  /** `#rrggbb` */
  strokeColor: string;
  /** Screen pixels; a border keeps this weight at every zoom. */
  strokeWidth: number;
  /** `#rrggbb` */
  fillColor: string;
  /** 0..100 (%) */
  fillOpacity: number;
  dashed: boolean;
}

export const DEFAULT_SHAPE_STYLE: ShapeStyle = {
  strokeColor: "#ffd240",
  strokeWidth: 4,
  fillColor: "#4a94f2",
  fillOpacity: 15,
  dashed: false,
};

/** `#rrggbb` (or `#rgb`) -> After Effects colour, channels in 0..1. */
export const hexToRgb = (hex: string): [number, number, number] => {
  const clean = (hex || "").replace("#", "").trim();
  const full =
    clean.length === 3
      ? clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
      : clean.length >= 6
        ? clean.substring(0, 6)
        : "ffffff";
  const value = parseInt(full, 16);
  if (isNaN(value)) return [1, 1, 1];
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
};

export interface ShapeStyleBarProps {
  style: ShapeStyle;
  disabled?: boolean;
  /** Show the popover on first render (automation/tests cannot click). */
  defaultOpen?: boolean;
  /**
   * Which side the popover opens from.
   *
   * `"right"` (default) is right-aligned to the button and opens inwards on the
   * top SearchBar; `"left"` anchors to the button's left edge for strips that sit
   * near the panel's left edge (the Route drawer), where a right-aligned popover
   * would be clipped.
   */
  align?: "left" | "right";
  onChange: (style: ShapeStyle) => void;
}

/** Clamps a numeric input to a sane range without letting NaN through. */
const clampNumber = (value: string, min: number, max: number, fallback: number): number => {
  const parsed = Number(value);
  if (!isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
};

export const ShapeStyleBar = ({
  style,
  disabled,
  defaultOpen,
  align = "right",
  onChange,
}: ShapeStyleBarProps) => {
  const [open, setOpen] = useState(defaultOpen === true);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  return (
    <div className="ml-shape-style" ref={ref}>
      <button
        className={`ml-btn ml-btn-mini${open ? " ml-btn-on" : ""}`}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        title="Shape style for Draw Border — stroke, fill, dashes"
      >
        {/* A tiny swatch so the current border colour is visible when closed. */}
        <span className="ml-swatch" style={{ background: style.strokeColor }} />
        Style
      </button>

      {open ? (
        <div
          className={`ml-popover ml-shape-pop${align === "left" ? " ml-shape-pop-left" : ""}`}
        >
          <div className="ml-row">
            <span>Stroke</span>
            <input
              type="color"
              value={style.strokeColor}
              onChange={(event) => onChange({ ...style, strokeColor: event.target.value })}
              title="Stroke colour"
            />
            <input
              className="ml-input-num"
              type="number"
              min={0}
              max={60}
              step={1}
              value={style.strokeWidth}
              onChange={(event) =>
                onChange({
                  ...style,
                  strokeWidth: clampNumber(event.target.value, 0, 60, style.strokeWidth),
                })
              }
              title="Stroke width in screen px"
            />
            <span className="ml-dim">px</span>
          </div>

          <div className="ml-row">
            <span>Fill</span>
            <input
              type="color"
              value={style.fillColor}
              onChange={(event) => onChange({ ...style, fillColor: event.target.value })}
              title="Fill colour"
            />
            <input
              className="ml-input-num"
              type="number"
              min={0}
              max={100}
              step={5}
              value={style.fillOpacity}
              onChange={(event) =>
                onChange({
                  ...style,
                  fillOpacity: clampNumber(event.target.value, 0, 100, style.fillOpacity),
                })
              }
              title="Fill opacity (%)"
            />
            <span className="ml-dim">%</span>
          </div>

          <label className="ml-row">
            <input
              type="checkbox"
              checked={style.dashed}
              onChange={(event) => onChange({ ...style, dashed: event.target.checked })}
            />
            <span>Dashed</span>
          </label>

          <button
            className="ml-btn ml-btn-mini ml-popover-reset"
            onClick={() => onChange({ ...DEFAULT_SHAPE_STYLE })}
          >
            Reset
          </button>
        </div>
      ) : null}
    </div>
  );
};
