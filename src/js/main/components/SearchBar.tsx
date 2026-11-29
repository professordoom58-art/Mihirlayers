/**
 * SearchBar — free place search (Photon, Nominatim fallback).
 *
 * Picking a result flies the preview map there; the selected result also gets
 * quick actions for drawing its boundary or dropping a snapped label.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { searchPlaces, type GeoSearchResult } from "../../providers/geocoder";
import type { LabelTemplate } from "../../core/types";
import { ShapeStyleBar, type ShapeStyle } from "./ShapeStyleBar";

export interface SearchBarProps {
  disabled?: boolean;
  busy?: boolean;
  /** Border style collected by the Shape Style strip, applied by Draw Border. */
  shapeStyle: ShapeStyle;
  onShapeStyle: (style: ShapeStyle) => void;
  onPick: (result: GeoSearchResult) => void;
  onDrawBorder: (result: GeoSearchResult) => void;
  onAddLabel: (result: GeoSearchResult, template: LabelTemplate) => void;
}

/** The four native callout templates, in dropdown order. */
const LABEL_TEMPLATES: Array<{ id: LabelTemplate; label: string; hint: string }> = [
  { id: "minimal", label: "Minimal", hint: "Crisp text plus a pin dot" },
  { id: "pill", label: "Pill Box", hint: "Auto-sizing rounded plate behind the text" },
  {
    id: "leader",
    label: "Leader Callout",
    hint: "Pin dot, 45° leader line with a reveal, text above the elbow",
  },
  { id: "badge", label: "Editorial Badge", hint: "Tracked caps, accent bar and dark plate" },
];

const kindIcon = (kind: string): string => {
  switch (kind) {
    case "country":
      return "🌍";
    case "state":
    case "region":
      return "🗺️";
    case "city":
    case "town":
    case "village":
      return "🏙️";
    case "street":
    case "house":
      return "📍";
    default:
      return "•";
  }
};

export const SearchBar = ({
  disabled,
  busy,
  shapeStyle,
  onShapeStyle,
  onPick,
  onDrawBorder,
  onAddLabel,
}: SearchBarProps) => {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<GeoSearchResult[]>([]);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<GeoSearchResult | null>(null);
  /** Which native callout template Add Label builds. */
  const [labelTemplate, setLabelTemplate] = useState<LabelTemplate>("minimal");

  const debounce = useRef<number | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      if (debounce.current !== null) window.clearTimeout(debounce.current);
      abort.current?.abort();
    };
  }, []);

  const runSearch = useCallback(async (text: string) => {
    if (text.trim().length < 2) {
      setResults([]);
      setOpen(false);
      return;
    }

    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;

    setSearching(true);
    setError(null);
    try {
      const found = await searchPlaces(text, { limit: 6, signal: controller.signal });
      setResults(found);
      setOpen(true);
      if (found.length === 0) setError("No places found");
    } catch (issue) {
      if ((issue as { name?: string })?.name !== "AbortError") {
        setError(issue instanceof Error ? issue.message : String(issue));
        setResults([]);
        setOpen(true);
      }
    } finally {
      setSearching(false);
    }
  }, []);

  const onChange = (value: string): void => {
    setQuery(value);
    setSelected(null);

    if (debounce.current !== null) window.clearTimeout(debounce.current);
    debounce.current = window.setTimeout(() => {
      void runSearch(value);
    }, 350);
  };

  const pick = (result: GeoSearchResult): void => {
    setSelected(result);
    setOpen(false);
    setQuery(result.label);
    onPick(result);
  };

  const clear = (): void => {
    setQuery("");
    setResults([]);
    setSelected(null);
    setOpen(false);
    setError(null);
  };

  return (
    <div className="ml-search">
      <div className="ml-search-row">
        <input
          className="ml-input"
          type="text"
          value={query}
          placeholder="Search city, country, landmark…"
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onFocus={() => {
            if (results.length > 0) setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setOpen(false);
            if (event.key === "Enter") void runSearch(query);
          }}
        />
        {searching ? <span className="ml-spinner" aria-label="searching" /> : null}
        {query ? (
          <button className="ml-icon-btn" onClick={clear} title="Clear">
            ×
          </button>
        ) : null}
        <select
          className="ml-select ml-select-mini"
          value={labelTemplate}
          disabled={busy}
          title="Callout template for Add Label"
          onChange={(event) => setLabelTemplate(event.target.value as LabelTemplate)}
        >
          {LABEL_TEMPLATES.map((item) => (
            <option key={item.id} value={item.id} title={item.hint}>
              {item.label}
            </option>
          ))}
        </select>
      </div>

      {open && (results.length > 0 || error) ? (
        <ul className="ml-results">
          {error ? <li className="ml-result-error">{error}</li> : null}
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

      {selected ? (
        <div className="ml-search-actions">
          <span className="ml-search-selected" title={selected.label}>
            {kindIcon(selected.kind)} {selected.name}
          </span>
          <button
            className="ml-btn ml-btn-mini"
            disabled={busy}
            onClick={() => onDrawBorder(selected)}
            title="Draw this place's boundary as AE shape layers"
          >
            Draw Border
          </button>
          <button
            className="ml-btn ml-btn-mini"
            disabled={busy}
            onClick={() => onAddLabel(selected, labelTemplate)}
            title="Add a label snapped to this coordinate"
          >
            Add Label
          </button>
          <ShapeStyleBar style={shapeStyle} disabled={disabled} onChange={onShapeStyle} />
        </div>
      ) : null}
    </div>
  );
};
