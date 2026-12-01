import { createHash, timingSafeEqual } from "node:crypto";
import { WorkbenchPortalGrants, portalCsp, renderPortalPage } from "./workbench-portal";
import { NAV_DIAG_BOOTSTRAP_BEACON, parseNavDiag, type NavDiagRecord } from "../../../shared/nav-diag";
import type { DiagnosticLogValue } from "../../../shared/diagnostic-log";
import staticAssets from "../../../shared/static-assets.json";
import type { SpaceSurfaceView } from "../../../shared/space-host";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { publicWorkbenchHttpError } from "./workbench-public-error";
import { WorkbenchStateEvents, type WorkbenchStateEventsOptions } from "./workbench-events";
import { diagnosticCorrelation, diagnosticNested } from "../diagnostics/operation-log";
import { DIAGNOSTIC_LOG_MAX_CONTEXT_CHARS } from "../diagnostics/rotating-log";
import { MAX_SPACE_ICON_FILE_BYTES } from "../../../shared/space-icon";
import { MAX_WORKBENCH_SHARE_BASE64 } from "../../../shared/workbench-product";
import { WORKBENCH_API_METHODS, WORKBENCH_QUIET_READS, type WorkbenchApiMethod } from "../../../shared/workbench";

export const WORKBENCH_API_PREFIX = "/api/workbench/";
export { WORKBENCH_API_METHODS };
export type { WorkbenchApiMethod };

/** Ordinary JSON methods stay at the icon-file bound. */
export const WORKBENCH_HTTP_BODY_LIMIT = MAX_SPACE_ICON_FILE_BYTES;
/** share.previewImport request: 8MiB binary as base64 plus a small JSON envelope. */
export const WORKBENCH_PRODUCT_SHARE_JSON_OVERHEAD = 64 * 1024;
export const WORKBENCH_PRODUCT_SHARE_BODY_LIMIT = MAX_WORKBENCH_SHARE_BASE64 + WORKBENCH_PRODUCT_SHARE_JSON_OVERHEAD;
const HOST = "127.0.0.1";
/** https://fetch.spec.whatwg.org/#port-blocking */
const WHATWG_FETCH_BLOCKED_PORTS = new Set<number>([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512,
  513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719,
  1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697,
  10080,
]);
/** Initial listen(0) only: close an unexposed forbidden assignment and try again. */
const INITIAL_LOOPBACK_BIND_ATTEMPTS = 8;

export function isForbiddenFetchPort(port: number): boolean {
  return WHATWG_FETCH_BLOCKED_PORTS.has(port);
}

export interface ViewBootstrap {
  setCookies: string[];
  location: string;
}

export interface WorkbenchHttpRuntime {
  diagnosticLog?: import("../diagnostics/rotating-log").DiagnosticLogger;
  cookieName(): string;
  sessionCookie(): string;
  sessionEquals(value: string): boolean;
  consumeBootstrapToken(token: string): boolean;
  hostBearerEquals(value: string): boolean;
  supervisorOrigin(): string;
  managerOrigin(): string | null;
  isWorkspaceOrigin(origin: string): boolean;
  dispatch(method: WorkbenchApiMethod, payload: unknown): Promise<unknown>;
  workbenchSurface(channel: string): SpaceSurfaceView | null;
  viewEntry(
    spaceId: string,
    generation: string,
    epoch?: string | null,
  ): Promise<ViewBootstrap | { status: number; message: string }>;
  mintHandoff(): string;
  /** Read the validated supervisor workbench browser asset; null or failure means unavailable. */
  readWorkbenchAppAsset(): Buffer | string | null;
  readWorkbenchStaticAsset(file: string): Buffer | string | null;
  /** Private LLM delegation registration and per-owned-run transport. */
  /** Private Creator scoped channel for the trusted main-space identity. */
  handleCreatorRequest?(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Private Control scoped channel for the trusted main-space identity. */
  handleControlRequest?(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

const STATIC_ASSET_SET: ReadonlySet<string> = new Set(staticAssets.files);

/** Asset file names end in `.<first-12-hex-of-SHA-1>.webp`; that content hash is the etag. */
function staticAssetHash(file: string): string {
  const match = /\.([a-f0-9]{12})\.webp$/.exec(file);
  if (!match) throw new Error(`static asset ${file} carries no content hash`);
  return match[1]!;
}

const portalGrants = new WeakMap<WorkbenchHttpRuntime, WorkbenchPortalGrants>();
function portals(host: WorkbenchHttpRuntime): WorkbenchPortalGrants {
  let store = portalGrants.get(host);
  if (!store) { store = new WorkbenchPortalGrants(); portalGrants.set(host, store); }
  return store;
}

export interface WorkbenchHttpServer {
  server: Server;
  origin: string;
  close(): Promise<void>;
}

export function expectedAuthCookieName(authority: string): string {
  const digest = createHash("sha256").update(authority).digest();
  const b64 = digest.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  return `dsh-auth-${b64}`;
}


function closeUnexposed(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      server.close();
      resolve();
      return;
    }
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function listenLoopback(server: Server, port: number): Promise<number> {
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once("error", onError);
      server.listen(port, HOST, () => {
        server.off("error", onError);
        resolve();
      });
    });
  } catch (error) {
    await closeUnexposed(server).catch(() => undefined);
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeUnexposed(server);
    throw new Error("supervisor did not bind 127.0.0.1");
  }
  return address.port;
}

/**
 * Initial Supervisor loopback bind only. Explicit ports keep their identity;
 * listen(0) may filter an unexposed WHATWG-blocked OS assignment.
 */
export async function bindInitialLoopbackHttp(
  open: () => Server,
  requestedPort = 0,
): Promise<{ server: Server; port: number }> {
  if (requestedPort !== 0) {
    if (isForbiddenFetchPort(requestedPort)) {
      throw new Error(
        `supervisor port ${requestedPort} is blocked by Fetch (https://fetch.spec.whatwg.org/#port-blocking)`,
      );
    }
    const server = open();
    const port = await listenLoopback(server, requestedPort);
    return { server, port };
  }

  for (let attempt = 0; attempt < INITIAL_LOOPBACK_BIND_ATTEMPTS; attempt += 1) {
    const server = open();
    const port = await listenLoopback(server, 0);
    if (!isForbiddenFetchPort(port)) return { server, port };
    await closeUnexposed(server);
  }
  throw new Error("supervisor could not bind a browser-safe loopback port");
}

export interface WorkbenchHttpOptions {
  events?: WorkbenchStateEventsOptions;
}

export async function startWorkbenchHttp(
  host: WorkbenchHttpRuntime,
  port = 0,
  options: WorkbenchHttpOptions = {},
): Promise<WorkbenchHttpServer> {
  const events = new WorkbenchStateEvents(() => host.dispatch("state", {}), options.events, host.diagnosticLog);
  const bound = await bindInitialLoopbackHttp(
    () => {
      // Authority-bound cookies from other local DSH ports share this host's Cookie header.
      const server = createServer({ maxHeaderSize: 64 * 1024 }, (req, res) => {
        void handleRequest(host, events, req, res);
      });
      // State streams disable their own socket timeout; ordinary reads keep 65 s headroom.
      server.keepAliveTimeout = 65_000;
      return server;
    },
    port,
  );
  const origin = `http://${HOST}:${bound.port}`;
  return {
    server: bound.server,
    origin,
    close: () =>
      new Promise((resolveClose) => {
        events.close();
        bound.server.close(() => resolveClose());
        setTimeout(resolveClose, 2000).unref();
      }),
  };
}

async function handleRequest(
  host: WorkbenchHttpRuntime,
  events: WorkbenchStateEvents,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const origin = host.supervisorOrigin();
    const url = new URL(req.url ?? "/", origin);
    if (!hostAllowed(req, origin)) {
      deny(res, 403, "workbench/forbidden", "Host is not the supervisor loopback entry.");
      return;
    }
    if (await host.handleCreatorRequest?.(req, res)) return;
    if (await host.handleControlRequest?.(req, res)) return;
    if (req.method === "OPTIONS") {
      if (!originAllowed(req, host, { allowMissing: false })) {
        deny(res, 403, "workbench/forbidden", "Origin is not allowed.");
        return;
      }
      res.writeHead(204, corsHeaders(req, host));
      res.end();
      return;
    }

    if (url.pathname === "/bootstrap" || url.pathname.startsWith("/bootstrap/")) {
      if (req.method !== "GET") {
        deny(res, 405, "workbench/invalid-input", "Use GET to exchange a bootstrap token.");
        return;
      }
      const token = url.pathname.startsWith("/bootstrap/")
        ? decodeURIComponent(url.pathname.slice("/bootstrap/".length))
        : url.searchParams.get("token") ?? "";
      const native = url.searchParams.get("native");
      if (native !== null && (!/^[a-f0-9]{32}$/.test(native) || url.searchParams.getAll("native").length !== 1)) {
        deny(res, 400, "workbench/invalid-input", "Invalid native presentation channel."); return;
      }
      exchangeBootstrap(host, req, res, token, native);
      return;
    }
    if (url.pathname === "/" && url.searchParams.has("token")) {
      if (req.method !== "GET") {
        deny(res, 405, "workbench/invalid-input", "Use GET to exchange a bootstrap token.");
        return;
      }
      exchangeBootstrap(host, req, res, url.searchParams.get("token") ?? "");
      return;
    }

    if (url.pathname === "/internal/portal" && req.method === "POST") {
      if (!hostBearerOk(host, req) || headerOrigin(req) !== host.supervisorOrigin()) {
        deny(res, 403, "workbench/forbidden", "Only the owning Host can issue a presentation entry."); return;
      }
      try {
        const body = await readJsonBody(req, 1024);
        json(res, 200, { path: "/portal-bootstrap/" + portals(host).mint(body.payload) });
      } catch (error) {
        deny(res, error instanceof BodyLimitError ? 413 : 400, "workbench/invalid-input", "Invalid, duplicate or unavailable presentation entry.");
      }
      return;
    }
    if (url.pathname.startsWith("/portal-bootstrap/") && req.method === "GET") {
      if (req.headers["sec-fetch-site"] === "cross-site" ||
          headerOrigin(req) && headerOrigin(req) !== host.supervisorOrigin()) {
        deny(res, 403, "workbench/forbidden", "This host requires a same-site view transport."); return;
      }
      const audience = portals(host).consume(url.pathname.slice("/portal-bootstrap/".length));
      if (!audience) { deny(res, 401, "workbench/unauthorized", "Presentation entry expired or already used."); return; }
      res.writeHead(303, { location: "/portal/" + audience.channel, "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "set-cookie": `${host.cookieName()}=${host.sessionCookie()}; Path=/; HttpOnly; SameSite=Strict` });
      res.end(); return;
    }
    if (/^\/native\/[a-f0-9]{32}$/.test(url.pathname) && req.method === "GET") {
      if (!sessionOk(host, req) || req.headers["sec-fetch-site"] === "cross-site" ||
          headerOrigin(req) && headerOrigin(req) !== host.supervisorOrigin()) {
        deny(res, 403, "workbench/forbidden", "An authenticated native presentation is required."); return;
      }
      const manager = host.managerOrigin();
      if (!manager) { deny(res, 503, "workbench/unavailable", "The workbench is not running."); return; }
      const audience = { parentOrigin: host.supervisorOrigin(), channel: url.pathname.slice("/native/".length) };
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
        "content-security-policy": portalCsp(audience).replace(/frame-ancestors .+$/, "frame-ancestors 'none'") });
      res.end(renderPortalPage(audience, true)); return;
    }
    if (url.pathname.startsWith("/portal/") && req.method === "GET") {
      const audience = portals(host).page(url.pathname.slice("/portal/".length));
      if (!sessionOk(host, req) || !audience) { deny(res, 401, "workbench/unauthorized", "Presentation entry is unavailable."); return; }
      const manager = host.managerOrigin();
      if (!manager) { deny(res, 503, "workbench/unavailable", "The workbench is not running."); return; }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
        "referrer-policy": "no-referrer", "content-security-policy": portalCsp(audience) });
      res.end(renderPortalPage(audience)); return;
    }

    if (url.pathname === "/internal/bootstrap" && req.method === "POST") {
      handleInternalBootstrap(host, req, res);
      return;
    }

    if (url.pathname.startsWith("/view/")) {
      if (req.method !== "GET") {
        deny(res, 405, "workbench/invalid-input", "View entry is GET only.");
        return;
      }
      await handleView(host, req, res, url);
      return;
    }

    if (url.pathname === "/assets/workbench-app.js") {
      if (req.method !== "GET") {
        deny(res, 405, "workbench/invalid-input", "The workbench asset is GET only.");
        return;
      }
      if (!sessionOk(host, req)) {
        deny(res, 401, "workbench/unauthorized", "Authentication is required.");
        return;
      }
      let asset: Buffer | string | null = null;
      try {
        asset = host.readWorkbenchAppAsset();
      } catch {
        asset = null;
      }
      if (!asset || asset.length === 0) {
        deny(res, 503, "workbench/unavailable", "The workbench application asset is unavailable.");
        return;
      }
      res.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      res.end(asset);
      return;
    }

    if (url.pathname.startsWith("/assets/") && url.pathname !== "/assets/workbench-app.js") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        deny(res, 405, "workbench/invalid-input", "Static assets are GET or HEAD only.");
        return;
      }
      if (!sessionOk(host, req)) {
        deny(res, 401, "workbench/unauthorized", "Authentication is required.");
        return;
      }
      const file = url.pathname.slice("/assets/".length);
      if (!STATIC_ASSET_SET.has(file)) {
        deny(res, 404, "workbench/not-found", "That static asset was not found.");
        return;
      }
      const etag = `"${staticAssetHash(file)}"`;
      const headers = {
        "content-type": "image/webp",
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer" as const,
        etag,
      };
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      let asset: Buffer | string | null = null;
      try {
        asset = host.readWorkbenchStaticAsset(file);
      } catch {
        asset = null;
      }
      if (!asset || asset.length === 0) {
        deny(res, 503, "workbench/unavailable", "The static asset is unavailable.");
        return;
      }
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : asset);
      return;
    }

    if (url.pathname.startsWith("/workbench/")) {
      if (req.method !== "GET") {
        deny(res, 405, "workbench/invalid-input", "The workbench page is GET only.");
        return;
      }
      const match = /^\/workbench\/([a-f0-9]{32})$/.exec(url.pathname);
      if (!match) {
        deny(res, 404, "workbench/not-found", "That workbench page was not found.");
        return;
      }
      const nativeValues = url.searchParams.getAll("native");
      const native = nativeValues.length === 1 && nativeValues[0] === "1";
      if (nativeValues.length > 0 && !native) {
        deny(res, 400, "workbench/invalid-input", "Invalid native workbench marker.");
        return;
      }
      const systemValues = url.searchParams.getAll("system");
      const systemMarker = systemValues.length === 1 && systemValues[0] === "1";
      if (systemValues.length > 0 && !systemMarker) {
        deny(res, 400, "workbench/invalid-input", "Invalid system workbench marker.");
        return;
      }
      if (req.headers["sec-fetch-site"] === "cross-site") {
        deny(res, 403, "workbench/forbidden", "Cross-site workbench entry is denied.");
        return;
      }
      if (!sessionOk(host, req)) {
        deny(res, 401, "workbench/unauthorized", "Authentication is required.");
        return;
      }
      const channel = match[1]!;
      const audience = native
        ? { parentOrigin: host.supervisorOrigin(), channel }
        : portals(host).page(channel);
      if (!audience) {
        deny(res, 401, "workbench/unauthorized", "Presentation entry is unavailable.");
        return;
      }
      const surface = host.workbenchSurface(channel);
      if (!surface) {
        deny(res, 503, "workbench/unavailable", "The workbench page is not ready.");
        return;
      }
      sendWorkbenchPage(res, { surface, contained: true, native, system: native || systemMarker }, native ? "'self'" : `'self' ${audience.parentOrigin}`);
      return;
    }

    if (url.pathname === "/api/workbench/nav-diag") {
      if (req.method !== "POST") {
        deny(res, 405, "workbench/invalid-input", "Navigation diagnostics are POST JSON.");
        return;
      }
      const auth = authenticate(host, req);
      if (auth === "unauthorized") {
        deny(res, 401, "workbench/unauthorized", "Authentication is required.");
        return;
      }
      if (auth === "workspace") {
        deny(res, 403, "workbench/forbidden", "Workspace origins cannot call management APIs.");
        return;
      }
      if (auth === "foreign") {
        deny(res, 403, "workbench/forbidden", "Origin is not allowed.");
        return;
      }
      await handleNavDiag(host, req, res);
      return;
    }

    if (url.pathname === "/api/workbench/events") {
      if (req.method !== "GET") {
        deny(res, 405, "workbench/invalid-input", "The workbench state event stream is GET only.");
        return;
      }
      const auth = authenticate(host, req);
      if (auth === "unauthorized") {
        deny(res, 401, "workbench/unauthorized", "Authentication is required.");
        return;
      }
      if (auth === "workspace") {
        deny(res, 403, "workbench/forbidden", "Workspace origins cannot call management APIs.");
        return;
      }
      if (auth === "foreign") {
        deny(res, 403, "workbench/forbidden", "Origin is not allowed.");
        return;
      }
      if (events.full) {
        deny(res, 503, "workbench/unavailable", "Too many workbench state event streams are open.");
        return;
      }
      events.accept(req, res, corsHeaders(req, host));
      return;
    }

    if (url.pathname.startsWith(WORKBENCH_API_PREFIX)) {
      await handleApi(host, req, res, url);
      return;
    }

    if (url.pathname === "/" && req.method === "GET") {
      if (!sessionOk(host, req)) {
        res.writeHead(401, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        });
        res.end(unauthPage());
        return;
      }
      sendWorkbenchPage(res, { surface: null, contained: false, native: false, system: false }, "'none'");
      return;
    }

    if (looksLikeProxy(url)) {
      deny(res, 404, "workbench/not-found", "Arbitrary URL proxying is not allowed.");
      return;
    }
    deny(res, 404, "workbench/not-found", "That supervisor route was not found.");
  } catch {
    deny(res, 500, "workbench/failed", "The supervisor request failed.");
  }
}

const NAV_DIAG_CHUNK_RECORD_LIMIT = 32;
const NAV_DIAG_CONTEXT_RECORD_BUDGET = DIAGNOSTIC_LOG_MAX_CONTEXT_CHARS - 1024;

function navDiagChunks(records: NavDiagRecord[]): NavDiagRecord[][] {
  const chunks: NavDiagRecord[][] = [];
  let chunk: NavDiagRecord[] = [];
  let bytes = 2;
  for (const record of records) {
    const size = JSON.stringify(record).length;
    const nextBytes = bytes + (chunk.length > 0 ? 1 : 0) + size;
    if (chunk.length > 0 && (chunk.length >= NAV_DIAG_CHUNK_RECORD_LIMIT || nextBytes > NAV_DIAG_CONTEXT_RECORD_BUDGET)) {
      chunks.push(chunk);
      chunk = [];
      bytes = 2;
    }
    chunk.push(record);
    bytes += (chunk.length > 1 ? 1 : 0) + size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

async function handleNavDiag(
  host: WorkbenchHttpRuntime,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let payload: unknown;
  try {
    payload = (await readJsonBody(req, 64 * 1024)).payload;
  } catch (error) {
    if (error instanceof BodyLimitError) {
      deny(res, 413, "workbench/invalid-input", "The request body is too large.");
      return;
    }
    deny(res, 400, "workbench/invalid-input", "The request is not valid JSON.");
    return;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    deny(res, 400, "workbench/invalid-input", "Invalid navigation diagnostics.");
    return;
  }
  const body = payload as { channel?: unknown; records?: unknown };
  if (Object.keys(body).sort().join(",") !== "channel,records" ||
      !(body.channel === null || typeof body.channel === "string" && /^[a-f0-9]{32}$/.test(body.channel)) ||
      !Array.isArray(body.records) || body.records.length < 1 || body.records.length > 96) {
    deny(res, 400, "workbench/invalid-input", "Invalid navigation diagnostics.");
    return;
  }
  const records: NavDiagRecord[] = [];
  for (const item of body.records) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      deny(res, 400, "workbench/invalid-input", "Invalid navigation diagnostics.");
      return;
    }
    const row = parseNavDiag(item);
    if (!row || row.src !== "portal" && row.src !== "bootstrap") {
      deny(res, 400, "workbench/invalid-input", "Invalid navigation diagnostics.");
      return;
    }
    records.push(row);
  }
  const chunks = navDiagChunks(records);
  for (const [index, chunk] of chunks.entries()) {
    host.diagnosticLog?.info("portal.nav-diag", "Portal navigation stages.", {
      channel: body.channel,
      part: index + 1,
      parts: chunks.length,
      records: JSON.parse(JSON.stringify(chunk)) as DiagnosticLogValue[],
    });
  }
  res.writeHead(204, { "cache-control": "no-store", ...corsHeaders(req, host) });
  res.end();
}

async function handleApi(
  host: WorkbenchHttpRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const started = Date.now();
  const requestId = `http-${process.pid}-${++httpRequestSequence}`;
  if (req.method !== "POST") {
    deny(res, 405, "workbench/invalid-input", "Workbench API methods are POST JSON.");
    return;
  }
  const method = url.pathname.slice(WORKBENCH_API_PREFIX.length);
  if (!isApiMethod(method)) {
    deny(res, 404, "workbench/not-found", "Unknown workbench method.");
    return;
  }
  const auth = authenticate(host, req);
  if (auth === "unauthorized") {
    deny(res, 401, "workbench/unauthorized", "Authentication is required.");
    return;
  }
  if (auth === "workspace") {
    deny(res, 403, "workbench/forbidden", "Workspace origins cannot call management APIs.");
    return;
  }
  if (auth === "foreign") {
    deny(res, 403, "workbench/forbidden", "Origin is not allowed.");
    return;
  }
  const readLimit = method === "product"
    ? WORKBENCH_PRODUCT_SHARE_BODY_LIMIT
    : WORKBENCH_HTTP_BODY_LIMIT;
  let payload: unknown;
  let bytes = 0;
  try {
    const read = await readJsonBody(req, readLimit);
    payload = read.payload;
    bytes = read.bytes;
  } catch (error) {
    if (error instanceof BodyLimitError) {
      deny(res, 413, "workbench/invalid-input", "The request body is too large.");
      return;
    }
    deny(res, 400, "workbench/invalid-input", "The request is not valid JSON.");
    return;
  }
  if (method === "product" && !productRequestWithinLimit(productMethodOf(payload), bytes)) {
    deny(res, 413, "workbench/invalid-input", "The request body is too large.");
    return;
  }
  try {
    const value = await (host.diagnosticLog ? diagnosticNested(host.diagnosticLog, () => diagnosticCorrelation(requestId, () => host.dispatch(method, payload))) : host.dispatch(method, payload));
    json(res, 200, { ok: true, value }, corsHeaders(req, host));
    if (!WORKBENCH_QUIET_READS.has(method)) {
      host.diagnosticLog?.debug("http.completed", "Management HTTP request completed.", { request: requestId, operationId: requestId, method, durationMs: Date.now() - started });
    }
  } catch (error) {
    host.diagnosticLog?.error("http.failed", "Management HTTP request failed.", error, { request: requestId, operationId: requestId, method, durationMs: Date.now() - started });
    const mapped = publicWorkbenchHttpError(error);
    json(res, 200, { ok: false, error: mapped }, corsHeaders(req, host));
  }
}

let httpRequestSequence = 0;

async function handleView(
  host: WorkbenchHttpRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (req.headers["sec-fetch-site"] === "cross-site") {
    deny(res, 403, "workbench/forbidden", "Cross-site view entry is denied.");
    return;
  }
  if (!sessionOk(host, req) && !hostBearerOk(host, req)) {
    deny(res, 401, "workbench/unauthorized", "Authentication is required.");
    return;
  }
  if (req.headers.origin !== undefined && !originAllowed(req, host, { allowMissing: true })) {
    deny(res, 403, "workbench/forbidden", "Origin is not allowed.");
    return;
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 3 || parts[0] !== "view") {
    deny(res, 404, "workbench/not-found", "That view entry was not found.");
    return;
  }
  const spaceId = decodeURIComponent(parts[1] ?? "");
  const generation = decodeURIComponent(parts[2] ?? "");
  const epoch = url.searchParams.get("epoch");
  const result = await host.viewEntry(spaceId, generation, epoch);
  if ("status" in result) {
    deny(res, result.status, "workbench/forbidden", result.message);
    return;
  }
  sendChildBootstrap(res, result);
}

function handleInternalBootstrap(
  host: WorkbenchHttpRuntime,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  if (!hostBearerOk(host, req)) {
    deny(res, 401, "workbench/unauthorized", "Authentication is required.");
    return;
  }
  const origin = headerOrigin(req);
  if (origin && origin !== host.supervisorOrigin() && origin !== host.managerOrigin()) {
    deny(res, 403, "workbench/forbidden", "Origin is not allowed.");
    return;
  }
  if (origin && host.isWorkspaceOrigin(origin)) {
    deny(res, 403, "workbench/forbidden", "Workspace origins cannot mint entry handoff.");
    return;
  }
  json(res, 200, { url: host.mintHandoff() }, corsHeaders(req, host));
}

function exchangeBootstrap(
  host: WorkbenchHttpRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  nativeChannel: string | null = null,
): void {
  if (req.headers["sec-fetch-site"] === "cross-site") {
    deny(res, 403, "workbench/forbidden", "Cross-site bootstrap is denied.");
    return;
  }
  const requestOrigin = headerOrigin(req);
  if (requestOrigin && requestOrigin !== host.supervisorOrigin()) {
    deny(res, 403, "workbench/forbidden", "Origin is not allowed.");
    return;
  }
  if (!token || !host.consumeBootstrapToken(token)) {
    deny(res, 401, "workbench/unauthorized", "The bootstrap token is invalid or already used.");
    return;
  }
  res.writeHead(303, {
    location: nativeChannel ? "/native/" + nativeChannel : "/",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "set-cookie": `${host.cookieName()}=${host.sessionCookie()}; Path=/; HttpOnly; SameSite=Strict`,
  });
  res.end();
}

function authenticate(
  host: WorkbenchHttpRuntime,
  req: IncomingMessage,
): "ok" | "unauthorized" | "foreign" | "workspace" {
  if (hostBearerOk(host, req)) return "ok";
  if (!sessionOk(host, req)) return "unauthorized";
  const origin = headerOrigin(req);
  if (!origin && req.headers.origin !== undefined) return "foreign";
  if (!origin) {
    if (req.headers["sec-fetch-site"] === "cross-site") return "foreign";
    return "ok";
  }
  if (origin === host.supervisorOrigin() || origin === host.managerOrigin()) return "ok";
  if (host.isWorkspaceOrigin(origin)) return "workspace";
  return "foreign";
}

function originAllowed(
  hostReq: IncomingMessage,
  host: WorkbenchHttpRuntime,
  options: { allowMissing: boolean },
): boolean {
  const origin = headerOrigin(hostReq);
  if (!origin) return hostReq.headers.origin === undefined && options.allowMissing;
  return origin === host.supervisorOrigin() || origin === host.managerOrigin();
}

function sessionOk(host: WorkbenchHttpRuntime, req: IncomingMessage): boolean {
  const value = cookieValue(req.headers.cookie, host.cookieName());
  return Boolean(value && host.sessionEquals(value));
}

function hostBearerOk(host: WorkbenchHttpRuntime, req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  return host.hostBearerEquals(header.slice("Bearer ".length));
}

function hostAllowed(req: IncomingMessage, origin: string): boolean {
  const expected = new URL(origin);
  const raw = req.headers.host;
  if (typeof raw !== "string" || !raw) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    return parsed.hostname === HOST && parsed.port === expected.port;
  } catch {
    return false;
  }
}

function headerOrigin(req: IncomingMessage): string | null {
  const raw = req.headers.origin;
  if (typeof raw !== "string" || !raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" || url.hostname !== HOST || url.username || url.password) return null;
    if (url.pathname !== "/" && url.pathname !== "") return null;
    if (url.search || url.hash) return null;
    return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}`;
  } catch {
    return null;
  }
}

function isApiMethod(value: string): value is WorkbenchApiMethod {
  return (WORKBENCH_API_METHODS as readonly string[]).includes(value);
}

function productMethodOf(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const request = (body as { request?: unknown }).request;
  if (!request || typeof request !== "object" || Array.isArray(request)) return null;
  const method = (request as { method?: unknown }).method;
  return typeof method === "string" ? method : null;
}

function productRequestWithinLimit(productMethod: string | null, bytes: number): boolean {
  if (productMethod === "share.previewImport") return bytes <= WORKBENCH_PRODUCT_SHARE_BODY_LIMIT;
  return bytes <= WORKBENCH_HTTP_BODY_LIMIT;
}

function looksLikeProxy(url: URL): boolean {
  if (url.pathname.startsWith("/proxy")) return true;
  if (url.searchParams.has("url")) return true;
  if (/https?:/i.test(url.pathname)) return true;
  return false;
}

export function cookieValue(header: string | string[] | undefined, name: string): string | null {
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join("; ") : header;
  for (const segment of raw.split(";")) {
    const at = segment.indexOf("=");
    if (at === -1) continue;
    if (segment.slice(0, at).trim() !== name) continue;
    return segment.slice(at + 1).trim();
  }
  return null;
}

export function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

class BodyLimitError extends Error {
  readonly name = "BodyLimitError";
}

function readJsonBody(req: IncomingMessage, limit: number): Promise<{ payload: unknown; bytes: number }> {
  return new Promise((resolve, reject) => {
    const type = String(req.headers["content-type"] ?? "");
    if (type && !type.toLowerCase().startsWith("application/json")) {
      reject(new Error("content-type"));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      req.resume();
      reject(error);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(new BodyLimitError());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (size === 0) {
        resolve({ payload: {}, bytes: 0 });
        return;
      }
      try {
        resolve({ payload: JSON.parse(Buffer.concat(chunks).toString("utf8")), bytes: size });
      } catch {
        reject(new Error("json"));
      }
    });
    req.on("error", (error) => fail(error instanceof Error ? error : new Error("read")));
  });
}

function corsHeaders(req: IncomingMessage, host: WorkbenchHttpRuntime): Record<string, string> {
  const origin = headerOrigin(req);
  const allowed =
    origin && (origin === host.supervisorOrigin() || origin === host.managerOrigin()) ? origin : "";
  if (!allowed) return {};
  return {
    "access-control-allow-origin": allowed,
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "content-type, authorization",
    "access-control-allow-methods": "POST, GET, OPTIONS",
    vary: "Origin",
  };
}

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extra,
  });
  res.end(`${JSON.stringify(body)}\n`);
}

function deny(res: ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { ok: false, error: { code, message } });
}

function sendChildBootstrap(res: ServerResponse, minted: ViewBootstrap): void {
  const dest = minted.location;
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "set-cookie": minted.setCookies,
    "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
  });
  const safe = dest.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  res.end(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${safe}">
<title>space</title>
</head>
<body>
<p>正在进入工作空间…</p>
<script>${NAV_DIAG_BOOTSTRAP_BEACON}
location.replace(${JSON.stringify(dest)});</script>
</body>
</html>`);
}


type WorkbenchPageConfig = {
  surface: SpaceSurfaceView | null;
  contained: boolean;
  native: boolean;
  system: boolean;
};

function workbenchCsp(frameAncestors: string): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-src 'self' http://127.0.0.1:*",
    `frame-ancestors ${frameAncestors}`,
  ].join("; ");
}

function renderWorkbenchPage(config: WorkbenchPageConfig, frameAncestors: string): string {
  const json = JSON.stringify(config)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>DSH Spaces</title>
<style>html,body,#root{height:100%;margin:0}body{overflow:hidden}#root{min-height:0}</style>
<script type="application/json" id="dsh-spaces-workbench-config">${json}</script>
<script src="/assets/workbench-app.js" defer></script>
</head>
<body>
<div id="root"></div>
</body>
</html>`;
}

function sendWorkbenchPage(res: ServerResponse, config: WorkbenchPageConfig, frameAncestors: string): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": workbenchCsp(frameAncestors),
  });
  res.end(renderWorkbenchPage(config, frameAncestors));
}

function unauthPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>DSH Spaces</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;margin:0;background:#111;color:#eee;display:grid;place-items:center;min-height:100vh}
main{max-width:36rem;padding:2rem}
</style>
</head>
<body>
<main>
<h1>需要一次性引导</h1>
<p>请从监督进程给出的引导地址打开工作台。此页不会启动或代理任意地址。</p>
</main>
</body>
</html>`;
}
