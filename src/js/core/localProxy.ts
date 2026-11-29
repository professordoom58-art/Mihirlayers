/**
 * localProxy.ts — loopback HTTP proxy for MapLibre/geocoder traffic inside CEP.
 *
 * WHY
 * ---
 * The Mihirlayers panel runs from `file://` inside CEF. Its `fetch()`/XHR stack
 * can fail direct `https://` requests with `AJAXError: Failed to fetch (0)`:
 * CEF reports status 0 for TLS/redirect/CORS failures, which tells us nothing
 * and leaves MapLibre with an empty canvas.
 *
 * So, when (and only when) Node is available — i.e. inside CEP with
 * `--enable-nodejs` — we start a tiny HTTP server on 127.0.0.1 with an
 * ephemeral port, and rewrite every external request to
 * `http://127.0.0.1:<port>/proxy?url=<encoded>`. Node's own `https` module does
 * the real fetching, so none of CEF's TLS/CORS behaviour is involved.
 *
 * EVERYTHING IS OPTIONAL
 * ----------------------
 * In a plain browser (`npm run dev`) `http.createServer` does not exist, so
 * `startLocalProxy()` resolves to null, `proxify()` is the identity function and
 * MapLibre talks to the network directly. No caller needs to branch.
 */

import { buffer, http, https } from "../lib/cep/node";

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

const PROXY_PATH = "/proxy";
const MAX_REDIRECTS = 5;

/**
 * Per-attempt ceiling for one upstream request.
 *
 * 10 s is deliberate: MapLibre gives a tile roughly that long before it gives up
 * on its own, and a shorter ceiling means a dead socket is replaced by a retry
 * while the map is still on screen. The old 20 s value made a stalled connection
 * outlast MapLibre's own patience, so the panel sat on a black canvas.
 */
const UPSTREAM_TIMEOUT_MS = 10_000;

/** One retry: a dropped keep-alive socket almost always succeeds immediately. */
const UPSTREAM_RETRIES = 1;

/**
 * Errors worth retrying. They are connection-level failures (a socket the server
 * already closed, or a connect that timed out), not protocol answers: retrying an
 * HTTP 500 or a DNS "no such host" only wastes the user's time.
 */
const RETRYABLE_ERROR_CODES: string[] = ["ETIMEDOUT", "ECONNRESET"];

/**
 * Upstream sockets kept alive per protocol.
 *
 * Without keep-alive every tile opened a fresh TCP+TLS connection (dozens per
 * screenful), which on Windows is both slow and a common source of handshake
 * stalls. 16 slots covers MapLibre's 6–12 concurrent tile requests at every zoom.
 */
const MAX_UPSTREAM_SOCKETS = 16;

const USER_AGENT =
  "Mihirlayers/0.1 (open-source After Effects map extension; +https://github.com/mihirlayers)";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  // Chrome's Private Network Access check: a file:// (opaque) document asking
  // for http://127.0.0.1 needs this on the preflight or the request is dropped.
  "Access-Control-Allow-Private-Network": "true",
};

/* -------------------------------------------------------------------------- */
/* State                                                                      */
/* -------------------------------------------------------------------------- */

export interface LocalProxyInfo {
  port: number;
  /** `http://127.0.0.1:<port>` — no trailing slash. */
  baseUrl: string;
  /** True when an external `tools/tile-proxy.mjs` is serving the port. */
  external: boolean;
}

interface NodeRequestLike {
  headersSent?: boolean;
  writeHead(status: number, headers?: Record<string, string>): void;
  end(body?: string): void;
  pipe(destination: unknown): void;
  resume(): void;
  destroy?(): void;
  on(event: string, handler: (value: never) => void): void;
}

let info: LocalProxyInfo | null = null;
let starting: Promise<LocalProxyInfo | null> | null = null;
let errorHandler: ((message: string) => void) | null = null;
let shuttingDown = false;

/** True once the loopback server is listening. */
export const isLocalProxyActive = (): boolean => info !== null;

export const getLocalProxyBaseUrl = (): string | null => (info ? info.baseUrl : null);

/**
 * Receives every upstream failure (DNS, firewall, TLS, timeout) so the panel can
 * show the real cause instead of CEF's meaningless status 0.
 */
export const setLocalProxyErrorHandler = (handler: ((message: string) => void) | null): void => {
  errorHandler = handler;
};

const reportError = (message: string): void => {
  if (!errorHandler) return;
  try {
    errorHandler(message);
  } catch (error) {
    /* a broken handler must never break the proxy */
  }
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const canStart = (): boolean => {
  if (typeof window === "undefined") return false;
  // `window.cep_node` exists only in CEP; the module functions are the real proof
  // that Node is available (dev browser / plain page has stubs).
  if (!window.cep && !window.cep_node) return false;
  return typeof http.createServer === "function" && typeof https.get === "function";
};

/**
 * Port of the standalone `tools/tile-proxy.mjs` (`npm run proxy`).
 *
 * On machines where `CEPHtmlEngine.exe` is firewalled but `node.exe` is not, that
 * external process is the only thing that can reach the internet, so we prefer
 * it whenever it answers `/health`.
 */
export const EXTERNAL_PROXY_PORT = 17420;

const EXTERNAL_PROXY_HEALTH_TIMEOUT_MS = 300;

/** The external proxy honours MIHIRLAYERS_PROXY_PORT; mirror that here. */
const resolveExternalProxyPort = (): number => {
  try {
    const nodeProcess = (window as unknown as {
      cep_node?: { process?: { env?: Record<string, string | undefined> } };
      process?: { env?: Record<string, string | undefined> };
    });
    const env = nodeProcess.cep_node?.process?.env ?? nodeProcess.process?.env ?? {};
    const configured = Number(env.MIHIRLAYERS_PROXY_PORT);
    if (isFinite(configured) && configured > 0) return configured;
  } catch (error) {
    /* no process env available */
  }
  return EXTERNAL_PROXY_PORT;
};

/** True when `GET /health` on the given loopback port answers 200. */
const probeExternalProxy = (port: number, timeoutMs: number): Promise<boolean> => {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let request: ReturnType<typeof http.get>;
    try {
      request = http.get(
        { host: "127.0.0.1", port, path: "/health", family: 4, timeout: timeoutMs },
        (response) => {
          const status = (response as { statusCode?: number }).statusCode ?? 0;
          // Drain and discard the tiny JSON body so the socket can close.
          (response as unknown as { resume(): void }).resume();
          settle(status === 200);
        }
      );
    } catch (error) {
      settle(false);
      return;
    }

    request.on("error", () => settle(false));
    // `timeout` above only sets the socket timeout; destroy explicitly so a
    // firewall drop cannot stall panel start-up.
    request.setTimeout(timeoutMs, () => {
      request.destroy();
      settle(false);
    });
  });
};

const errorText = (error: unknown): string => {
  const candidate = error as { code?: string; message?: string } | null;
  const code = candidate && candidate.code ? candidate.code : "";
  const message = candidate && candidate.message ? candidate.message : String(error);
  return code ? code + ": " + message : message;
};

const writeJson = (res: NodeRequestLike, status: number, body: unknown): void => {
  const text = JSON.stringify(body);
  if (!res.headersSent) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(buffer.Buffer.byteLength(text)),
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    });
  }
  res.end(text);
};

/**
 * Ends a proxy response that can no longer become a valid answer.
 *
 * Two different situations, both of which must never leave the client hanging:
 * - nothing sent yet → a real 502 the browser can report
 * - body already streaming → destroy the socket, so CEF/XHR sees a failed
 *   transfer instead of waiting forever for a Content-Length that never arrives.
 */
const abortResponse = (res: NodeRequestLike, message: string): void => {
  if (res.headersSent) {
    try {
      if (typeof res.destroy === "function") {
        res.destroy();
        return;
      }
      res.end();
    } catch (error) {
      /* socket already gone */
    }
    return;
  }
  writeJson(res, 502, { error: message });
};

/* -------------------------------------------------------------------------- */
/* Upstream forwarding                                                        */
/* -------------------------------------------------------------------------- */

interface UpstreamResponseLike {
  statusCode?: number;
  headers: Record<string, string | string[] | undefined>;
  pipe(destination: unknown): void;
  resume(): void;
  destroy?(error?: Error): void;
  on(event: string, handler: (value: never) => void): void;
}

/* -------------------------------------------------------------------------- */
/* Shared upstream agents                                                     */
/* -------------------------------------------------------------------------- */

/*
 * Both agents are created lazily: `new http.Agent()` does not exist in the dev
 * browser (the module stubs are `{}`), and `forward()` is only ever reached from
 * the in-process server, which only exists inside CEP.
 */
let httpAgentInstance: InstanceType<typeof http.Agent> | null = null;
let httpsAgentInstance: InstanceType<typeof https.Agent> | null = null;

const getHttpAgent = (): InstanceType<typeof http.Agent> => {
  if (!httpAgentInstance) {
    httpAgentInstance = new http.Agent({ keepAlive: true, maxSockets: MAX_UPSTREAM_SOCKETS });
  }
  return httpAgentInstance;
};

const getHttpsAgent = (): InstanceType<typeof https.Agent> => {
  if (!httpsAgentInstance) {
    httpsAgentInstance = new https.Agent({ keepAlive: true, maxSockets: MAX_UPSTREAM_SOCKETS });
  }
  return httpsAgentInstance;
};

const isRetryable = (code: string): boolean => {
  for (let i = 0; i < RETRYABLE_ERROR_CODES.length; i++) {
    if (RETRYABLE_ERROR_CODES[i] === code) return true;
  }
  return false;
};

const errorCode = (error: unknown): string => {
  const candidate = error as { code?: string } | null;
  return candidate && candidate.code ? candidate.code : "";
};

const forward = (
  targetUrl: string,
  res: NodeRequestLike,
  redirectsLeft: number,
  retriesLeft: number = UPSTREAM_RETRIES
): void => {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch (error) {
    writeJson(res, 400, { error: "invalid url: " + targetUrl });
    return;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    writeJson(res, 400, { error: "unsupported protocol: " + parsed.protocol });
    return;
  }

  const isHttps = parsed.protocol === "https:";
  const transport = isHttps ? https : http;

  let request: ReturnType<typeof http.get>;
  try {
    request = transport.get(
      parsed.toString(),
      {
        // Force IPv4. CEF/AE machines often resolve AAAA records first and then
        // fail with `connect EACCES <ipv6>:443`, which looks like a dead network
        // even though IPv4 works fine. `family: 4` pins the lookup to A records.
        family: 4,
        // Keep-alive: a screenful of tiles reuses a handful of sockets instead of
        // opening (and handshaking) one per tile.
        agent: (isHttps ? getHttpsAgent() : getHttpAgent()) as never,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "*/*",
          // Ask for uncompressed bytes: we pipe them through untouched and do not
          // want a half-forwarded Content-Encoding to confuse the renderer.
          "Accept-Encoding": "identity",
        },
      },
      (upstream) => {
        const response = upstream as unknown as UpstreamResponseLike;
        const status = response.statusCode ?? 502;
        const location = response.headers.location;

        const isRedirect =
          status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
        if (isRedirect && typeof location === "string" && location.length > 0 && redirectsLeft > 0) {
          response.resume();
          let next: string;
          try {
            next = new URL(location, parsed).toString();
          } catch (error) {
            writeJson(res, 502, { error: "bad redirect target: " + location });
            return;
          }
          forward(next, res, redirectsLeft - 1, retriesLeft);
          return;
        }

        const headers: Record<string, string> = {
          "Cache-Control": "no-store",
          ...CORS_HEADERS,
        };
        const contentType = response.headers["content-type"];
        if (typeof contentType === "string") headers["Content-Type"] = contentType;
        // Forwarded verbatim: the body is piped untouched, so whatever the host
        // said about the encoding is still true for the browser.
        const contentEncoding = response.headers["content-encoding"];
        if (typeof contentEncoding === "string") headers["Content-Encoding"] = contentEncoding;

        /*
         * A mid-body failure (server reset, TLS teardown, DNS change) surfaces on
         * the *response* stream, never on the request. Without this listener the
         * pipe simply stops: the browser keeps the half-finished response open and
         * MapLibre waits for a tile that will never arrive.
         */
        response.on("error", (error: unknown) => {
          const message = errorText(error);
          reportError("Network request failed - " + message);
          try {
            if (typeof response.destroy === "function") response.destroy();
          } catch (destroyError) {
            /* already destroyed */
          }
          abortResponse(res, message);
        });

        if (!res.headersSent) res.writeHead(status, headers);
        response.pipe(res);
      }
    );
  } catch (error) {
    writeJson(res, 502, { error: errorText(error) });
    return;
  }

  request.on("error", (error: unknown) => {
    const code = errorCode(error);
    const message = errorText(error);

    // A dropped keep-alive socket / a connect timeout is worth exactly one more
    // attempt, and only while the client has not started receiving a body yet.
    if (retriesLeft > 0 && !res.headersSent && isRetryable(code)) {
      reportError("Retrying after " + message);
      forward(targetUrl, res, redirectsLeft, retriesLeft - 1);
      return;
    }

    reportError("Network request failed - " + message);
    abortResponse(res, message);
  });

  request.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    request.destroy(Object.assign(new Error("upstream timed out"), { code: "ETIMEDOUT" }));
  });

  /*
   * The panel side can vanish mid-tile (MapLibre drops tiles on a zoom change, or
   * the user closes the panel). Free the upstream socket instead of leaving it
   * half-read on a keep-alive agent, where it would block a slot in the pool.
   */
  res.on("error", () => {
    try {
      request.destroy();
    } catch (error) {
      /* already gone */
    }
  });
  res.on("close", () => {
    try {
      request.destroy();
    } catch (error) {
      /* already gone */
    }
  });
};

/* -------------------------------------------------------------------------- */
/* Server                                                                     */
/* -------------------------------------------------------------------------- */

interface IncomingLike {
  method?: string;
  url?: string;
}

const handleRequest = (req: IncomingLike, res: NodeRequestLike): void => {
  const method = (req.method || "GET").toUpperCase();
  const url = String(req.url || "");

  if (method === "OPTIONS") {
    if (!res.headersSent) {
      res.writeHead(204, {
        ...CORS_HEADERS,
        "Access-Control-Max-Age": "600",
        "Content-Length": "0",
      });
    }
    res.end();
    return;
  }

  if (method !== "GET") {
    writeJson(res, 405, { error: "only GET is proxied" });
    return;
  }

  if (url.indexOf(PROXY_PATH) !== 0) {
    // A relative asset URL in a style resolved against the proxy URL itself
    // (`http://127.0.0.1:<port>/sprite.png`). Say so instead of 404-ing blindly.
    writeJson(res, 502, {
      error:
        "proxy received a non-proxy path (" +
        url +
        "); the style probably uses relative asset URLs, which must be absolute to be proxied",
    });
    return;
  }

  const marker = url.indexOf("url=");
  const encoded = marker >= 0 ? url.substring(marker + 4) : "";
  if (!encoded) {
    writeJson(res, 400, { error: "missing url parameter" });
    return;
  }

  let target: string;
  try {
    target = decodeURIComponent(encoded);
  } catch (error) {
    writeJson(res, 400, { error: "url parameter is not valid percent-encoding" });
    return;
  }

  forward(target, res, MAX_REDIRECTS);
};

const closeOnUnload = (server: { close(): void }): void => {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  window.addEventListener("beforeunload", () => {
    shuttingDown = true;
    try {
      server.close();
    } catch (error) {
      /* already closed */
    }
    disposeAgents();
    info = null;
  });
};

/** Tears down the keep-alive pools so no sockets outlive the panel. */
const disposeAgents = (): void => {
  try {
    if (httpAgentInstance) httpAgentInstance.destroy();
  } catch (error) {
    /* nothing to free */
  }
  try {
    if (httpsAgentInstance) httpsAgentInstance.destroy();
  } catch (error) {
    /* nothing to free */
  }
  httpAgentInstance = null;
  httpsAgentInstance = null;
};

/**
 * Starts the loopback proxy once. Resolves with the port info, or null when
 * Node is unavailable (dev browser) or the port could not be bound.
 */
/**
 * Starts the loopback proxy once, or adopts the standalone one.
 *
 * Order of preference:
 *   1. `tools/tile-proxy.mjs` on 127.0.0.1:17420 (CEPHtmlEngine may be firewalled
 *      while node.exe is not, so this is the only working path on such hosts).
 *   2. an in-process Node server on an ephemeral port.
 *   3. null — no Node at all (dev browser), so `proxify()` stays an identity
 *      function.
 */
export const startLocalProxy = (): Promise<LocalProxyInfo | null> => {
  if (info) return Promise.resolve(info);
  if (starting) return starting;

  if (!canStart()) {
    starting = Promise.resolve(null);
    return starting;
  }

  starting = (async (): Promise<LocalProxyInfo | null> => {
    const externalPort = resolveExternalProxyPort();
    if (await probeExternalProxy(externalPort, EXTERNAL_PROXY_HEALTH_TIMEOUT_MS)) {
      info = {
        port: externalPort,
        baseUrl: "http://127.0.0.1:" + externalPort,
        external: true,
      };
      return info;
    }

    return await startInProcessProxy();
  })();

  return starting;
};

/** Binds an ephemeral loopback port in the panel's own Node context. */
const startInProcessProxy = (): Promise<LocalProxyInfo | null> => {
  return new Promise<LocalProxyInfo | null>((resolve) => {
    let settled = false;
    const settle = (value: LocalProxyInfo | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let server: ReturnType<typeof http.createServer>;
    try {
      server = http.createServer((req, res) =>
        handleRequest(req as unknown as IncomingLike, res as unknown as NodeRequestLike)
      );
    } catch (error) {
      reportError("Could not create the local proxy: " + errorText(error));
      settle(null);
      return;
    }

    server.on("error", (error: unknown) => {
      reportError("Local proxy failed to start: " + errorText(error));
      settle(null);
    });

    // Port 0 => the OS picks a free ephemeral port.
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      if (!port) {
        reportError("Local proxy did not report a port");
        settle(null);
        return;
      }
      if (shuttingDown) {
        try {
          server.close();
        } catch (error) {
          /* ignore */
        }
        settle(null);
        return;
      }
      info = { port, baseUrl: "http://127.0.0.1:" + port, external: false };
      closeOnUnload(server);
      settle(info);
    });
  });
};

/** Alias used by call sites that only want "make sure it is up". */
export const ensureLocalProxy = startLocalProxy;

/* -------------------------------------------------------------------------- */
/* URL rewriting                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Rewrites an absolute http(s) URL to go through the loopback proxy.
 * Returns the input unchanged when the proxy is inactive or the URL is already
 * local / not http(s) (data:, blob:, maplibre:// …).
 */
export const proxify = (url: string): string => {
  if (!info || !url) return url;
  if (url.indexOf(info.baseUrl) === 0) return url;
  if (url.indexOf("http://") !== 0 && url.indexOf("https://") !== 0) return url;
  return info.baseUrl + PROXY_PATH + "?url=" + encodeURIComponent(url);
};

/** MapLibre `transformRequest` callback (preview map and tile renderers). */
export const proxyTransformRequest = (url: string): { url: string } => ({ url: proxify(url) });

export const resetLocalProxyForTests = (): void => {
  info = null;
  starting = null;
  errorHandler = null;
  shuttingDown = false;
  disposeAgents();
};
