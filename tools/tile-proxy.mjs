#!/usr/bin/env node
/**
 * tile-proxy.mjs — standalone loopback proxy for Mihirlayers.
 *
 * WHY THIS EXISTS
 * ---------------
 * On some AE installs `CEPHtmlEngine.exe` is firewalled from the internet while
 * `node.exe` is not, and `CEPHtmlEngine` can still reach `127.0.0.1`. This script
 * runs under plain Node, so its traffic is allowed, and the panel fetches
 * everything through it:
 *
 *     http://127.0.0.1:17420/proxy?url=<encodeURIComponent(upstream)>
 *
 * The panel's own in-process proxy (src/js/core/localProxy.ts) probes
 * `GET /health` on this port first and only starts its own server when nothing
 * answers here.
 *
 * ZERO DEPENDENCIES — built-ins only. Run with:
 *
 *     npm run proxy                       # or:
 *     node tools/tile-proxy.mjs
 *     MIHIRLAYERS_PROXY_PORT=18000 node tools/tile-proxy.mjs
 *
 * ENDPOINTS
 * ---------
 *   GET /health            200 {"ok":true}
 *   GET /proxy?url=<url>   streamed passthrough (status + Content-Type/-Encoding)
 *   OPTIONS *              204 preflight (incl. Private Network Access)
 */

import http from "node:http";
import https from "node:https";

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

const HOST = "127.0.0.1";
const PORT = Number(process.env.MIHIRLAYERS_PROXY_PORT || 17420) || 17420;
const MAX_REDIRECTS = 5;
const MAX_RETRIES = 1;
const RETRY_DELAY_MS = 250;
/**
 * Matches `src/js/core/localProxy.ts`: a tile that has not arrived in 10 s is
 * replaced by a retry while the map is still on screen. The old 30 s value made a
 * stalled connection outlast MapLibre's own patience, which is what left the
 * panel on a black canvas with Satellite / Esri styles.
 */
const UPSTREAM_TIMEOUT_MS = 10_000;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

const USER_AGENT =
  "Mihirlayers/0.1 (open-source After Effects map extension; +https://github.com/mihirlayers)";

/**
 * Shared keep-alive pools.
 *
 * A finalize run asks for dozens of tiles at once; opening a fresh TLS
 * connection per tile is what pushed `tiles.openfreemap.org` into ETIMEDOUT
 * under burst load. Reusing 16 sockets per protocol keeps the handshakes
 * amortised, which is the difference between "renders" and "times out".
 */
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

const RETRYABLE_CODES = new Set(["ETIMEDOUT", "ECONNRESET", "ECONNABORTED", "EPIPE"]);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  // CEF treats a file:// page as an opaque origin; without this the
  // request to 127.0.0.1 can be blocked by Private Network Access.
  "Access-Control-Allow-Private-Network": "true",
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const describeError = (error) => {
  const code = error && error.code ? String(error.code) : "";
  const message = error && error.message ? String(error.message) : String(error);
  return code ? `${code}: ${message}` : message;
};

const isRetryable = (error) => !!error && RETRYABLE_CODES.has(String(error.code));

const writeJson = (res, status, body) => {
  const text = JSON.stringify(body);
  if (!res.headersSent) {
    res.writeHead(status, {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
      "Cache-Control": "no-store",
    });
  }
  res.end(text);
};

const log = (...parts) => {
  const stamp = new Date().toISOString().slice(11, 19);
  console.log(`[${stamp}]`, ...parts);
};

/* -------------------------------------------------------------------------- */
/* Upstream forwarding                                                        */
/* -------------------------------------------------------------------------- */

const forward = (targetUrl, res, redirectsLeft, attempt = 0) => {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    writeJson(res, 400, { error: `invalid url: ${targetUrl}` });
    return;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    writeJson(res, 400, { error: `unsupported protocol: ${parsed.protocol}` });
    return;
  }

  const isHttps = parsed.protocol === "https:";
  const transport = isHttps ? https : http;

  let request;
  try {
    request = transport.get(
      parsed.toString(),
      {
        // Reuse pooled connections (see the agents above).
        agent: isHttps ? httpsAgent : httpAgent,
        // IPv4 only: IPv6 routes are frequently blocked on these machines and
        // show up as `connect EACCES <ipv6>:443`.
        family: 4,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "*/*",
          "Accept-Encoding": "identity",
        },
      },
      (upstream) => {
        const status = upstream.statusCode ?? 502;
        const location = upstream.headers.location;

        if (REDIRECT_CODES.has(status) && location && redirectsLeft > 0) {
          upstream.resume();
          let next;
          try {
            next = new URL(location, parsed).toString();
          } catch {
            writeJson(res, 502, { error: `bad redirect target: ${location}` });
            return;
          }
          forward(next, res, redirectsLeft - 1, 0);
          return;
        }

        const headers = { ...CORS_HEADERS, "Cache-Control": "no-store" };
        if (upstream.headers["content-type"]) {
          headers["Content-Type"] = upstream.headers["content-type"];
        }
        if (upstream.headers["content-encoding"]) {
          headers["Content-Encoding"] = upstream.headers["content-encoding"];
        }
        if (typeof upstream.headers["content-length"] === "string") {
          headers["Content-Length"] = upstream.headers["content-length"];
        }

        if (!res.headersSent) res.writeHead(status, headers);
        upstream.pipe(res);
        upstream.on("error", (error) => {
          log("upstream stream error:", describeError(error));
          res.destroy();
        });
      }
    );
  } catch (error) {
    log("request setup failed:", describeError(error));
    writeJson(res, 502, { error: describeError(error) });
    return;
  }

  request.on("error", (error) => {
    const message = describeError(error);

    // One transparent retry for transient network failures. Only safe while
    // nothing has been written to the client yet (no partial body sent).
    if (isRetryable(error) && attempt < MAX_RETRIES && !res.headersSent) {
      log(`retry ${attempt + 1}/${MAX_RETRIES} after ${message} (${targetUrl})`);
      setTimeout(() => forward(targetUrl, res, redirectsLeft, attempt + 1), RETRY_DELAY_MS);
      return;
    }

    log("upstream failed:", message, `(${targetUrl})`);
    writeJson(res, 502, { error: message });
  });

  request.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    request.destroy(Object.assign(new Error("upstream timed out"), { code: "ETIMEDOUT" }));
  });
};

/* -------------------------------------------------------------------------- */
/* Server                                                                     */
/* -------------------------------------------------------------------------- */

const server = http.createServer((req, res) => {
  const method = (req.method || "GET").toUpperCase();
  const url = String(req.url || "");

  if (method === "OPTIONS") {
    res.writeHead(204, { ...CORS_HEADERS, "Access-Control-Max-Age": "600", "Content-Length": "0" });
    res.end();
    return;
  }

  if (method !== "GET" && method !== "HEAD") {
    writeJson(res, 405, { error: "only GET is proxied" });
    return;
  }

  if (url === "/health" || url.startsWith("/health?")) {
    writeJson(res, 200, { ok: true, port: PORT });
    return;
  }

  if (url.startsWith("/proxy")) {
    const marker = url.indexOf("url=");
    if (marker < 0) {
      writeJson(res, 400, { error: "missing url parameter" });
      return;
    }

    let target;
    try {
      target = decodeURIComponent(url.slice(marker + 4));
    } catch {
      writeJson(res, 400, { error: "url parameter is not valid percent-encoding" });
      return;
    }
    if (!target) {
      writeJson(res, 400, { error: "missing url parameter" });
      return;
    }

    forward(target, res, MAX_REDIRECTS);
    return;
  }

  writeJson(res, 404, {
    error: `unknown path ${url} — use /health or /proxy?url=<encoded>`,
  });
});

server.on("error", (error) => {
  const message = describeError(error);
  console.error(`\nMihirlayers proxy could not listen on ${HOST}:${PORT} — ${message}`);
  if (error && error.code === "EADDRINUSE") {
    console.error("Another instance is probably already running; the panel will use it.");
  }
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  log(`Mihirlayers tile proxy listening on http://${HOST}:${PORT}`);
  log(`health: http://${HOST}:${PORT}/health`);
  log(`proxy : http://${HOST}:${PORT}/proxy?url=<encoded>`);
});

const shutdown = (signal) => {
  log(`${signal} — closing proxy`);
  server.close(() => process.exit(0));
  httpAgent.destroy();
  httpsAgent.destroy();
  // Do not hang forever on keep-alive sockets.
  setTimeout(() => process.exit(0), 1500).unref();
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
