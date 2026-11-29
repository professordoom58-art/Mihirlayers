/**
 * StyleBar — style preset picker, style tweaks popover, BYOK settings and the
 * globe toggle.
 *
 * The preset list comes from `availablePresets(settings)`: the keyless built-ins
 * always, plus MapTiler (once an API key is saved) and any custom style URL.
 * Keys live in `localStorage` only — see `providers/styles.ts`.
 */

import { useEffect, useRef, useState } from "react";

import {
  DEFAULT_FINALIZE_MODE,
  DEFAULT_HEIGHTMAP_MAX_ELEVATION,
  DEFAULT_HEIGHTMAP_MIN_ELEVATION,
  DEFAULT_MAX_TILES_PER_FINALIZE,
  DEFAULT_TWEAKS,
  MAX_HEIGHTMAP_ELEVATION,
  MAX_TILES_PER_FINALIZE,
  MIN_HEIGHTMAP_ELEVATION,
  MIN_TILES_PER_FINALIZE,
  clampElevation,
  clampTileCap,
  normaliseFinalizeMode,
  type FinalizeMode,
  type StylePreset,
  type StyleTweaks,
  type UserSettings,
} from "../../providers/styles";

export interface StyleBarProps {
  presets: StylePreset[];
  preset: StylePreset;
  tweaks: StyleTweaks;
  settings: UserSettings;
  globe: boolean;
  disabled?: boolean;
  /**
   * Popover shown on first render. Defaults to none; useful for automation and
   * for tests, which cannot click a button.
   */
  defaultPanel?: Panel;
  onPreset: (id: string) => void;
  onTweaks: (tweaks: StyleTweaks) => void;
  onSettings: (settings: UserSettings) => void;
  onGlobe: (globe: boolean) => void;
}

const DEFAULT_WATER = "#1c4b6e";
const DEFAULT_LAND = "#1b1d23";

type Panel = "none" | "tweaks" | "settings";

export const StyleBar = ({
  presets,
  preset,
  tweaks,
  settings,
  globe,
  disabled,
  defaultPanel,
  onPreset,
  onTweaks,
  onSettings,
  onGlobe,
}: StyleBarProps) => {
  const [panel, setPanel] = useState<Panel>(defaultPanel ?? "none");
  const popRef = useRef<HTMLDivElement | null>(null);

  const [keyDraft, setKeyDraft] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  /** Masks the key by default; the eye button reveals it for verification. */
  const [showKey, setShowKey] = useState(false);
  /** Draft for the Finalize tile cap, seeded from the saved settings. */
  const [tileCapDraft, setTileCapDraft] = useState<string>(
    String(settings.maxTilesPerFinalize ?? DEFAULT_MAX_TILES_PER_FINALIZE)
  );
  /** Draft for the Finalize mode toggle, seeded from the saved settings. */
  const [modeDraft, setModeDraft] = useState<FinalizeMode>(settings.finalizeMode ?? "sequence");
  /** Drafts for the heightmap greyscale window. */
  const [elevMinDraft, setElevMinDraft] = useState<string>(
    String(settings.heightmapMinElevation ?? DEFAULT_HEIGHTMAP_MIN_ELEVATION)
  );
  const [elevMaxDraft, setElevMaxDraft] = useState<string>(
    String(settings.heightmapMaxElevation ?? DEFAULT_HEIGHTMAP_MAX_ELEVATION)
  );

  /** Seed the drafts from saved settings each time the panel opens. */
  useEffect(() => {
    if (panel !== "settings") return;
    setKeyDraft(settings.maptilerKey ?? "");
    setUrlDraft(settings.customStyleUrl ?? "");
    setTileCapDraft(String(settings.maxTilesPerFinalize ?? DEFAULT_MAX_TILES_PER_FINALIZE));
    setModeDraft(settings.finalizeMode ?? "sequence");
    setElevMinDraft(String(settings.heightmapMinElevation ?? DEFAULT_HEIGHTMAP_MIN_ELEVATION));
    setElevMaxDraft(String(settings.heightmapMaxElevation ?? DEFAULT_HEIGHTMAP_MAX_ELEVATION));
  }, [panel, settings]);

  useEffect(() => {
    if (panel === "none") return;
    const onDown = (event: MouseEvent): void => {
      if (popRef.current && !popRef.current.contains(event.target as Node)) setPanel("none");
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [panel]);

  const labelsOn = tweaks.showLabels;
  const waterOn = tweaks.waterColor !== null;
  const landOn = tweaks.landColor !== null;
  const hasKey = settings.maptilerKey !== null;

  const saveSettings = (): void => {
    onSettings({
      maptilerKey: keyDraft.trim() ? keyDraft.trim() : null,
      customStyleUrl: urlDraft.trim() ? urlDraft.trim() : null,
      // Clamped on save, so an empty/absurd input can never reach the planner.
      maxTilesPerFinalize: clampTileCap(tileCapDraft),
      heightmapMinElevation: clampElevation(elevMinDraft, DEFAULT_HEIGHTMAP_MIN_ELEVATION),
      heightmapMaxElevation: clampElevation(elevMaxDraft, DEFAULT_HEIGHTMAP_MAX_ELEVATION),
      finalizeMode: normaliseFinalizeMode(modeDraft),
    });
    setPanel("none");
  };

  const clearSettings = (): void => {
    setKeyDraft("");
    setUrlDraft("");
    setTileCapDraft(String(DEFAULT_MAX_TILES_PER_FINALIZE));
    setModeDraft(DEFAULT_FINALIZE_MODE);
    setElevMinDraft(String(DEFAULT_HEIGHTMAP_MIN_ELEVATION));
    setElevMaxDraft(String(DEFAULT_HEIGHTMAP_MAX_ELEVATION));
    onSettings({
      maptilerKey: null,
      customStyleUrl: null,
      maxTilesPerFinalize: DEFAULT_MAX_TILES_PER_FINALIZE,
      heightmapMinElevation: DEFAULT_HEIGHTMAP_MIN_ELEVATION,
      heightmapMaxElevation: DEFAULT_HEIGHTMAP_MAX_ELEVATION,
      finalizeMode: DEFAULT_FINALIZE_MODE,
    });
  };

  return (
    <div className="ml-stylebar">
      <select
        className="ml-select"
        value={preset.id}
        disabled={disabled}
        onChange={(event) => onPreset(event.target.value)}
        title="Map style"
      >
        {presets.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </select>

      <div className="ml-stylebar-right">
        <button
          className={`ml-btn ml-btn-mini${globe ? " ml-btn-on" : ""}`}
          onClick={() => onGlobe(!globe)}
          disabled={disabled}
          title={globe ? "Switch to flat Mercator" : "Switch to 3D globe"}
        >
          {globe ? "Globe" : "Flat"}
        </button>

        <button
          className={`ml-btn ml-btn-mini${panel === "tweaks" ? " ml-btn-on" : ""}`}
          onClick={() => setPanel(panel === "tweaks" ? "none" : "tweaks")}
          disabled={disabled}
          title="Style tweaks"
        >
          Tweaks
        </button>

        <button
          className={`ml-btn ml-btn-mini${panel === "settings" ? " ml-btn-on" : ""}${
            hasKey || settings.customStyleUrl ? " ml-btn-dot" : ""
          }`}
          onClick={() => setPanel(panel === "settings" ? "none" : "settings")}
          title="Settings — MapTiler key / custom style URL"
          aria-label="Settings"
        >
          ⚙
        </button>
      </div>

      {panel === "tweaks" ? (
        <div className="ml-popover" ref={popRef}>
          <label className="ml-row">
            <input
              type="checkbox"
              checked={labelsOn}
              onChange={(event) => onTweaks({ ...tweaks, showLabels: event.target.checked })}
            />
            <span>Labels</span>
          </label>

          <div className="ml-row">
            <span>Water</span>
            <input
              type="color"
              value={tweaks.waterColor ?? DEFAULT_WATER}
              onChange={(event) => onTweaks({ ...tweaks, waterColor: event.target.value })}
              disabled={!waterOn && !tweaks.waterColor}
              title={waterOn ? "Water colour" : "Enable water override"}
            />
            <button
              className="ml-btn ml-btn-mini"
              onClick={() =>
                onTweaks({ ...tweaks, waterColor: waterOn ? null : DEFAULT_WATER })
              }
            >
              {waterOn ? "Reset" : "Override"}
            </button>
          </div>

          <div className="ml-row">
            <span>Land</span>
            <input
              type="color"
              value={tweaks.landColor ?? DEFAULT_LAND}
              onChange={(event) => onTweaks({ ...tweaks, landColor: event.target.value })}
              disabled={!landOn && !tweaks.landColor}
              title={landOn ? "Land colour" : "Enable land override"}
            />
            <button
              className="ml-btn ml-btn-mini"
              onClick={() => onTweaks({ ...tweaks, landColor: landOn ? null : DEFAULT_LAND })}
            >
              {landOn ? "Reset" : "Override"}
            </button>
          </div>

          <button
            className="ml-btn ml-btn-mini ml-popover-reset"
            onClick={() => onTweaks({ ...DEFAULT_TWEAKS })}
          >
            Reset all
          </button>
        </div>
      ) : null}

      {panel === "settings" ? (
        <div className="ml-popover ml-settings" ref={popRef}>
          <div className="ml-field">
            <span className="ml-field-label">Finalize Mode</span>
            <div className="ml-mode-toggle" role="radiogroup" aria-label="Finalize Mode">
              <button
                type="button"
                role="radio"
                aria-checked={modeDraft === "sequence"}
                className={`ml-mode-option${modeDraft === "sequence" ? " ml-mode-on" : ""}`}
                onClick={() => setModeDraft("sequence")}
                title="Bake the whole move into one PNG sequence layer"
              >
                <span className="ml-mode-title">PNG Sequence (1 Layer)</span>
                <span className="ml-mode-note">
                  Fast scrubbing, lowest AE RAM (recommended)
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={modeDraft === "tiles"}
                className={`ml-mode-option${modeDraft === "tiles" ? " ml-mode-on" : ""}`}
                onClick={() => setModeDraft("tiles")}
                title="Keep the re-renderable 3D tile pyramid"
              >
                <span className="ml-mode-title">3D Tile Layers (Legacy)</span>
                <span className="ml-mode-note">
                  Individual 3D tile layers parented to MapPivot
                </span>
              </button>
            </div>
          </div>
          <p className="ml-hint">
            PNG Sequence renders one image per frame into a single layer: flat memory and no
            per-layer expressions, so long moves scrub instantly. 3D Tile Layers stay re-renderable
            but cost one layer per tile — the cap below only applies to them.
          </p>

          <label className="ml-field">
            <span className="ml-field-label">MapTiler API key</span>
            <div className="ml-field-with-action">
              <input
                className="ml-input-text"
                type={showKey ? "text" : "password"}
                value={keyDraft}
                placeholder="paste your free MapTiler key"
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setKeyDraft(event.target.value)}
              />
              <button
                className="ml-btn ml-btn-mini"
                onClick={() => setShowKey(!showKey)}
                title={showKey ? "Hide the key" : "Show the key"}
                aria-label={showKey ? "Hide API key" : "Show API key"}
              >
                {showKey ? "Hide" : "Show"}
              </button>
            </div>
          </label>
          <p className="ml-hint">
            Adds Dataviz Dark / Light, Hybrid and Backdrop to the style list. Stored locally in
            this panel — never in the project file. Free keys: maptiler.com.
          </p>

          <label className="ml-field">
            <span className="ml-field-label">Custom style JSON URL</span>
            <input
              className="ml-input-text"
              type="text"
              value={urlDraft}
              placeholder="https://…/style.json"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setUrlDraft(event.target.value)}
            />
          </label>
          <p className="ml-hint">
            Any MapLibre style JSON. It must be reachable without a login, since the panel just
            hands the URL to MapLibre.
          </p>

          <label className="ml-field">
            <span className="ml-field-label">Max tiles per finalize</span>
            <div className="ml-field-with-action">
              <input
                className="ml-input-num ml-input-cap"
                type="number"
                min={MIN_TILES_PER_FINALIZE}
                max={MAX_TILES_PER_FINALIZE}
                step={100}
                value={tileCapDraft}
                onChange={(event) => setTileCapDraft(event.target.value)}
                title="Upper bound on the tiles one Finalize run may plan for"
              />
              <button
                className="ml-btn ml-btn-mini"
                onClick={() => setTileCapDraft(String(DEFAULT_MAX_TILES_PER_FINALIZE))}
                title={`Reset to the default (${DEFAULT_MAX_TILES_PER_FINALIZE})`}
              >
                Default
              </button>
            </div>
          </label>
          <p className="ml-hint">
            {MIN_TILES_PER_FINALIZE}–{MAX_TILES_PER_FINALIZE}, default {DEFAULT_MAX_TILES_PER_FINALIZE}.
            Long cross-continent moves (e.g. Chandigarh → Brampton) need well over a thousand; lower
            it to keep a finalize small and quick.
          </p>

          <label className="ml-field">
            <span className="ml-field-label">Heightmap elevation range (m)</span>
            <div className="ml-field-with-action">
              <input
                className="ml-input-num ml-input-cap"
                type="number"
                min={MIN_HEIGHTMAP_ELEVATION}
                max={MAX_HEIGHTMAP_ELEVATION}
                step={50}
                value={elevMinDraft}
                onChange={(event) => setElevMinDraft(event.target.value)}
                title="Elevation that maps to black (sea level by default)"
              />
              <span className="ml-dim">to</span>
              <input
                className="ml-input-num ml-input-cap"
                type="number"
                min={MIN_HEIGHTMAP_ELEVATION}
                max={MAX_HEIGHTMAP_ELEVATION}
                step={100}
                value={elevMaxDraft}
                onChange={(event) => setElevMaxDraft(event.target.value)}
                title="Elevation that maps to white (peaks above it clip)"
              />
            </div>
          </label>
          <p className="ml-hint">
            Heightmap tiles map {DEFAULT_HEIGHTMAP_MIN_ELEVATION} m to black and {DEFAULT_HEIGHTMAP_MAX_ELEVATION} m to white.
            Narrow the window for a more dramatic Displacement Map.
          </p>
          <div className="ml-settings-actions">
            <button className="ml-btn ml-btn-mini ml-btn-accent" onClick={saveSettings}>
              Save
            </button>
            <button className="ml-btn ml-btn-mini" onClick={clearSettings}>
              Clear
            </button>
            <button className="ml-btn ml-btn-mini" onClick={() => setPanel("none")}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
};
