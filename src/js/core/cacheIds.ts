/**
 * cacheIds.ts — pure helpers for cache-safe style identity.
 *
 * Tile PNGs are named `<styleId>_<tileSize>_<z>_<x>_<y>.png` on disk, so the
 * style id must:
 *
 *  1. never contain a secret (a MapTiler `?key=…` would otherwise land in every
 *     file name, in every folder listing, in shared screenshots, in backups),
 *  2. change when the style itself changes, so two different styles can never
 *     collide on one cached tile.
 *
 * No imports and no browser APIs, so `tools/verify-route.ts` can assert both
 * properties directly.
 */

/** Query parameters that carry credentials and must never reach a file name. */
const SECRET_PARAMS = ["key", "apikey", "api_key", "access_token", "token", "authkey"];

/**
 * Removes credential-bearing query parameters from a URL, keeping everything
 * else (path, other params, hash) so the value still identifies the style.
 */
export const stripUrlSecrets = (url: string): string => {
  if (!url) return "";
  const hashIndex = url.indexOf("#");
  const base = hashIndex >= 0 ? url.substring(0, hashIndex) : url;
  const queryIndex = base.indexOf("?");
  if (queryIndex < 0) return base;

  const path = base.substring(0, queryIndex);
  const query = base.substring(queryIndex + 1);
  const kept: string[] = [];
  const parts = query.split("&");

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const equals = part.indexOf("=");
    const name = (equals >= 0 ? part.substring(0, equals) : part).toLowerCase();
    let secret = false;
    for (let s = 0; s < SECRET_PARAMS.length; s++) {
      if (name === SECRET_PARAMS[s]) {
        secret = true;
        break;
      }
    }
    if (!secret) kept.push(part);
  }

  // A fully stripped query leaves no dangling "?".
  return kept.length > 0 ? path + "?" + kept.join("&") : path;
};

/** Lowercase, filesystem-safe token (`a-z0-9-_`), never empty. */
export const cacheSafeToken = (value: string): string => {
  const lowered = (value || "").toLowerCase();
  let out = "";
  let lastSep = false;

  for (let i = 0; i < lowered.length; i++) {
    const code = lowered.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isLetter = code >= 97 && code <= 122;
    const isUnderscore = code === 95;
    if (isDigit || isLetter) {
      out += lowered.charAt(i);
      lastSep = false;
    } else if (isUnderscore) {
      // Kept as-is: it is safe in a file name and separates tweak flags.
      out += "_";
      lastSep = false;
    } else if (!lastSep && out.length > 0) {
      out += "-";
      lastSep = true;
    }
  }

  while (out.length > 0 && (out.charAt(out.length - 1) === "-" || out.charAt(out.length - 1) === "_")) {
    out = out.substring(0, out.length - 1);
  }
  return out.length > 0 ? out : "style";
};

/** Short, stable, non-reversible hash (djb2, base 36). */
export const shortHash = (value: string): string => {
  let hash = 5381;
  const text = value || "";
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
};

/**
 * Cache id for a style: `<preset id>[_<variant>]_<hash of the secret-free URL>`.
 *
 * The hash is what makes two styles with the same preset id (two different
 * custom URLs, or a MapTiler style that changed upstream) use separate tiles,
 * and it is one-way, so no API key can be reconstructed from a PNG file name.
 */
export const styleCacheIdFor = (presetId: string, url: string, variant = ""): string => {
  const base = cacheSafeToken(presetId);
  const suffix = url ? shortHash(stripUrlSecrets(url)) : "";
  const variantToken = variant ? "_" + cacheSafeToken(variant) : "";
  return suffix ? base + variantToken + "-" + suffix : base + variantToken;
};
