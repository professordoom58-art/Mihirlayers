/**
 * expressions.ts — pure string builders for every AE expression Mihirlayers
 * generates (route icon null, callout labels, heightmap MapPivot links) plus the
 * small number/quoting helpers the shape layers use.
 *
 * Kept free of runtime imports on purpose: the ExtendScript host imports it at
 * build time, and `tools/verify-route.ts` imports the same file under Node to
 * assert on the generated expression text. Everything here is ES3-safe, because
 * After Effects evaluates these strings with its own expression engine (JS or
 * Legacy ExtendScript), not with Babel.
 *
 * Locale note: no expression below depends on a *localised* property name. Layers
 * and effects Mihirlayers creates carry English names it wrote itself, and the
 * built-in controls are addressed by index (`(1)`, `content(n)`) instead of by
 * their translated names.
 */

/**
 * Formats a number for an AE expression.
 *
 * Rounded to 4 decimals so the generated expression never contains an exponent
 * (`1e-7`), which the older Legacy ExtendScript expression engine rejects.
 */
export const exprNumber = (value: number): string => {
  const rounded = Math.round(value * 10000) / 10000;
  // A tiny non-zero value must not collapse to 0, and its raw string form
  // (`1e-7`) would use an exponent the Legacy engine rejects.
  if (rounded === 0 && value !== 0) return "0.0001";
  return String(rounded);
};

/**
 * A double-quoted string literal for an AE expression.
 *
 * Hand-rolled instead of `JSON.stringify`, because the ExtendScript build only
 * has ES3 typings (no JSON value signature) and layer names can contain quotes.
 */
export const quoteForExpression = (value: string): string => {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (ch === "\\" || ch === '"') out += "\\" + ch;
    else if (ch === "\n" || ch === "\r") out += " ";
    else out += ch;
  }
  return out + '"';
};

/** Where the Trim Paths operator lives inside the route layer. */
export interface TrimRefs {
  groupIndex: number;
  pathIndex: number;
  trimIndex: number;
  trimEndIndex: number;
}

/**
 * Structural view of the AE property graph the scan touches. Declaring it here
 * (instead of using the AE classes directly) keeps this module import-free and
 * lets `tools/verify-route.ts` feed it a plain mock.
 */
interface PropertyLike {
  matchName?: string;
  numProperties?: number;
  property(index: number | string): PropertyLike | null;
}

const matchNameOf = (node: PropertyLike | null): string => {
  if (!node) return "";
  try {
    return node.matchName || "";
  } catch (error) {
    return "";
  }
};

/**
 * Locates group / path / trim properties by **index**.
 *
 * Indices are used (not names) because AE localises property names: "Trim Paths
 * 1" is "Trim-Pfade 1" in German, so a name-based expression would break for
 * every non-English user.
 */
export const trimRefsOf = (route: AVLayer): TrimRefs => {
  const contents = route.property("ADBE Root Vectors Group") as unknown as PropertyLike;
  const groupCount = contents.numProperties || 0;

  for (let g = 1; g <= groupCount; g++) {
    const group = contents.property(g);
    if (!group) continue;

    let vectors: PropertyLike | null = null;
    try {
      vectors = group.property("ADBE Vectors Group");
    } catch (error) {
      vectors = null;
    }
    if (!vectors) continue;

    let pathIndex = 0;
    let trimIndex = 0;
    let trimEndIndex = 0;
    const childCount = vectors.numProperties || 0;

    for (let c = 1; c <= childCount; c++) {
      const child = vectors.property(c);
      const childMatchName = matchNameOf(child);

      if (pathIndex === 0 && childMatchName === "ADBE Vector Shape - Group") pathIndex = c;

      if (trimIndex === 0 && childMatchName === "ADBE Vector Filter - Trim") {
        trimIndex = c;
        const innerCount = child ? child.numProperties || 0 : 0;
        for (let t = 1; t <= innerCount; t++) {
          if (matchNameOf(child!.property(t)) === "ADBE Vector Trim End") {
            trimEndIndex = t;
            break;
          }
        }
      }
    }

    if (pathIndex > 0 && trimIndex > 0 && trimEndIndex > 0) {
      return { groupIndex: g, pathIndex, trimIndex, trimEndIndex };
    }
  }

  throw new Error("Mihirlayers: route layer has no Trim Paths operator for the icon null to follow");
};

/**
 * Shared expression preamble that resolves the route path and the reveal
 * position (Trim End, scaled to 0..1).
 */
export const routePreamble = (routeName: string, refs: TrimRefs): string[] => [
  "var route = thisComp.layer(" + quoteForExpression(routeName) + ");",
  "var group = route.content(" + refs.groupIndex + ");",
  "var t = group.content(" + refs.trimIndex + ").content(" + refs.trimEndIndex + ") / 100;",
  "var path = group.content(" + refs.pathIndex + ").content(1).path;",
];

/**
 * Icon position: the point at Trim End along the path, converted to comp space.
 *
 * Reading the route's own trim means one keyframe animates BOTH the line and the
 * icon, in perfect lockstep, with no second animation to keep in sync.
 */
export const routeIconPositionExpression = (routeName: string, refs: TrimRefs): string => {
  const lines: string[] = ["// Mihirlayers route icon: ride the route's Trim Paths End"];
  const preamble = routePreamble(routeName, refs);
  for (let i = 0; i < preamble.length; i++) lines.push(preamble[i]);
  lines.push("var p = path.pointOnPath(Math.max(0, Math.min(1, t)));");
  // A 2D null takes a 2-element position, so the Z of `toComp` is dropped.
  lines.push("var c = route.toComp([p[0], p[1], 0]);");
  lines.push("[c[0], c[1]]");
  return lines.join("\n");
};

/**
 * Icon rotation: the tangent of the path *in comp space*.
 *
 * A finite difference of two nearby points (t - d and t + d) is converted
 * through `route.toComp(...)` BEFORE `atan2`, so the icon still points along the
 * route when MapPivot is tilted or rotated — computing the angle in layer space
 * would ignore those transforms entirely.
 */
export const routeIconRotationExpression = (routeName: string, refs: TrimRefs): string => {
  const lines: string[] = ["// Mihirlayers route icon: comp-space tangent (finite difference)"];
  const preamble = routePreamble(routeName, refs);
  for (let i = 0; i < preamble.length; i++) lines.push(preamble[i]);
  lines.push("var d = 0.002;");
  lines.push("var t0 = Math.max(0, t - d);");
  lines.push("var t1 = Math.min(1, t + d);");
  // Degenerate at the very start/end of the reveal: widen the sample window.
  lines.push("if (t1 - t0 < 0.000001) { t0 = Math.max(0, t - 0.02); t1 = Math.min(1, t + 0.02); }");
  lines.push("var a = path.pointOnPath(t0);");
  lines.push("var b = path.pointOnPath(t1);");
  lines.push("var p0 = route.toComp([a[0], a[1], 0]);");
  lines.push("var p1 = route.toComp([b[0], b[1], 0]);");
  lines.push("var angle = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]) * 180 / Math.PI;");
  lines.push('angle + effect("Rotation Offset")(1)');
  return lines.join("\n");
};

/* -------------------------------------------------------------------------- */
/* Cross-comp MapPivot links (heightmap comp)                                 */
/* -------------------------------------------------------------------------- */

/**
 * A slider on the heightmap comp's MapPivot that mirrors the main Mapcomp's own
 * slider, live:
 *
 *   comp("Mapcomp 1").layer("MapPivot").effect("Latitude")(1)
 *
 * The effect is addressed by index `(1)` rather than `("Slider")`, because the
 * slider value's property name is localized in some AE builds while the index is
 * not. The effect *name* is safe: Mihirlayers wrote it in English itself.
 */
export const crossCompSliderExpression = (sourceCompName: string, sliderName: string): string =>
  [
    "// Mihirlayers heightmap: live link to the source MapPivot",
    'comp(' +
      quoteForExpression(sourceCompName) +
      ').layer("MapPivot").effect(' +
      quoteForExpression(sliderName) +
      ")(1)",
  ].join("\n");

/* -------------------------------------------------------------------------- */
/* Auto-sizing callouts (sourceRectAtTime)                                    */
/* -------------------------------------------------------------------------- */

/**
 * `sourceRectAtTime(time, false)` prelude for a text layer.
 *
 * `false` means "exclude masks and effects from the box", so a callout hugs the
 * actual glyphs. Editing the text in AE then resizes every dependent shape
 * instantly, with no re-run of the panel.
 */
const sourceRectPrelude = (textLayerName: string): string[] => [
  "var r = thisComp.layer(" +
    quoteForExpression(textLayerName) +
    ").sourceRectAtTime(time, false);",
];

/** Rectangle size that wraps the text box plus padding. */
export const sourceRectSizeExpression = (
  textLayerName: string,
  addWidth: number,
  addHeight: number
): string => {
  const lines: string[] = ["// Mihirlayers callout: auto-size to the text box"];
  const prelude = sourceRectPrelude(textLayerName);
  for (let i = 0; i < prelude.length; i++) lines.push(prelude[i]);
  lines.push("[r.width + " + exprNumber(addWidth) + ", r.height + " + exprNumber(addHeight) + "]");
  return lines.join("\n");
};

/** Rectangle position that centres it on the text box, plus an optional shift. */
export const sourceRectPositionExpression = (
  textLayerName: string,
  shiftX: number,
  shiftY: number
): string => {
  const lines: string[] = ["// Mihirlayers callout: centre on the text box"];
  const prelude = sourceRectPrelude(textLayerName);
  for (let i = 0; i < prelude.length; i++) lines.push(prelude[i]);
  lines.push(
    "[r.left + r.width / 2 + " +
      exprNumber(shiftX) +
      ", r.top + r.height / 2 + " +
      exprNumber(shiftY) +
      "]"
  );
  return lines.join("\n");
};

/** Size of a badge's left accent bar: fixed width, text height plus padding. */
export const sourceRectBarSizeExpression = (
  textLayerName: string,
  barWidth: number,
  addHeight: number
): string => {
  const lines: string[] = ["// Mihirlayers badge: the accent bar follows the text height"];
  const prelude = sourceRectPrelude(textLayerName);
  for (let i = 0; i < prelude.length; i++) lines.push(prelude[i]);
  lines.push("[" + exprNumber(barWidth) + ", r.height + " + exprNumber(addHeight) + "]");
  return lines.join("\n");
};

/**
 * Position of that bar: flush with the plate's left edge, which sits `leftPad`
 * to the left of the text box.
 */
export const sourceRectBarPositionExpression = (
  textLayerName: string,
  leftPad: number,
  barWidth: number
): string => {
  const lines: string[] = ["// Mihirlayers badge: the accent bar sits on the plate's left edge"];
  const prelude = sourceRectPrelude(textLayerName);
  for (let i = 0; i < prelude.length; i++) lines.push(prelude[i]);
  lines.push(
    "[r.left - " +
      exprNumber(leftPad) +
      " + " +
      exprNumber(barWidth) +
      " / 2, r.top + r.height / 2]"
  );
  return lines.join("\n");
};

/**
 * Position of a callout helper layer relative to the label text layer.
 *
 * Reading the text layer's own `position` keeps every helper locked to the label:
 * no duplicate Latitude/Longitude sliders (so the expression cannot reference an
 * effect the helper does not own), no chance of the plate drifting away from the
 * text, and moving the label later moves its plate, leader and bar with it.
 *
 * `offsetX`/`offsetY` shift the helper back by the text's own offset — the leader
 * line and pin need the pin coordinate, which is where the text was *not* pushed
 * to.
 */
export const labelAnchorExpression = (
  textLayerName: string,
  offsetX: number,
  offsetY: number
): string => {
  const lines: string[] = ["// Mihirlayers callout: follow the label's own position"];
  lines.push("var p = thisComp.layer(" + quoteForExpression(textLayerName) + ").position;");
  lines.push("[p[0] + " + exprNumber(offsetX) + ", p[1] + " + exprNumber(offsetY) + "]");
  return lines.join("\n");
};
