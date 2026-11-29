/**
 * App — Mihirlayers panel.
 *
 * The preview map is the authoring surface: whatever sits inside the 16:9 frame
 * is what the After Effects mapcomp will show. Because the preview is smaller
 * than the comp, the comp zoom is offset by `log2(compWidth / frameWidth)`, so
 * framing and keyframes stay pixel-accurate in both humours.
 *
 * Pipeline: New Mapcomp → (Keyframe | Sync from AE) → Finalize.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Map as MapLibreMap, NavigationControl, type StyleSpecification } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

import { evalTS } from "../lib/utils/bolt";
import { fs } from "../lib/cep/node";
import { geojsonBounds, parseGeoJson } from "../core/geo";
import {
  ensureLocalProxy,
  proxyTransformRequest,
  setLocalProxyErrorHandler,
} from "../core/localProxy";
import { getVisibleTiles, normalizeView } from "../core/projection";
import type {
  ActiveMapcomp,
  AddTilesResult,
  AnalyseResult,
  DrawResult,
  FrameSample,
  GeojsonLike,
  LabelResult,
  MapcompInfo,
  MapView,
  RouteResult,
  SequenceImportResult,
  TileLayerSpec,
  HeightmapResult,
  LabelTemplate,
  ViewSample,
  VisibleTile,
} from "../core/types";
import {
  configureMapLibreWorker,
  defaultTileCacheDir,
  disposePool,
  getMapLibreVersion,
  isAbortError,
  renderTilesToCache,
  type StyleSource,
} from "../core/tileRenderer";
import { renderHeightmapTilesToCache } from "../core/heightmapRenderer";
import { renderMapSequence } from "../core/sequenceRenderer";
import { TERRARIUM_MAX_ZOOM } from "../core/terrarium";

// Must run exactly once, before any MapLibre map (preview or offscreen tile
// renderer) is constructed, or every map fails to spawn its workers.
configureMapLibreWorker();
import {
  DEFAULT_MAX_TILES_PER_FINALIZE,
  DEFAULT_STYLE_PRESET_ID,
  DEFAULT_TWEAKS,
  MAX_TILES_PER_FINALIZE,
  availablePresets,
  clampTileCap,
  getStylePreset,
  heightmapRange,
  loadStyle,
  loadUserSettings,
  saveUserSettings,
  type StylePreset,
  type StyleTweaks,
  type UserSettings,
} from "../providers/styles";
import { fetchBoundaryGeoJson, type GeoSearchResult } from "../providers/geocoder";
import {
  NoRoadRouteError,
  buildRoute,
} from "../providers/routing";
import { DEFAULT_VERTEX_BUDGET, geojsonVertexCount, simplifyGeoJson } from "../core/geo";
import { fitFrame, frameZoomOffset } from "./frameFit";
import { SearchBar } from "./components/SearchBar";
import { RouteDrawer, type RouteRequest } from "./components/RouteDrawer";
import {
  CompPresetPopover,
  DEFAULT_COMP_SETTINGS,
  describeCompSettings,
  type CompSettings,
} from "./components/CompPresetPopover";
import {
  DEFAULT_SHAPE_STYLE,
  hexToRgb,
  type ShapeStyle,
} from "./components/ShapeStyleBar";
import { StyleBar } from "./components/StyleBar";
import "./main.scss";

// Start the CEP loopback proxy as early as possible, so the very first style
// request never goes through CEF's own fetch stack. Resolves to null (and does
// nothing) in a plain browser.
void ensureLocalProxy();

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const SAMPLE_STEP_FRAMES = 3;
/**
 * Absolute ceiling for one Finalize run (`getVisibleTiles` refuses more anyway).
 *
 * The *effective* cap comes from the user's settings — `DEFAULT_MAX_TILES_PER_FINALIZE`
 * is 1200, because a long cross-continent move (Chandigarh → Brampton) plans
 * well over the old 400-tile wall and used to dead-end at finalize.
 */
const MAX_TILES_HARD_LIMIT = MAX_TILES_PER_FINALIZE;
const MAX_TILE_ZOOM = 16;

/** Preview-only vertical exaggeration for the Terrarium DEM. */
const TERRAIN_EXAGGERATION = 1.25;

const INITIAL_VIEW = { lng: 11.4, lat: 48.1, zoom: 5.5, bearing: 0, pitch: 0 };

type Busy = "idle" | "creating" | "keyframe" | "finalize" | "geo" | "heightmap";

const errorText = (error: unknown): string => {
  if (!error) return "Unknown error";
  if (typeof error === "string") return error;
  const maybe = error as { message?: string };
  return maybe.message ?? String(error);
};

/**
 * A planned tile plus the composition-time window in which the camera needs it.
 */
type PlannedTile = VisibleTile & { firstVisibleTime: number; lastVisibleTime: number };

/**
 * Union of every tile required by every sampled camera view, each carrying the
 * first/last sample time it was needed at.
 *
 * Those times become the tile layers' in/out points, so After Effects skips the
 * other few hundred tiles instead of re-evaluating all of their opacity
 * expressions on every frame.
 *
 * `maxTileZoom` caps the zoom the plan may use. Visual tiles can go to z16, but
 * Terrarium elevation data stops at z15: planning a heightmap at z16 would fetch
 * z15 pixels at z16 indices, which is the wrong place on Earth.
 */
const planTiles = (
  samples: ViewSample[],
  width: number,
  height: number,
  maxTiles: number = DEFAULT_MAX_TILES_PER_FINALIZE,
  maxTileZoom: number = MAX_TILE_ZOOM
): PlannedTile[] => {
  const byKey = new Map<string, PlannedTile>();
  const budget = Math.min(Math.max(1, maxTiles), MAX_TILES_HARD_LIMIT);
  const zoomLimit = Math.max(0, Math.min(MAX_TILE_ZOOM, Math.round(maxTileZoom)));

  for (const sample of samples) {
    const tileZoom = Math.min(zoomLimit, Math.round(sample.zoom));
    const tiles = getVisibleTiles(normalizeView(sample), width, height, {
      tileZoom,
      padTiles: 1,
      maxTiles: budget,
    });
    for (const tile of tiles) {
      // Keyed by the *un-wrapped* index: the same PNG can legitimately appear at
      // two places across the antimeridian, and both placements are needed.
      const key = tile.z + "/" + tile.worldTileX + "/" + tile.y;
      const existing = byKey.get(key);

      if (!existing) {
        byKey.set(key, {
          ...tile,
          firstVisibleTime: sample.time,
          lastVisibleTime: sample.time,
        });
        continue;
      }

      if (sample.time < existing.firstVisibleTime) existing.firstVisibleTime = sample.time;
      if (sample.time > existing.lastVisibleTime) existing.lastVisibleTime = sample.time;
    }
  }

  return Array.from(byKey.values());
};

/** Human-readable text for anything MapLibre throws at us. */
const describeMapError = (event: unknown): string => {
  const asRecord = event as { error?: { message?: unknown }; message?: unknown } | null;
  const fromError = asRecord?.error?.message;
  if (typeof fromError === "string" && fromError.length > 0) return fromError;

  const fromMessage = asRecord?.message;
  if (typeof fromMessage === "string" && fromMessage.length > 0) return fromMessage;

  // MapLibre also emits { type, sourceId, tile } shapes for tile failures.
  const tile = (event as { tile?: { tileID?: { canonical?: { z: number; x: number; y: number } } } })
    ?.tile?.tileID?.canonical;
  if (tile) return `tile ${tile.z}/${tile.x}/${tile.y} failed to load`;

  return String(event ?? "unknown MapLibre error");
};

const MAX_VISIBLE_MAP_ERRORS = 3;

/**
 * Thrown when a host call fails because the comp it refers to is gone (the user
 * deleted it in AE). Recovery has already been attempted and the status bar
 * explains what to do, so callers just stop instead of reporting a second error.
 */
class StaleCompError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleCompError";
  }
}

/** Host message is `Mihirlayers: composition 16 does not exist`. */
const isStaleCompError = (error: unknown): boolean =>
  /composition\s+\d+\s+does not exist/i.test(errorText(error));

const pickGeoJsonFile = (): string | null => {
  const dialog = window.cep?.fs?.showOpenDialogEx ?? window.cep?.fs?.showOpenDialog;
  if (!dialog) return null;
  const result = dialog(
    false,
    false,
    "Import GeoJSON",
    "",
    ["geojson", "json"]
  ) as { err?: number; data?: string[] };
  if (!result || result.err !== 0 || !result.data || result.data.length === 0) return null;
  return decodeURIComponent(result.data[0].replace("file://", ""));
};

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

export const App = () => {
  const mapContainer = useRef<HTMLDivElement | null>(null);
  /** The map viewport (`.ml-stage`): the box the dashed viewfinder must fit in. */
  const stageRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [mapReady, setMapReady] = useState(false);
  const [mapErrors, setMapErrors] = useState<string[]>([]);
  const [view, setView] = useState<MapView>({
    lat: INITIAL_VIEW.lat,
    lng: INITIAL_VIEW.lng,
    zoom: INITIAL_VIEW.zoom,
    bearing: 0,
    pitch: 0,
  });
  /**
   * Measured size of the map viewport.
   *
   * The viewfinder is sized from this in TypeScript (never in CSS) because AE's
   * CEF Chromium build does not reliably support `cqw`/`cqh` container-query
   * units: there, the frame collapsed to a 0×0 dot and `frameWidth` measured 0,
   * which also made the preview/comp zoom offset collapse to the same value.
   */
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  const [preset, setPreset] = useState<StylePreset>(() => getStylePreset(DEFAULT_STYLE_PRESET_ID));
  const [tweaks, setTweaks] = useState<StyleTweaks>({ ...DEFAULT_TWEAKS });
  const [settings, setSettings] = useState<UserSettings>(() => loadUserSettings());
  /** Effective Finalize tile cap: the user's setting, clamped to the hard range. */
  const tileCap = useMemo(
    () => clampTileCap(settings.maxTilesPerFinalize),
    [settings.maxTilesPerFinalize]
  );
  const [globe, setGlobe] = useState(false);

  /** Built-ins + MapTiler (when a key is saved) + custom style URL. */
  const presets = useMemo(() => availablePresets(settings), [settings]);
  const [styleSource, setStyleSource] = useState<{ source: StyleSource; id: string } | null>(null);

  const [comp, setComp] = useState<MapcompInfo | null>(null);
  /** Size/fps/duration for the next mapcomp (and the dashed preview frame). */
  const [compSettings, setCompSettings] = useState<CompSettings>({ ...DEFAULT_COMP_SETTINGS });
  const [compPopoverOpen, setCompPopoverOpen] = useState(false);
  const [routeOpen, setRouteOpen] = useState(false);
  const [keyframes, setKeyframes] = useState(0);
  /** Border style chosen in the Shape Style strip, applied by Draw Border. */
  const [shapeStyle, setShapeStyle] = useState<ShapeStyle>({ ...DEFAULT_SHAPE_STYLE });
  const [busy, setBusy] = useState<Busy>("idle");
  const [status, setStatus] = useState("Frame the map inside the dashed frame, then create a mapcomp.");
  /**
   * Progress for whichever renderer is running. Neither a tile nor a frame path
   * is shown in the UI, so the bar only needs the two counters — that keeps the
   * sequence and the tile pipeline on one code path.
   */
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const fallbackCacheDir = useMemo(() => defaultTileCacheDir(), []);

  /**
   * The comp size the dashed frame stands for: the live mapcomp once one exists,
   * otherwise whatever the preset popover currently selects.
   */
  const frameSize = useMemo(
    () => ({
      width: comp ? comp.width : compSettings.width,
      height: comp ? comp.height : compSettings.height,
    }),
    [comp, compSettings.width, compSettings.height]
  );

  /**
   * Exact pixel size of the dashed viewfinder for the active aspect ratio.
   *
   * Computed in TypeScript (frameFit.ts), not with `cqw`/`cqh`: AE's CEF
   * Chromium collapses those units, which made the frame a 0×0 dot.
   *
   * @returns null until the stage has been measured (the frame is hidden then,
   *          instead of flashing a wrong-size box on the first paint).
   */
  const framePixels = useMemo(
    () => fitFrame(stageSize, frameSize.width, frameSize.height),
    [frameSize.height, frameSize.width, stageSize]
  );

  /** Width of the rendered viewfinder; 0 while the stage is still unmeasured. */
  const frameWidth = framePixels ? framePixels.width : 0;

  /** comp px per preview px, so the frame shows exactly the comp's extent. */
  const zoomOffset = useMemo(
    () => frameZoomOffset(frameWidth, frameSize.width),
    [frameSize.width, frameWidth]
  );

  /* -- preview map --------------------------------------------------------- */

  /** Adds one message to the on-screen error strip (deduped, newest last). */
  const pushMapError = useCallback((message: string) => {
    setMapErrors((previous) =>
      previous[previous.length - 1] === message
        ? previous
        : [...previous, message].slice(-MAX_VISIBLE_MAP_ERRORS)
    );
  }, []);

  /* -- network errors from the loopback proxy ------------------------------ */

  useEffect(() => {
    setLocalProxyErrorHandler((message) => {
      pushMapError(`Network: ${message}`);
      setStatus(`Network error: ${message}`);
    });
    return () => setLocalProxyErrorHandler(null);
  }, [pushMapError]);

  useEffect(() => {
    const container = mapContainer.current;
    if (!container) return;

    let map: MapLibreMap | null = null;
    let cancelled = false;

    const start = async (): Promise<void> => {
      // Wait for the loopback proxy (CEP only) so the *first* style request is
      // already routed around CEF's TLS stack. In a browser this is a no-op.
      await ensureLocalProxy();
      if (cancelled || !mapContainer.current) return;

      map = new MapLibreMap({
        container,
        style: getStylePreset(DEFAULT_STYLE_PRESET_ID).url,
        center: [INITIAL_VIEW.lng, INITIAL_VIEW.lat],
        zoom: INITIAL_VIEW.zoom,
        bearing: INITIAL_VIEW.bearing,
        pitch: INITIAL_VIEW.pitch,
        attributionControl: { compact: true },
        maxPitch: 85,
        transformRequest: proxyTransformRequest,
      });

      map.addControl(new NavigationControl({ visualizePitch: true }), "top-right");

      const syncView = (): void => {
        const center = map!.getCenter();
        setView({
          lat: center.lat,
          lng: center.lng,
          zoom: map!.getZoom(),
          bearing: map!.getBearing(),
          pitch: map!.getPitch(),
        });
      };

      /**
       * `load` only fires once a frame has actually been painted, which never
       * happens if the worker or WebGL is broken. `style.load` fires as soon as
       * the style document is parsed, so the UI unlocks either way.
       */
      const onLoad = (): void => {
        setMapReady(true);
        syncView();
      };

      /**
       * Inside After Effects there is no DevTools, so every MapLibre failure
       * (worker SecurityError, WebGL context loss, 4xx tile, bad style) has to
       * land somewhere visible: the status bar plus an error strip.
       */
      const onError = (event: unknown): void => {
        const message = describeMapError(event);
        pushMapError(message);
        setStatus(`Map error: ${message}`);
      };

      map.on("move", syncView);
      map.on("load", onLoad);
      map.on("style.load", onLoad);
      map.on("error", onError);

      mapRef.current = map;
    };

    void start();

    return () => {
      cancelled = true;
      map?.remove();
      map = null;
      mapRef.current = null;
      setMapReady(false);
      disposePool();
    };
  }, [pushMapError]);

  /* -- composition frame size --------------------------------------------- */

  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;

    const measure = (): void => {
      const w = element.clientWidth;
      const h = element.clientHeight;
      setStageSize((previous) => (previous.w === w && previous.h === h ? previous : { w, h }));
    };
    measure();

    // The panel is resizable and the dock/route drawer change the stage height,
    // so the viewfinder has to follow every layout change.
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  /* -- style + projection -------------------------------------------------- */

  useEffect(() => {
    if (!mapReady) return;
    const map = mapRef.current;
    if (!map) return;
    let cancelled = false;

    /**
     * Terrain is applied *after* the new style is live: `setTerrain` needs the
     * `raster-dem` source the elevation style declares. Any other preset clears
     * it so the ground plane stays flat (which is what AE's 3D MapPivot
     * reproduces when the pitch slider is used).
     */
    const applyTerrain = (): void => {
      if (cancelled) return;
      try {
        if (preset.kind === "terrain") {
          map.setTerrain({ source: "terrarium", exaggeration: TERRAIN_EXAGGERATION });
        } else {
          map.setTerrain(null);
        }
      } catch (issue) {
        /* style carries no DEM source; keep the flat preview */
      }
    };

    void (async () => {
      try {
        const loaded = await loadStyle(preset, tweaks);
        if (cancelled) return;
        setStyleSource({ source: loaded.style, id: loaded.styleId });
        map.once("idle", applyTerrain);
        map.setStyle(loaded.style as string | StyleSpecification);
      } catch (issue) {
        if (!cancelled) setStatus(`Style failed: ${errorText(issue)}`);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [preset, tweaks, mapReady]);

  useEffect(() => {
    if (!mapReady) return;
    try {
      mapRef.current?.setProjection({ type: globe ? "globe" : "mercator" });
    } catch (issue) {
      /* projection switch is cosmetic; ignore failures mid-style-load */
    }
  }, [globe, mapReady]);

  /* -- helpers ------------------------------------------------------------- */

  const currentView = useCallback((): MapView | null => {
    const map = mapRef.current;
    if (!map) return null;
    const center = map.getCenter();
    return {
      lat: center.lat,
      lng: center.lng,
      zoom: map.getZoom(),
      bearing: map.getBearing(),
      pitch: map.getPitch(),
    };
  }, []);

  const viewForComp = useCallback(
    (preview: MapView): MapView => ({ ...preview, zoom: preview.zoom + zoomOffset }),
    [zoomOffset]
  );

  const fitPreviewTo = useCallback(
    (bounds: [number, number, number, number]): void => {
      const map = mapRef.current;
      if (!map) return;
      map.fitBounds(
        [
          [bounds[0], bounds[1]],
          [bounds[2], bounds[3]],
        ],
        { padding: 40, duration: 700, maxZoom: 12 }
      );
    },
    []
  );

  const resolveCacheDir = useCallback(async (): Promise<string> => {
    try {
      const dir: string = await evalTS("getProjectCacheDir");
      if (dir && dir.length > 0) return dir;
    } catch (issue) {
      /* fall through to the user-level cache */
    }
    return fallbackCacheDir;
  }, [fallbackCacheDir]);

  /**
   * Saves BYOK settings (MapTiler key / custom style URL), keeps the current
   * selection valid, and reports what changed in the status bar.
   */
  const applySettings = useCallback((next: UserSettings) => {
    saveUserSettings(next);
    setSettings(next);

    // The selected style may no longer exist (key or URL cleared).
    setPreset((current) => {
      const stillAvailable = availablePresets(next).some((item) => item.id === current.id);
      return stillAvailable ? current : getStylePreset(DEFAULT_STYLE_PRESET_ID, next);
    });

    const parts: string[] = [];
    if (next.maptilerKey) parts.push("MapTiler key saved");
    if (next.customStyleUrl) parts.push("custom style URL saved");
    parts.push("tile cap " + clampTileCap(next.maxTilesPerFinalize));
    setStatus(parts.join(" · ") + ".");
  }, []);

  /**
   * The selected comp no longer exists (deleted in AE). Drop the stale id and
   * try to adopt whatever mapcomp is active now; the status bar always says
   * what happened, so the panel never silently keeps a dead compId.
   */
  const recoverFromStaleComp = useCallback(async (): Promise<void> => {
    setComp(null);
    setKeyframes(0);
    setProgress(null);

    try {
      const active: ActiveMapcomp | null = await evalTS("getActiveMapcompView");
      if (active) {
        const info: MapcompInfo = await callHost("getMapcompInfo", active.compId);
        setComp(info);
        setStatus(`Reconnected to the active mapcomp "${info.compName}".`);
        return;
      }
    } catch (issue) {
      /* no usable active comp either - fall through to the hint */
    }

    setStatus("Active Mapcomp was deleted — click New Mapcomp or Sync from AE.");
  }, []);

  /**
   * Every host call goes through here so a deleted comp is handled once, in one
   * place: recover state, then throw `StaleCompError` for the caller to swallow.
   */
  const callHost = useCallback(
    async <T,>(name: string, ...args: unknown[]): Promise<T> => {
      try {
        const invoke = evalTS as unknown as (
          fn: string,
          ...rest: unknown[]
        ) => Promise<T>;
        return await invoke(name, ...args);
      } catch (issue) {
        if (isStaleCompError(issue)) {
          await recoverFromStaleComp();
          throw new StaleCompError(errorText(issue));
        }
        throw issue;
      }
    },
    [recoverFromStaleComp]
  );

  /* -- actions ------------------------------------------------------------- */

  const newMapcomp = useCallback(async () => {
    if (busy !== "idle") return;
    setBusy("creating");
    setProgress(null);
    try {
      const name = `Mapcomp ${new Date().toLocaleTimeString()}`;
      setStatus(
        `Creating ${compSettings.width}×${compSettings.height} mapcomp @ ${compSettings.fps}fps…`
      );
      const info: MapcompInfo = await callHost(
        "createMapcomp",
        name,
        compSettings.width,
        compSettings.height,
        compSettings.duration,
        compSettings.fps,
        { tileSize: 512, refZoom: 12 }
      );
      setComp(info);
      setKeyframes(0);
      setCompPopoverOpen(false);
      setStatus(
        `${info.compName} → ${info.width}×${info.height} @ ${info.frameRate}fps · world ${info.globalMapSize.toLocaleString()}px`
      );
    } catch (issue) {
      if (issue instanceof StaleCompError) return;
      setStatus(`Create failed: ${errorText(issue)}`);
    } finally {
      setBusy("idle");
    }
  }, [busy, callHost, compSettings]);

  const keyframeView = useCallback(async () => {
    if (busy !== "idle" || !comp) return;
    const preview = currentView();
    if (!preview) return;

    setBusy("keyframe");
    try {
      const sample: ViewSample = await callHost("setViewKeyframe", comp.compId, viewForComp(preview), {
        interpolation: "smooth",
      });
      setKeyframes((count) => count + 1);
      setStatus(
        `Keyframe @ ${sample.time.toFixed(2)}s · lat ${sample.lat.toFixed(4)} · lng ${sample.lng.toFixed(4)} · ` +
          `z ${sample.zoom.toFixed(2)} · ${sample.bearing.toFixed(1)}° · ${sample.pitch.toFixed(1)}° pitch`
      );
    } catch (issue) {
      if (issue instanceof StaleCompError) return;
      setStatus(`Keyframe failed: ${errorText(issue)}`);
    } finally {
      setBusy("idle");
    }
  }, [busy, callHost, comp, currentView, viewForComp]);

  const syncFromAe = useCallback(async () => {
    if (busy !== "idle") return;
    const map = mapRef.current;
    if (!map) return;

    setBusy("keyframe");
    try {
      const active: ActiveMapcomp | null = await evalTS("getActiveMapcompView");
      if (!active) {
        setStatus("The active composition has no MapPivot.");
        return;
      }

      if (!comp || comp.compId !== active.compId) {
        const info: MapcompInfo = await callHost("getMapcompInfo", active.compId);
        setComp(info);
      }

      map.jumpTo({
        center: [active.view.lng, active.view.lat],
        zoom: active.view.zoom - zoomOffset,
        bearing: active.view.bearing,
        pitch: active.view.pitch,
      });
      setStatus(`Synced from "${active.compName}" at ${active.view.time.toFixed(2)}s.`);
    } catch (issue) {
      if (issue instanceof StaleCompError) return;
      setStatus(`Sync failed: ${errorText(issue)}`);
    } finally {
      setBusy("idle");
    }
  }, [busy, callHost, comp, zoomOffset]);

  const importGeoJson = useCallback(async () => {
    if (busy !== "idle" || !comp) {
      setStatus("Create a mapcomp before importing geometry.");
      return;
    }

    const filePath = pickGeoJsonFile();
    if (!filePath) return;

    setBusy("geo");
    try {
      const text = fs.readFileSync(filePath, "utf8") as string;
      const parsed: GeojsonLike = parseGeoJson(text);
      const before = geojsonVertexCount(parsed);
      // Imported files can carry tens of thousands of vertices; DP brings them
      // down to something AE can build and scrub.
      const geojson = simplifyGeoJson(parsed, { vertexBudget: DEFAULT_VERTEX_BUDGET }) ?? parsed;
      const after = geojsonVertexCount(geojson);

      const bounds = geojsonBounds(geojson);
      if (bounds) fitPreviewTo(bounds);

      setStatus(
        before > after
          ? `Simplified ${before.toLocaleString()} → ${after.toLocaleString()} vertices. Drawing in After Effects…`
          : "Drawing geometry in After Effects…"
      );
      const drawn = await callHost<DrawResult>("drawGeoJsonFeatures", comp.compId, geojson, {
        fill: false,
        stroke: true,
        strokeWidth: 6,
        strokeColor: [1, 0.85, 0.25],
        trimDuration: 1.2,
      });
      setStatus(
        `Drew ${drawn.layers.length} shape layer(s), ${drawn.vertices.toLocaleString()} vertices` +
          (before > after ? ` (from ${before.toLocaleString()}).` : ".")
      );
    } catch (issue) {
      if (issue instanceof StaleCompError) return;
      setStatus(`GeoJSON import failed: ${errorText(issue)}`);
    } finally {
      setBusy("idle");
    }
  }, [busy, callHost, comp, fitPreviewTo]);

  const finalize = useCallback(async () => {
    if (busy !== "idle") return;
    if (!comp) {
      setStatus("Create a mapcomp before finalizing.");
      return;
    }
    if (!styleSource) {
      setStatus("Wait for the map style to finish loading before finalizing.");
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setBusy("finalize");
    setProgress(null);

    try {
      // ---- PNG sequence: one 2D layer, flat RAM, no expressions ------------
      if (settings.finalizeMode === "sequence") {
        setStatus("Sampling MapPivot keyframes…");
        const frames = await callHost<FrameSample[]>("sampleCompFrames", comp.compId);
        if (!frames || frames.length === 0) {
          setStatus("Could not read the MapPivot sliders — is the comp still open?");
          return;
        }

        const cacheDir = await resolveCacheDir();
        setStatus(`Rendering sequence 0/${frames.length} → ${cacheDir}`);

        const rendered = await renderMapSequence({
          comp: {
            name: comp.compName,
            width: comp.width,
            height: comp.height,
            duration: comp.duration,
            frameRate: comp.frameRate,
          },
          style: styleSource.source,
          frames,
          cacheDir,
          styleCacheId: styleSource.id,
          signal: controller.signal,
          onProgress: (done, total) => {
            setProgress({ done, total });
            setStatus(`Rendering sequence ${done}/${total}…`);
          },
        });

        setStatus(`Importing ${rendered.frameCount} frames as one layer…`);
        const imported = await callHost<SequenceImportResult>(
          "importSequenceToMapcomp",
          comp.compId,
          rendered.firstFramePath,
          comp.frameRate,
          { removeTiles: true }
        );

        setStatus(
          `Sequence ready: ${imported.layerName} · ${imported.frames || rendered.frameCount} frames` +
            (imported.tilesRemoved > 0 ? ` · ${imported.tilesRemoved} tile layers removed.` : ".")
        );
        return;
      }

      // ---- Legacy 3D tile layers -----------------------------------------
      setStatus("Analysing mapcomp…");
      const analysis = await callHost<AnalyseResult>("analyseMapcomp", comp.compId, SAMPLE_STEP_FRAMES);

      const planned = planTiles(analysis.samples, comp.width, comp.height, tileCap);
      if (planned.length === 0) {
        setStatus("No tiles required — add at least one keyframe first.");
        return;
      }
      if (planned.length > tileCap) {
        setStatus(
          `This move needs ${planned.length} tiles (limit ${tileCap}). Raise "Max tiles per finalize" in ⚙ Settings, shorten the move or reduce pitch.`
        );
        return;
      }

      const cacheDir = await resolveCacheDir();
      setStatus(`Rendering ${planned.length} tiles → ${cacheDir}`);

      const results = await renderTilesToCache(
        planned,
        styleSource.source,
        styleSource.id,
        cacheDir,
        (next) => {
          setProgress(next);
          setStatus(`Rendering tiles ${next.done} / ${next.total} — ${next.rendered} new, ${next.cached} cached`);
        },
        { signal: controller.signal }
      );

      const specs: TileLayerSpec[] = results.map((result) => ({
        z: result.tile.z,
        x: result.tile.x,
        y: result.tile.y,
        zoom: result.tile.z,
        tileSize: result.tile.tileSize,
        // Un-wrapped index: lets the host place tiles continuously across ±180°.
        worldTileX: result.tile.worldTileX,
        filePath: result.path,
        // Visibility window: the host trims in/out points to it so AE can skip
        // this layer on every frame the camera does not need it.
        firstVisibleTime: result.tile.firstVisibleTime,
        lastVisibleTime: result.tile.lastVisibleTime,
      }));

      setStatus(`Importing ${specs.length} tile layers into the mapcomp…`);
      const added = await callHost<AddTilesResult>("addTilesToMapcomp", comp.compId, specs, {
        removeStale: true,
        labelByZoom: true,
        crossfadeZoom: true,
      });

      const fresh = results.filter((result) => !result.cached).length;
      setStatus(
        `Finalized: ${added.added} added · ${added.updated} updated · ${added.removed} stale removed ` +
          `(${fresh} rendered, ${results.length - fresh} cached).`
      );
    } catch (issue) {
      if (issue instanceof StaleCompError) return;
      setStatus(isAbortError(issue) ? "Finalize cancelled." : `Finalize failed: ${errorText(issue)}`);
    } finally {
      abortRef.current = null;
      setBusy("idle");
    }
  }, [busy, callHost, comp, resolveCacheDir, settings.finalizeMode, styleSource, tileCap]);

  const cancelFinalize = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  /**
   * Heightmap: renders the same tile footprint as Finalize, but as greyscale
   * elevation PNGs, then builds (or refreshes) a sibling comp whose MapPivot
   * follows this mapcomp's sliders live.
   */
  const buildHeightmap = useCallback(async () => {
    if (busy !== "idle" || !comp) return;

    const range = heightmapRange(settings);
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy("heightmap");
    setProgress(null);

    try {
      setStatus("Analysing mapcomp for the heightmap…");
      const analysis = await callHost<AnalyseResult>(
        "analyseMapcomp",
        comp.compId,
        SAMPLE_STEP_FRAMES
      );

      const planned = planTiles(
        analysis.samples,
        comp.width,
        comp.height,
        tileCap,
        // Terrarium elevation stops at z15: plan the terrain at or below it so
        // the fetched pixels and the world placement agree.
        TERRARIUM_MAX_ZOOM
      );
      if (planned.length === 0) {
        setStatus("No heightmap tiles required — add at least one keyframe first.");
        return;
      }
      if (planned.length > tileCap) {
        setStatus(
          `The heightmap needs ${planned.length} tiles (limit ${tileCap}). Raise "Max tiles per finalize" in ⚙ Settings.`
        );
        return;
      }

      const cacheDir = await resolveCacheDir();
      setStatus("Rendering heightmap tiles 0/" + planned.length + "…");

      const results = await renderHeightmapTilesToCache(planned, cacheDir, {
        minElevation: range.min,
        maxElevation: range.max,
        tileSize: 512,
        signal: controller.signal,
        onProgress: (next) => {
          setProgress(next);
          setStatus("Rendering heightmap tiles " + next.done + "/" + next.total + "…");
        },
      });

      const specs: TileLayerSpec[] = results.map((result) => ({
        z: result.tile.z,
        x: result.tile.x,
        y: result.tile.y,
        zoom: result.tile.z,
        tileSize: result.tile.tileSize,
        worldTileX: result.tile.worldTileX,
        filePath: result.path,
        firstVisibleTime: result.tile.firstVisibleTime,
        lastVisibleTime: result.tile.lastVisibleTime,
      }));

      setStatus("Building the heightmap comp (" + specs.length + " terrain tiles)…");
      const created = await callHost<HeightmapResult>("createHeightmapComp", comp.compId, specs, {
        minElevation: range.min,
        maxElevation: range.max,
        removeStale: true,
      });

      const fresh = results.filter((result) => !result.cached).length;
      setStatus(
        "Heightmap ready: " +
          created.compName +
          " · " +
          created.tileLayers +
          " tiles · " +
          range.min +
          "–" +
          range.max +
          " m (" +
          fresh +
          " rendered, " +
          (results.length - fresh) +
          " cached)" +
          (created.reused ? " · reused existing comp." : ".")
      );
    } catch (issue) {
      if (issue instanceof StaleCompError) return;
      setStatus(
        isAbortError(issue) ? "Heightmap cancelled." : "Heightmap failed: " + errorText(issue)
      );
    } finally {
      abortRef.current = null;
      setBusy("idle");
    }
  }, [busy, callHost, comp, resolveCacheDir, settings, tileCap]);

  const cancelHeightmap = useCallback(() => {
    abortRef.current?.abort();
  }, []);


  /* -- search actions ------------------------------------------------------ */

  const flyToResult = useCallback(
    (result: GeoSearchResult): void => {
      const map = mapRef.current;
      if (!map) return;
      map.flyTo({
        center: [result.lng, result.lat],
        zoom: Math.max(1, result.zoom - zoomOffset),
        bearing: 0,
        pitch: 0,
        duration: 900,
      });
      setStatus(`${result.label}`);
    },
    [zoomOffset]
  );

  const drawBorder = useCallback(
    async (result: GeoSearchResult) => {
      if (!comp) {
        setStatus("Create a mapcomp before drawing a border.");
        return;
      }
      setBusy("geo");
      try {
        setStatus(`Fetching boundary for ${result.name}…`);
        // Photon only returns Points, so this asks Nominatim for the exact OSM
        // element (relation/way) on demand.
        const collection = await fetchBoundaryGeoJson(result);
        if (!collection) {
          setStatus(
            `No boundary polygon available for "${result.name}" — pick a city, region or country instead of a point of interest.`
          );
          return;
        }

        const bounds = geojsonBounds(collection as unknown as GeojsonLike);
        if (bounds) fitPreviewTo(bounds);

        // Massive borders (France ≈ 113k vertices) are simplified here, before
        // they ever reach AE; `fetchBoundaryGeoJson` already applied the same
        // budget, so a second pass is a cheap no-op.
        const simplified =
          simplifyGeoJson(collection as unknown as GeojsonLike, {
            vertexBudget: DEFAULT_VERTEX_BUDGET,
          }) ?? (collection as unknown as GeojsonLike);

        // Stroke width is in *screen* px: draw.ts divides it by MapPivot's scale,
        // so the border keeps this weight zoomed out or in.
        const drawn = await callHost<DrawResult>(
          "drawGeoJsonFeatures",
          comp.compId,
          simplified,
          {
            fill: shapeStyle.fillOpacity > 0,
            fillOpacity: shapeStyle.fillOpacity,
            fillColor: hexToRgb(shapeStyle.fillColor),
            stroke: shapeStyle.strokeWidth > 0,
            strokeWidth: shapeStyle.strokeWidth,
            strokeColor: hexToRgb(shapeStyle.strokeColor),
            dashed: shapeStyle.dashed,
          }
        );
        setStatus(
          `Drew "${result.name}": ${drawn.layers.length} shape layer(s), ${drawn.vertices.toLocaleString()} vertices` +
            ` (${shapeStyle.strokeWidth}px ${shapeStyle.dashed ? "dashed " : ""}stroke, ${shapeStyle.fillOpacity}% fill).`
        );
      } catch (issue) {
        if (issue instanceof StaleCompError) return;
        setStatus(`Draw border failed: ${errorText(issue)}`);
      } finally {
        setBusy("idle");
      }
    },
    [callHost, comp, fitPreviewTo, shapeStyle]
  );

  const addLabel = useCallback(
    async (result: GeoSearchResult, template: LabelTemplate) => {
      if (!comp) {
        setStatus("Create a mapcomp before adding a label.");
        return;
      }
      setBusy("geo");
      try {
        // The accent colour is whatever the Shape strip uses for strokes, so the
        // callout matches the borders and routes drawn next to it.
        const label = await callHost<LabelResult>(
          "addSnappedLabel",
          comp.compId,
          result.name,
          result.lng,
          result.lat,
          {
            template,
            accentColor: hexToRgb(shapeStyle.strokeColor),
            color: template === "badge" ? undefined : hexToRgb(shapeStyle.strokeColor),
            pinDot: true,
            background: template === "minimal",
            fontSize: template === "badge" ? 40 : 48,
          }
        );
        const extras = (label.calloutLayers ?? []).length;
        setStatus(
          `Label "${label.labelLayer}" added (${template}${extras > 0 ? `, ${extras} callout layer(s)` : ""})` +
            `${label.pinLayer ? ` with pin ${label.pinLayer}` : ""}.`
        );
      } catch (issue) {
        if (issue instanceof StaleCompError) return;
        setStatus(`Add label failed: ${errorText(issue)}`);
      } finally {
        setBusy("idle");
      }
    },
    [callHost, comp, shapeStyle.strokeColor]
  );

  /**
   * Builds and draws an A → B route: a locally computed great-circle arc or an
   * OSRM road route, then one stroke-only shape layer plus (optionally) the
   * auto-orienting icon null.
   */
  const drawRouteBetween = useCallback(
    async (request: RouteRequest) => {
      if (!comp) {
        setStatus("Create a mapcomp before drawing a route.");
        return;
      }
      setBusy("geo");
      try {
        setStatus(
          request.mode === "arc"
            ? `Building great-circle arc ${request.from.name} → ${request.to.name}…`
            : `Asking OSRM for a road route ${request.from.name} → ${request.to.name}…`
        );

        const route = await buildRoute(request.mode, request.from, request.to);
        const bounds = geojsonBounds(route.geojson);
        if (bounds) fitPreviewTo(bounds);

        const drawn = await callHost<RouteResult>("drawRoute", comp.compId, route.geojson, {
          name: request.from.name + " to " + request.to.name,
          strokeColor: hexToRgb(shapeStyle.strokeColor),
          strokeWidth: shapeStyle.strokeWidth,
          dashed: shapeStyle.dashed,
          trimDuration: request.animateSeconds,
          trimLinear: false,
          addIconNull: request.addIconNull,
        });

        setStatus(
          `Drew ${route.summary} — layer "${drawn.routeLayer}"` +
            (drawn.iconLayer ? `, icon null "${drawn.iconLayer}"` : "") +
            (request.animateSeconds > 0 ? `, ${request.animateSeconds}s reveal.` : ".")
        );
      } catch (issue) {
        if (issue instanceof StaleCompError) return;
        if (issue instanceof NoRoadRouteError) {
          // OSRM has no driveable connection (usually water between the places).
          setStatus(issue.message);
          return;
        }
        setStatus(`Draw route failed: ${errorText(issue)}`);
      } finally {
        setBusy("idle");
      }
    },
    [callHost, comp, fitPreviewTo, shapeStyle]
  );

  /* -- render -------------------------------------------------------------- */

  const percent = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
  const compZoom = view.zoom + zoomOffset;

  return (
    <div className="ml-app">
      <SearchBar
        busy={busy !== "idle"}
        shapeStyle={shapeStyle}
        onShapeStyle={setShapeStyle}
        onPick={flyToResult}
        onDrawBorder={(result) => void drawBorder(result)}
        onAddLabel={(result, template) => void addLabel(result, template)}
      />

      {routeOpen ? (
        <RouteDrawer
          busy={busy !== "idle"}
          shapeStyle={shapeStyle}
          onShapeStyle={setShapeStyle}
          onDraw={(request) => void drawRouteBetween(request)}
          onClose={() => setRouteOpen(false)}
        />
      ) : null}

      <div className="ml-stage" ref={stageRef}>
        <div className="ml-map" ref={mapContainer} />
        <div
          className="ml-frame"
          aria-hidden="true"
          // Sized in TypeScript (see framePixels), NOT with container-query
          // units: AE's CEF Chromium collapses `cqw`/`cqh` to 0.
          style={
            framePixels
              ? { width: `${framePixels.width}px`, height: `${framePixels.height}px` }
              : { visibility: "hidden" }
          }
        >
          <span className="ml-frame-label">
            {frameSize.width}×{frameSize.height}
          </span>
        </div>
      </div>

      {mapErrors.length > 0 ? (
        <div className="ml-alert" role="alert">
          <div className="ml-alert-body">
            {mapErrors.map((message) => (
              <div key={message} className="ml-alert-line" title={message}>
                ⚠ {message}
              </div>
            ))}
          </div>
          <button
            className="ml-icon-btn"
            onClick={() => setMapErrors([])}
            title="Dismiss map errors"
          >
            ×
          </button>
        </div>
      ) : null}

      <StyleBar
        presets={presets}
        preset={preset}
        tweaks={tweaks}
        settings={settings}
        globe={globe}
        disabled={!mapReady}
        onPreset={(id) => {
          // Prefer the object from `presets` so identity stays stable and the
          // style is not reloaded twice.
          const next = presets.find((item) => item.id === id);
          if (next) setPreset(next);
        }}
        onTweaks={setTweaks}
        onSettings={applySettings}
        onGlobe={setGlobe}
      />

      {progress ? (
        <div
          className="ml-progress"
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="ml-progress-fill" style={{ width: `${percent}%` }} />
        </div>
      ) : null}

      <div className="ml-status">{status}</div>

      <div className="ml-dock">
        <div className="ml-newcomp">
          <button
            className="ml-btn ml-btn-primary"
            onClick={() => void newMapcomp()}
            disabled={busy !== "idle"}
            title={`Create a ${describeCompSettings(compSettings)} comp with a MapPivot null`}
          >
            New Mapcomp
          </button>
          <button
            className={`ml-btn ml-btn-primary ml-btn-caret${
              compPopoverOpen ? " ml-btn-on" : ""
            }`}
            onClick={() => setCompPopoverOpen(!compPopoverOpen)}
            disabled={busy !== "idle"}
            title="Comp size, fps and duration"
            aria-label="Comp preset"
          >
            ▾
          </button>
          {compPopoverOpen ? (
            <CompPresetPopover
              settings={compSettings}
              disabled={busy !== "idle"}
              onChange={setCompSettings}
              onClose={() => setCompPopoverOpen(false)}
            />
          ) : null}
        </div>
        <button
          className={`ml-btn${routeOpen ? " ml-btn-on" : ""}`}
          onClick={() => setRouteOpen(!routeOpen)}
          disabled={busy !== "idle"}
          title="A → B flight arc or road route"
        >
          Route
        </button>
        <button className="ml-btn" onClick={() => void keyframeView()} disabled={!comp || busy !== "idle"}>
          Keyframe
        </button>
        <button className="ml-btn" onClick={() => void syncFromAe()} disabled={busy !== "idle"}>
          Sync from AE
        </button>
        <button className="ml-btn" onClick={() => void importGeoJson()} disabled={!comp || busy !== "idle"}>
          Import GeoJSON
        </button>
        <button
          className="ml-btn ml-btn-accent"
          onClick={() => void finalize()}
          disabled={!comp || busy !== "idle"}
          title={
            settings.finalizeMode === "sequence"
              ? "Bake every frame into one PNG sequence layer (flat RAM, instant scrubbing)"
              : "Import the 3D tile pyramid, parented to MapPivot (legacy)"
          }
        >
          {settings.finalizeMode === "sequence" ? "Finalize (Sequence)" : "Finalize (Tiles)"}
        </button>
        <button
          className="ml-btn"
          onClick={() => void buildHeightmap()}
          disabled={!comp || busy !== "idle"}
          title="Greyscale terrain comp linked to this MapPivot (Displacement Map / Mir)"
        >
          Heightmap
        </button>
        {busy === "finalize" ? (
          <button className="ml-btn ml-btn-danger" onClick={cancelFinalize}>
            Cancel
          </button>
        ) : null}
        {busy === "heightmap" ? (
          <button className="ml-btn ml-btn-danger" onClick={cancelHeightmap}>
            Cancel
          </button>
        ) : null}
      </div>

      <div className="ml-foot">
        <span>{view.lat.toFixed(4)}, {view.lng.toFixed(4)}</span>
        <span>preview z{view.zoom.toFixed(2)}</span>
        <span>comp z{compZoom.toFixed(2)}</span>
        <span>{view.bearing.toFixed(0)}°</span>
        <span>{view.pitch.toFixed(0)}°</span>
        <span className="ml-dim">
          {comp ? `${keyframes} key${keyframes === 1 ? "" : "s"}` : "no mapcomp"} · maplibre {getMapLibreVersion()}
        </span>
      </div>
    </div>
  );
};
