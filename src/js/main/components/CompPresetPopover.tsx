/**
 * CompPresetPopover — output size / fps / duration for a new mapcomp.
 *
 * The presets are the ones that actually come up in map-animation work:
 * landscape broadcast, vertical social, 4K, and square. Anything else is a
 * custom width/height. The chosen values drive `createMapcomp(...)` and the
 * dashed preview frame, so framing stays pixel-accurate in every aspect ratio.
 */

import { useEffect, useRef } from "react";

export interface CompPreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export const COMP_PRESETS: CompPreset[] = [
  { id: "hd", label: "1080p", width: 1920, height: 1080 },
  { id: "reels", label: "Reels / Shorts", width: 1080, height: 1920 },
  { id: "uhd", label: "4K UHD", width: 3840, height: 2160 },
  { id: "square", label: "Square", width: 1080, height: 1080 },
];

export const CUSTOM_PRESET_ID = "custom";

export const FPS_CHOICES = [24, 25, 30, 60];

export interface CompSettings {
  /** A COMP_PRESETS id, or "custom" when the user typed their own size. */
  presetId: string;
  width: number;
  height: number;
  fps: number;
  /** Comp duration in seconds. */
  duration: number;
}

export const DEFAULT_COMP_SETTINGS: CompSettings = {
  presetId: "hd",
  width: 1920,
  height: 1080,
  fps: 30,
  duration: 10,
};

/** Clamps an input to `min..max`, falling back when it is not a number. */
const clampNumber = (value: string, min: number, max: number, fallback: number): number => {
  const parsed = Number(value);
  if (!isFinite(parsed)) return fallback;
  return Math.round(Math.min(max, Math.max(min, parsed)));
};

export interface CompPresetPopoverProps {
  settings: CompSettings;
  disabled?: boolean;
  onChange: (settings: CompSettings) => void;
  onClose: () => void;
}

export const CompPresetPopover = ({
  settings,
  disabled,
  onChange,
  onClose,
}: CompPresetPopoverProps) => {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (event: MouseEvent): void => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [onClose]);

  const pick = (preset: CompPreset): void => {
    onChange({ ...settings, presetId: preset.id, width: preset.width, height: preset.height });
  };

  const setWidth = (value: string): void => {
    onChange({ ...settings, presetId: CUSTOM_PRESET_ID, width: clampNumber(value, 16, 8192, settings.width) });
  };

  const setHeight = (value: string): void => {
    onChange({
      ...settings,
      presetId: CUSTOM_PRESET_ID,
      height: clampNumber(value, 16, 8192, settings.height),
    });
  };

  const ratio = settings.width / settings.height;

  return (
    <div className="ml-popover ml-comp-pop" ref={ref}>
      <span className="ml-field-label">Comp size</span>
      <div className="ml-chip-row">
        {COMP_PRESETS.map((preset) => (
          <button
            key={preset.id}
            className={`ml-btn ml-btn-mini${settings.presetId === preset.id ? " ml-btn-on" : ""}`}
            disabled={disabled}
            onClick={() => pick(preset)}
            title={`${preset.width} × ${preset.height}`}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <div className="ml-row">
        <span>Size</span>
        <input
          className="ml-input-num"
          type="number"
          min={16}
          max={8192}
          step={2}
          value={settings.width}
          onChange={(event) => setWidth(event.target.value)}
          title="Comp width in pixels"
        />
        <span className="ml-dim">×</span>
        <input
          className="ml-input-num"
          type="number"
          min={16}
          max={8192}
          step={2}
          value={settings.height}
          onChange={(event) => setHeight(event.target.value)}
          title="Comp height in pixels"
        />
      </div>

      <div className="ml-row">
        <span>FPS</span>
        <select
          className="ml-select ml-select-mini"
          value={settings.fps}
          disabled={disabled}
          onChange={(event) => onChange({ ...settings, fps: Number(event.target.value) })}
          title="Comp frame rate"
        >
          {FPS_CHOICES.map((fps) => (
            <option key={fps} value={fps}>
              {fps}
            </option>
          ))}
        </select>
        <span>Dur</span>
        <input
          className="ml-input-num"
          type="number"
          min={1}
          max={600}
          step={1}
          value={settings.duration}
          onChange={(event) =>
            onChange({
              ...settings,
              duration: clampNumber(event.target.value, 1, 600, settings.duration),
            })
          }
          title="Comp duration in seconds"
        />
        <span className="ml-dim">s</span>
      </div>

      <p className="ml-hint">
        {settings.width} × {settings.height} · {ratio.toFixed(2)}:1 · {settings.fps} fps ·{" "}
        {settings.duration}s — the dashed frame previews exactly this aspect ratio.
      </p>

      <button className="ml-btn ml-btn-mini ml-popover-reset" onClick={onClose}>
        Done
      </button>
    </div>
  );
};

/** One-line description used on the New Mapcomp button's tooltip. */
export const describeCompSettings = (settings: CompSettings): string =>
  `${settings.width}×${settings.height} @ ${settings.fps}fps, ${settings.duration}s`;
