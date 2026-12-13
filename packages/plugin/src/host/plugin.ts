import type { Context } from "@deepseek-ai/cordis";
import type { IncomingMessage, ServerResponse } from "node:http";
import { workbenchHostHintSchema } from "./workbench-schemas";
import { WorkbenchGuideHost } from "./workbench-guide";
import { runtimeFromContext, WorkbenchHostRuntime } from "./runtime";
import { publicReason } from "../../../../src/adapters/node/runtime/start-failure";
import { parseLoopbackOrigin, parseRelativeEntryPath } from "../../../../src/shared/loopback";
import { assertSupportedNode } from "../../../../src/shared/node-version";
import { shareWelcomeNotice } from "./welcome-notice";
import type { DiagnosticLogger } from "../../../../src/adapters/node/diagnostics/rotating-log";
import { attachHostDiagnosticLogger } from "../../../../src/adapters/node/diagnostics/host-log";
import { readHostActivity } from "./host-activity";

const HOST_HINT_GLOBAL = "__DSH_SPACES_HOST__";
const HANDOFF_PATH = "/dsh-spaces/handoff";

export function hostDiagnosticLogger(runtime: WorkbenchHostRuntime): DiagnosticLogger | undefined {
  return runtime.diagnosticLogger();
}

/**
 * Package default plugin. Registers the guide Remote with presentation and
 * explicit launch operations (manual service restart is Desktop-only). Web and
 * ordinary managed profiles never auto-bootstrap a supervisor. A confirmed
 * Desktop host schedules one background launch.
 */
export class SpacesPlugin {
  static inject = ["loader"];
  static name = "dsh-spaces";

  readonly runtime: WorkbenchHostRuntime;
  readonly guide: WorkbenchGuideHost;

  constructor(ctx: Context, _config: unknown = {}, runtime?: WorkbenchHostRuntime) {
    assertSupportedNode();
    this.runtime = runtime ?? runtimeFromContext(ctx);
    const diagnostic = hostDiagnosticLogger(this.runtime);
    diagnostic?.info("host.plugin-loaded", "Spaces host plugin loaded.", { role: this.runtime.identity.role, profile: this.runtime.identity.profileId });
    if (diagnostic) ctx.effect(() => attachHostDiagnosticLogger(ctx, diagnostic));
    shareWelcomeNotice(ctx, this.runtime);
    // The native-space activity projection belongs to the trusted main host
    // alone (the operator's own web/desktop profile). Child spaces, the
    // manager profile and unconfirmed identities get no sampler: the guide
    // answers unknown there instead of projecting another space's state.
    this.guide = new WorkbenchGuideHost(ctx, this.runtime,
      this.runtime.isTrustedMainHost ? () => readHostActivity(ctx) : undefined);
    installHostHint(ctx, this.runtime);
    installHandoffRoute(ctx, this.runtime);
    if (this.runtime.qualifiesForAutomaticDesktopLaunch()) {
      scheduleConfirmedDesktopLaunch(ctx, this.runtime);
    }
  }
}

/**
 * A confirmed Desktop host is also the trusted main host, so the
 * attachment listener is installed above before this launch begins; the
 * launch waits for that registration. One launch per process start.
 */
function scheduleConfirmedDesktopLaunch(ctx: Context, runtime: WorkbenchHostRuntime): void {
  hostDiagnosticLogger(runtime)?.info("host.desktop-launch", "Desktop requested its single service launch.");
  void runtime.beginDesktopLaunch().catch((error: unknown) => {
    hostDiagnosticLogger(runtime)?.error("host.desktop-launch-failed", "Desktop service launch failed.", error);
    ctx.logger.error(publicReason(error));
  });
}

export default SpacesPlugin;

function installHostHint(ctx: Context, runtime: WorkbenchHostRuntime): void {
  const hint = workbenchHostHintSchema.parse(runtime.hint());
  const payload = JSON.stringify(hint);
  const on = (ctx as { on?(event: string, listener: (...args: unknown[]) => void): () => void }).on;
  if (typeof on === "function") {
    on.call(ctx, "webserver/index-inject", (table: unknown) => {
      if (!Array.isArray(table)) return;
      table.push({ kind: "global", name: HOST_HINT_GLOBAL, value: hint });
    });
  }
  const getter = (ctx as { get?(name: string, strict?: boolean): unknown }).get;
  const webServer = (
    typeof getter === "function" ? getter.call(ctx, "webServer", false) : undefined
  ) as { tapIndex?(transform: (html: string) => string): () => void } | undefined;
  const effect = (ctx as { effect?(fn: () => () => void): () => void }).effect;
  if (webServer && typeof webServer.tapIndex === "function") {
    const install = () => webServer.tapIndex!((html) => injectHintScript(html, payload));
    if (typeof effect === "function") effect.call(ctx, install);
    else install();
  }
}

/** DSH Host Connection admission used by other Web routes (`requestRejection`). */
interface HostConnectionAdmission {
  requestRejection?(request: IncomingMessage): 401 | 403 | undefined;
}

/** New WebServer routes receive an authenticated transport-owned third argument. */
interface HandoffPeer {
  principal?: { kind?: string };
  signal?: AbortSignal;
}

const DSH_WEB_AUTH_REQUIRED = "dsh web authentication required; reopen the URL printed by dsh web.\n";

function contextService<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as { get?(key: string, strict?: boolean): unknown }).get;
  return (typeof getter === "function" ? getter.call(ctx, name, false) : undefined) as T | undefined;
}

/**
 * Admit an authenticated DSH browser session. DSH 0.2.2-rc.5 does not
 * enforce the route auth field, so retain its explicit fail-closed check.
 * Newer carriers authenticate first and supply a scoped, independently
 * authenticated Peer; only the owner may obtain a Workbench handoff.
 */
function admitDshBrowserSession(
  req: IncomingMessage, res: ServerResponse, connection: HostConnectionAdmission | undefined, peer?: HandoffPeer,
): boolean {
  let rejection: 401 | 403 | undefined;
  if (peer !== undefined) {
    if (!peer?.signal || peer.signal.aborted) rejection = 401;
    else if (peer.principal?.kind !== "owner") rejection = 403;
  } else {
    rejection = typeof connection?.requestRejection === "function" ? connection.requestRejection(req) : 401;
  }
  if (rejection === undefined) return true;
  res.writeHead(rejection, { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" });
  const body = rejection === 401 ? DSH_WEB_AUTH_REQUIRED : "forbidden";
  res.end(req.method === "HEAD" ? undefined : body);
  return false;
}

function installHandoffRoute(ctx: Context, runtime: WorkbenchHostRuntime): void {
  const webServer = contextService<{
    register?(route: {
      kind: "exact";
      path: string;
      auth?: "anonymous" | "required" | "deny";
      handler: (req: IncomingMessage, res: ServerResponse, peer?: HandoffPeer) => void | Promise<void>;
    }): () => void;
  }>(ctx, "webServer");
  if (!webServer || typeof webServer.register !== "function") return;
  const effect = (ctx as { effect?(fn: () => () => void): () => void }).effect;
  const install = () =>
    webServer.register!({
      kind: "exact",
      path: HANDOFF_PATH,
      auth: "required",
      handler: async (req, res, peer) => {
        if (!admitDshBrowserSession(req, res, contextService<HostConnectionAdmission>(ctx, "connection"), peer)) return;
        const target = await runtime.returnTarget();
        // Do not deliver a one-use URL if the authenticated peer disappeared while minting it.
        if (res.destroyed) return;
        if (peer?.signal?.aborted) {
          admitDshBrowserSession(req, res, undefined, peer);
          return;
        }
        const href =
          target.available && target.origin && target.path
            ? authorizedHandoffHref(target.origin, target.path)
            : null;
        if (!href) {
          res.writeHead(503, { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" });
          res.end("The workbench entry is not available.");
          return;
        }
        res.writeHead(303, { location: href, "cache-control": "no-store", "referrer-policy": "no-referrer" });
        res.end();
      },
    });
  if (typeof effect === "function") effect.call(ctx, install);
  else install();
}

function authorizedHandoffHref(origin: string, path: string): string | null {
  if (parseLoopbackOrigin(origin) !== origin) return null;
  if (parseRelativeEntryPath(path) !== path) return null;
  try {
    const url = new URL(path, origin);
    return url.origin === origin ? url.href : null;
  } catch {
    return null;
  }
}

export function injectHintScript(html: string, payload: string): string {
  if (!html || payload.includes("<") || payload.includes("&") || payload.includes("</")) return html;
  if (html.includes(HOST_HINT_GLOBAL)) return html;
  const tag = `<script>globalThis.${HOST_HINT_GLOBAL}=${payload};</script>`;
  return html.replace(/<head([^>]*)>/i, (open) => `${open}${tag}`);
}
