/**
 * UI render checks for the panel components.
 *
 * Run with:  npm run verify:ui
 * (bundled with esbuild, then required by tools/run-ui-verify.cjs)
 *
 * These render the REAL components with React's static renderer and assert on the
 * resulting markup, so a broken prop, a lost default or an accidentally removed
 * control fails here instead of inside After Effects where there is no DevTools.
 * Popovers are opened through their `defaultPanel` / `defaultOpen` props, since a
 * server-rendered tree cannot be clicked.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { RouteDrawer } from "../src/js/main/components/RouteDrawer";
import { CompPresetPopover, DEFAULT_COMP_SETTINGS } from "../src/js/main/components/CompPresetPopover";
import { ShapeStyleBar, DEFAULT_SHAPE_STYLE } from "../src/js/main/components/ShapeStyleBar";
import { StyleBar } from "../src/js/main/components/StyleBar";
import { SearchBar } from "../src/js/main/components/SearchBar";
import { fitFrame, frameZoomOffset } from "../src/js/main/frameFit";
import {
  DEFAULT_FINALIZE_MODE,
  DEFAULT_MAX_TILES_PER_FINALIZE,
  DEFAULT_USER_SETTINGS,
  EDITORIAL_PALETTES,
  DEFAULT_TWEAKS,
  MAX_TILES_PER_FINALIZE,
  MIN_TILES_PER_FINALIZE,
  availablePresets,
  clampTileCap,
  loadUserSettings,
  normaliseFinalizeMode,
  saveUserSettings,
} from "../src/js/providers/styles";
import type { UserSettings } from "../src/js/providers/styles";
import {
  SEQUENCE_FRAME_PADDING,
  sequenceFrameCount,
  sequenceFrameFileName,
  sequenceFrameIndexOf,
  sequenceFolderName,
  sequenceMapZoom,
  safeFileToken,
} from "../src/js/core/sequenceNames";

const route = renderToStaticMarkup(
  <RouteDrawer
    busy={false}
    shapeStyle={DEFAULT_SHAPE_STYLE}
    onShapeStyle={() => {}}
    onDraw={() => {}}
    onClose={() => {}}
  />
);

const compPop = renderToStaticMarkup(
  <CompPresetPopover
    settings={DEFAULT_COMP_SETTINGS}
    onChange={() => {}}
    onClose={() => {}}
  />
);

const settings = {
  maptilerKey: "abc123",
  customStyleUrl: "https://x.test/style.json",
  maxTilesPerFinalize: DEFAULT_MAX_TILES_PER_FINALIZE,
  heightmapMinElevation: DEFAULT_USER_SETTINGS.heightmapMinElevation,
  heightmapMaxElevation: DEFAULT_USER_SETTINGS.heightmapMaxElevation,
  finalizeMode: "tiles" as const,
};
const presetLabels = availablePresets(settings).map((p) => p.label).join("|");
const presets = availablePresets(settings);
const styleBar = renderToStaticMarkup(
  <StyleBar
    defaultPanel="settings"
    presets={presets}
    preset={presets[0]}
    tweaks={DEFAULT_TWEAKS}
    settings={settings}
    globe={false}
    onPreset={() => {}}
    onTweaks={() => {}}
    onSettings={() => {}}
    onGlobe={() => {}}
  />
);

// Same bar with the sequence mode saved: exactly one option may be active.
const styleBarSequence = renderToStaticMarkup(
  <StyleBar
    defaultPanel="settings"
    presets={presets}
    preset={presets[0]}
    tweaks={DEFAULT_TWEAKS}
    settings={{ ...settings, finalizeMode: "sequence" }}
    globe={false}
    onPreset={() => {}}
    onTweaks={() => {}}
    onSettings={() => {}}
    onGlobe={() => {}}
  />
);

/* Settings persistence, through the in-memory localStorage the harness installs. */
const storage = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage;
const SETTINGS_KEY = "mihirlayers.settings.v1";

const roundTrip = (mode: UserSettings["finalizeMode"]): UserSettings["finalizeMode"] => {
  saveUserSettings({ ...DEFAULT_USER_SETTINGS, finalizeMode: mode });
  return loadUserSettings().finalizeMode;
};

const savedTilesMode = roundTrip("tiles");
const savedSequenceMode = roundTrip("sequence");

// A config written before the field existed must load as the default, not as
// "undefined" and not as the legacy mode.
storage.setItem(SETTINGS_KEY, JSON.stringify({ maptilerKey: "k", maxTilesPerFinalize: 900 }));
const legacySavedMode = loadUserSettings().finalizeMode;

const sequenceCheckedAt = styleBarSequence.indexOf('aria-checked="true"');

const searchBar = renderToStaticMarkup(
  <SearchBar
    busy={false}
    shapeStyle={DEFAULT_SHAPE_STYLE}
    onShapeStyle={() => {}}
    onPick={() => {}}
    onDrawBorder={() => {}}
    onAddLabel={() => {}}
  />
);

const shape = renderToStaticMarkup(
  <ShapeStyleBar style={DEFAULT_SHAPE_STYLE} defaultOpen onChange={() => {}} />
);

// The Route drawer must render the strip opening inwards, or its popover is
// clipped by the panel's left edge.
const routeShape = renderToStaticMarkup(
  <ShapeStyleBar style={DEFAULT_SHAPE_STYLE} defaultOpen align="left" onChange={() => {}} />
);

const checks: Array<[string, boolean]> = [
  ["route drawer renders", route.indexOf("Draw Route") > 0],
  ["route drawer has A and B fields", route.indexOf(">A<") > 0 && route.indexOf(">B<") > 0],
  ["route drawer has mode toggles", route.indexOf("Flight Arc") > 0 && route.indexOf("Road Route") > 0],
  ["route drawer has reveal default 2.5", route.indexOf('value="2.5"') > 0],
  ["route drawer has icon null checkbox", route.indexOf("Icon null") > 0],
  ["route drawer embeds the style strip", route.indexOf("ml-shape-style") > 0],
  ["comp popover lists all four presets", ["1080p", "Reels / Shorts", "4K UHD", "Square"].every((p) => compPop.indexOf(p) > 0)],
  ["comp popover shows size/fps/duration", compPop.indexOf("1920") > 0 && compPop.indexOf("30") > 0 && compPop.indexOf("10") > 0],
  ["style bar shows the settings gear", styleBar.indexOf("⚙") > 0],
  ["style bar marks saved settings with a dot", styleBar.indexOf("ml-btn-dot") > 0],
  ["style bar offers MapTiler + custom presets", presetLabels.indexOf("MapTiler Dataviz Dark") > 0 && presetLabels.indexOf("Custom Style URL") > 0],
  ["preset count with BYOK is 16", presets.length === 16],
  [
    "all four editorial palettes are in the dropdown",
    ["Editorial Print", "Dark Neon", "Vintage Parchment", "Monochrome Blueprint"].every(
      (label) => presetLabels.indexOf(label) > 0
    ),
  ],
  ["editorial palette count is 4", EDITORIAL_PALETTES.length === 4],
  [
    "label template dropdown offers all four templates",
    ["Minimal", "Pill Box", "Leader Callout", "Editorial Badge"].every(
      (label) => searchBar.indexOf(label) > 0
    ),
  ],
  ["label template defaults to minimal", searchBar.indexOf('value="minimal"') > 0],
  ["shape strip shows the stroke swatch", shape.indexOf(DEFAULT_SHAPE_STYLE.strokeColor) > 0],
  ["shape strip masks nothing but defaults to 4px stroke", shape.indexOf('value="4"') > 0],
  ["shape strip defaults to 15% fill", shape.indexOf('value="15"') > 0],
  ["shape strip has a dashed toggle", shape.indexOf("Dashed") > 0],
  ["shape strip has stroke + fill colour inputs", (shape.match(/type="color"/g) || []).length === 2],
  ["settings key field is masked", styleBar.indexOf('type="password"') > 0],
  ["settings has a Show/Hide toggle", styleBar.indexOf(">Show<") > 0],
  ["settings explains BYOK storage", styleBar.indexOf("Stored locally") > 0],
  ["settings offers Clear", styleBar.indexOf(">Clear<") > 0],
  ["settings exposes the finalize tile cap", styleBar.indexOf("Max tiles per finalize") > 0],

  // -- Finalize mode toggle ------------------------------------------------
  ["settings shows the Finalize Mode toggle", styleBar.indexOf("Finalize Mode") > 0],
  [
    "Finalize Mode offers both options",
    styleBar.indexOf("PNG Sequence (1 Layer)") > 0 && styleBar.indexOf("3D Tile Layers (Legacy)") > 0,
  ],
  [
    "mode notes explain the trade-off",
    styleBar.indexOf("Fast scrubbing, lowest AE RAM") > 0 &&
      styleBar.indexOf("Individual 3D tile layers parented to MapPivot") > 0,
  ],
  [
    "mode toggle is a radiogroup with two radios",
    styleBar.indexOf('role="radiogroup"') > 0 && (styleBar.match(/role="radio"/g) || []).length === 2,
  ],
  [
    "exactly one mode is active",
    (styleBar.match(/aria-checked="true" class="ml-mode-option ml-mode-on"/g) || []).length === 1 &&
      (styleBarSequence.match(/aria-checked="true" class="ml-mode-option ml-mode-on"/g) || []).length === 1,
  ],
  [
    "the saved mode is the one shown active",
    styleBar.indexOf('aria-checked="true" class="ml-mode-option ml-mode-on"') >
      styleBar.indexOf("PNG Sequence (1 Layer)"),
  ],
  [
    "sequence is checked when sequence is saved",
    sequenceCheckedAt > 0 && sequenceCheckedAt < styleBarSequence.indexOf("PNG Sequence (1 Layer)"),
  ],
  [
    "finalizeMode defaults to sequence",
    DEFAULT_FINALIZE_MODE === "sequence" && DEFAULT_USER_SETTINGS.finalizeMode === "sequence",
  ],
  [
    "normaliseFinalizeMode keeps tiles and falls back to sequence",
    normaliseFinalizeMode("tiles") === "tiles" &&
      normaliseFinalizeMode("sequence") === "sequence" &&
      normaliseFinalizeMode("junk") === "sequence" &&
      normaliseFinalizeMode(undefined) === "sequence" &&
      normaliseFinalizeMode(null) === "sequence",
  ],
  ["a saved tiles mode survives a reload", savedTilesMode === "tiles"],
  ["a saved sequence mode survives a reload", savedSequenceMode === "sequence"],
  [
    "a config saved before the field existed loads as sequence",
    legacySavedMode === "sequence",
  ],

  // -- PNG sequence naming -------------------------------------------------
  ["frame padding is five digits", SEQUENCE_FRAME_PADDING === 5],
  [
    "frame names are zero-padded",
    sequenceFrameFileName(0) === "frame_00000.png" &&
      sequenceFrameFileName(9) === "frame_00009.png" &&
      sequenceFrameFileName(42) === "frame_00042.png" &&
      sequenceFrameFileName(299) === "frame_00299.png",
  ],
  [
    "frame names round trip",
    sequenceFrameIndexOf("frame_00000.png") === 0 &&
      sequenceFrameIndexOf("frame_00299.png") === 299 &&
      sequenceFrameIndexOf("nope.png") === -1 &&
      sequenceFrameIndexOf("frame_abcde.png") === -1,
  ],
  [
    "frame count is duration x fps, never zero",
    sequenceFrameCount(10, 30) === 300 &&
      sequenceFrameCount(2.5, 24) === 60 &&
      sequenceFrameCount(0, 30) === 1 &&
      sequenceFrameCount(NaN, 30) === 1,
  ],
  [
    "a 10 s 30 fps move names 300 distinct frames",
    (() => {
      const names: { [name: string]: boolean } = {};
      const total = sequenceFrameCount(10, 30);
      for (let i = 0; i < total; i++) names[sequenceFrameFileName(i)] = true;
      return total === 300 && Object.keys(names).length === 300 && names["frame_00299.png"] === true;
    })(),
  ],
  [
    "sequence folder is comp + style",
    sequenceFolderName("My Map!", "dataviz-dark") === "my-map_dataviz-dark" &&
      safeFileToken("") === "map" &&
      safeFileToken("***") === "map",
  ],
  [
    "comp zoom needs no conversion at comp size",
    sequenceMapZoom(9, 1920, 1920) === 9 && Math.abs(sequenceMapZoom(9, 1920, 960) - 10) < 1e-9,
  ],
  [
    "tile cap input shows the 1200 default with 100–3000 bounds",
    styleBar.indexOf('value="1200"') > 0 &&
      styleBar.indexOf('min="100"') > 0 &&
      styleBar.indexOf('max="3000"') > 0,
  ],
  ["defaults are 1200 / min 100 / max 3000", DEFAULT_MAX_TILES_PER_FINALIZE === 1200 && MIN_TILES_PER_FINALIZE === 100 && MAX_TILES_PER_FINALIZE === 3000],
  ["tile cap clamps low input", clampTileCap(5) === MIN_TILES_PER_FINALIZE],
  ["tile cap clamps high input", clampTileCap(99_999) === MAX_TILES_PER_FINALIZE],
  ["tile cap rejects junk input", clampTileCap("") === DEFAULT_MAX_TILES_PER_FINALIZE],
  ["tile cap keeps a valid value", clampTileCap("1500") === 1500],
  ["shape strip stays right-aligned by default", shape.indexOf("ml-shape-pop-left") === -1],
  ["shape strip can open inwards for the route drawer", routeShape.indexOf("ml-shape-pop-left") > 0],
  ["shape strip exposes the Style button", shape.indexOf(">Style") > 0 || shape.indexOf("Style<") > 0],
];

/* -- viewfinder sizing (the CEF container-query regression) ---------------- */

const stage = { w: 1000, h: 600 };
const landscape = fitFrame(stage, 1920, 1080);
const vertical = fitFrame(stage, 1080, 1920);
const square = fitFrame(stage, 1080, 1080);
const uhd = fitFrame(stage, 3840, 2160);

checks.push(["landscape frame is computed, not 0", !!landscape && landscape.width > 0 && landscape.height > 0]);
checks.push(["vertical frame is computed, not 0", !!vertical && vertical.width > 0 && vertical.height > 0]);

const nearPx = (actual: number, expected: number): boolean => Math.abs(actual - expected) <= 1;

checks.push([
  "16:9 frame is 832×468 inside a 1000×600 stage",
  !!landscape && nearPx(landscape.width, 832) && nearPx(landscape.height, 468),
]);
checks.push([
  "9:16 frame fits the stage height (263×468)",
  !!vertical && nearPx(vertical.width, 263) && nearPx(vertical.height, 468),
]);
checks.push([
  "1:1 frame is square and height-limited",
  !!square && square.width === square.height && square.height <= stage.h * 0.78 + 1,
]);
checks.push([
  "4K frame shares the 16:9 box",
  !!uhd && !!landscape && uhd.width === landscape.width && uhd.height === landscape.height,
]);

for (const [label, frame, compW, compH] of [
  ["16:9", landscape, 1920, 1080],
  ["9:16", vertical, 1080, 1920],
  ["1:1", square, 1080, 1080],
  ["4K", uhd, 3840, 2160],
] as Array<[string, ReturnType<typeof fitFrame>, number, number]>) {
  const ratio = compW / compH;
  checks.push([
    `${label} frame keeps the comp aspect ratio`,
    !!frame && Math.abs(frame.width / frame.height - ratio) <= 0.01,
  ]);
  checks.push([
    `${label} frame stays inside 92% / 78% of the stage`,
    !!frame && frame.width <= stage.w * 0.92 + 1 && frame.height <= stage.h * 0.78 + 1,
  ]);
  checks.push([
    `${label} frame is never a 0x0 dot`,
    !!frame && frame.width >= 120 && frame.height >= 120,
  ]);
}

// The reported bug: with no real frame width the two zooms collapsed onto each
// other. A measured frame must separate them by exactly log2(comp / frame).
const landscapeOffset = frameZoomOffset(landscape ? landscape.width : 0, 1920);
const verticalOffset = frameZoomOffset(vertical ? vertical.width : 0, 1080);
checks.push([
  "zoom offset is a real positive number for 16:9",
  landscapeOffset > 1 && isFinite(landscapeOffset),
]);
checks.push([
  "zoom offset is a real positive number for 9:16",
  verticalOffset > 1 && isFinite(verticalOffset),
]);
checks.push([
  "preview and comp zoom differ by the frame ratio",
  Math.abs(landscapeOffset - Math.log2(1920 / (landscape ? landscape.width : 1))) < 1e-9,
]);
checks.push(["unmeasured stage hides the frame", fitFrame({ w: 0, h: 0 }, 1920, 1080) === null]);
checks.push(["zero-size comp hides the frame", fitFrame(stage, 0, 0) === null]);
checks.push(["zoom offset is 0 while unmeasured", frameZoomOffset(0, 1920) === 0]);

let failed = 0;
for (const [label, pass] of checks) {
  if (!pass) { failed++; console.log("FAIL " + label); }
}
console.log(`presets: ${presets.map((p) => p.id).join(", ")}`);
console.log(failed === 0 ? `OK — ${checks.length} UI render checks passed` : `${failed} UI checks FAILED`);
if (failed > 0) process.exit(1);
