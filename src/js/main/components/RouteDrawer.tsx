/**
 * RouteDrawer — the A → B route / flight-line generator.
 *
 * Two endpoints, two modes:
 *  - Flight Arc (Great Circle): computed locally, always available, crosses
 *    oceans happily.
 *  - Road Route (OSRM): real driving geometry, straight from the public OSRM
 *    demo server.
 *
 * The stroke look is shared with the border tool through `ShapeStyleBar`, and the
 * reveal animation is a Trim Paths End key pair written by the host. When
 * "Auto-orienting icon null" is on, the host also adds a null that rides the
 * reveal and points along the path, so parenting an airplane/car graphic to it
 * is a one-drag job.
 */

import { useEffect, useRef, useState } from "react";

import { searchPlaces, type GeoSearchResult } from "../../providers/geocoder";
import type { RouteMode } from "../../providers/routing";
import { ShapeStyleBar, type ShapeStyle } from "./ShapeStyleBar";

export interface RouteRequest {
  from: { name: string; lng: number; lat: number };
  to: { name: string; lng: number; lat: number };
  mode: RouteMode;
  animateSeconds: number;
  addIconNull: boolean;
}

export interface RouteDrawerProps {
  busy: boolean;
  shapeStyle: ShapeStyle;
  onShapeStyle: (style: ShapeStyle) => void;
  onDraw: (request: RouteRequest) => void;
  onClose: () => void;
}

const DEFAULT_ANIMATE_SECONDS = 2.5;

const kindIcon = (kind: string): string => {
  if (kind === "country") return "🌍";
  if (kind === "state" || kind === "region") return "🗺️";
  if (kind === "city" || kind === "town" || kind === "village") return "🏙️";
  return "•";
};

interface PlaceFieldProps {
  label: string;
  value: GeoSearchResult | null;
  disabled?: boolean;
  onChange: (result: GeoSearchResult | null) => void;
}

/** Compact search field with its own debounce + result list. */
const PlaceField = ({ label, value, disabled, onChange }: PlaceFieldProps) => {
  const [query, setQuery] = useState(value ? value.label : "");
  const [results, setResults] = useState<GeoSearchResult[]>([]);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);

  const debounce = useRef<number | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      if (debounce.current !== null) window.clearTimeout(debounce.current);
      abort.current?.abort();
    },
    []
  );

  // Keep the text in sync when the parent swaps A and B.
  useEffect(() => {
    setQuery(value ? value.label : "");
  }, [value]);

  const runSearch = (text: string): void => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setSearching(true);

    void searchPlaces(text, { limit: 5, signal: controller.signal })
      .then((found) => {
        setResults(found);
        setOpen(true);
      })
      .catch(() => {
        setResults([]);
      })
      .finally(() => setSearching(false));
  };

  const onText = (text: string): void => {
    setQuery(text);
    onChange(null);
    if (debounce.current !== null) window.clearTimeout(debounce.current);
    if (text.trim().length < 2) {
      setResults([]);
      setOpen(false);
      return;
    }
    debounce.current = window.setTimeout(() => runSearch(text), 350);
  };

  const pick = (result: GeoSearchResult): void => {
    onChange(result);
    setQuery(result.label);
    setOpen(false);
    setResults([]);
  };

  return (
    <div className="ml-place">
      <span className="ml-place-tag">{label}</span>
      <input
        className="ml-input"
        type="text"
        value={query}
        placeholder={label === "A" ? "Origin — city, country…" : "Destination — city, country…"}
        disabled={disabled}
        onChange={(event) => onText(event.target.value)}
        onFocus={() => {
          if (results.length > 0) setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") setOpen(false);
          if (event.key === "Enter") runSearch(query);
        }}
      />
      {searching ? <span className="ml-spinner" aria-label="searching" /> : null}
      {open && results.length > 0 ? (
        <ul className="ml-results ml-results-compact">
          {results.map((result) => (
            <li key={result.id}>
              <button className="ml-result" onClick={() => pick(result)} title={result.label}>
                <span className="ml-result-icon">{kindIcon(result.kind)}</span>
                <span className="ml-result-text">
                  <strong>{result.name}</strong>
                  <span className="ml-dim">{result.label}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
};

export const RouteDrawer = ({
  busy,
  shapeStyle,
  onShapeStyle,
  onDraw,
  onClose,
}: RouteDrawerProps) => {
  const [from, setFrom] = useState<GeoSearchResult | null>(null);
  const [to, setTo] = useState<GeoSearchResult | null>(null);
  const [mode, setMode] = useState<RouteMode>("arc");
  const [animate, setAnimate] = useState(DEFAULT_ANIMATE_SECONDS);
  const [addIconNull, setAddIconNull] = useState(true);

  const swap = (): void => {
    setFrom(to);
    setTo(from);
  };

  const ready = from !== null && to !== null && !busy;

  const draw = (): void => {
    if (!from || !to) return;
    onDraw({
      from: { name: from.name, lng: from.lng, lat: from.lat },
      to: { name: to.name, lng: to.lng, lat: to.lat },
      mode,
      animateSeconds: animate,
      addIconNull,
    });
  };

  return (
    <div className="ml-route">
      <div className="ml-route-head">
        <strong>Route</strong>
        <span className="ml-dim">
          {mode === "arc" ? "great-circle arc" : "OSRM driving route"}
        </span>
        <button className="ml-icon-btn" onClick={onClose} title="Close the route drawer">
          ×
        </button>
      </div>

      <div className="ml-route-row">
        <PlaceField label="A" value={from} disabled={busy} onChange={setFrom} />
        <button
          className="ml-btn ml-btn-mini ml-route-swap"
          onClick={swap}
          title="Swap origin and destination"
          disabled={busy || (!from && !to)}
        >
          ⇅
        </button>
        <PlaceField label="B" value={to} disabled={busy} onChange={setTo} />
      </div>

      <div className="ml-route-row ml-route-options">
        <div className="ml-mode-toggle">
          <button
            className={`ml-btn ml-btn-mini${mode === "arc" ? " ml-btn-on" : ""}`}
            onClick={() => setMode("arc")}
            disabled={busy}
            title="Great-circle flight arc (works across oceans)"
          >
            Flight Arc
          </button>
          <button
            className={`ml-btn ml-btn-mini${mode === "road" ? " ml-btn-on" : ""}`}
            onClick={() => setMode("road")}
            disabled={busy}
            title="Real driving route from the public OSRM server"
          >
            Road Route
          </button>
        </div>

        <label className="ml-row ml-row-inline" title="Trim Paths End 0% → 100% with Easy Ease">
          <span>Reveal</span>
          <input
            className="ml-input-num"
            type="number"
            min={0}
            max={60}
            step={0.5}
            value={animate}
            disabled={busy}
            onChange={(event) => {
              const parsed = Number(event.target.value);
              setAnimate(isFinite(parsed) ? Math.min(60, Math.max(0, parsed)) : 0);
            }}
          />
          <span className="ml-dim">s</span>
        </label>

        <label className="ml-row ml-row-inline" title="Null that rides the reveal and points along the route">
          <input
            type="checkbox"
            checked={addIconNull}
            disabled={busy}
            onChange={(event) => setAddIconNull(event.target.checked)}
          />
          <span>Icon null</span>
        </label>
      </div>

      <div className="ml-route-row ml-route-actions">
        <ShapeStyleBar
          style={shapeStyle}
          disabled={busy}
          // Opens inwards from the panel's left edge; a right-aligned popover
          // here is clipped by the drawer.
          align="left"
          onChange={onShapeStyle}
        />
        <button
          className="ml-btn ml-btn-accent ml-route-draw"
          onClick={draw}
          disabled={!ready}
          title={
            ready
              ? `Draw the ${mode === "arc" ? "flight arc" : "road route"} ${
                  animate > 0 ? `with a ${animate}s reveal` : "(no reveal animation)"
                }`
              : "Pick both an origin and a destination first"
          }
        >
          Draw Route
        </button>
      </div>
      <p className="ml-hint">
        Stroke colour, width and dashes come from the Style strip. The icon null is unparented:
        parent an airplane/car layer to it and it follows the reveal, pointing along the path.
      </p>
    </div>
  );
};
