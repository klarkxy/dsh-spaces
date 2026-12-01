import { randomBytes } from "node:crypto";
import { navDiagPortalPrelude } from "../../../shared/nav-diag";
import { readWorkbenchEventFrames } from "../../../shared/workbench-events";
import { parseSpaceHostAudience, parsePortalSnapshot, parsePortalFailure, nativePortalFailureHash,
  parseNativeCreateIntent, parseNativeDetailIntent, parseNativeSpaceHash, projectSpaceCreations, PORTAL_FAILURE_REASONS, PORTAL_FAILURE_CODES, NATIVE_PORTAL_FAILURE_HASH_LIMIT,
  type SpaceHostAudience } from "../../../shared/space-host";

/** Bounded, process-local, audience-bound entry grants. No disk state or cross-restart replay. */
export class WorkbenchPortalGrants {
  private readonly tickets = new Map<string, { audience: SpaceHostAudience; expires: number }>();
  private readonly pages = new Map<string, { audience: SpaceHostAudience; expires: number }>();
  constructor(private readonly now: () => number = Date.now) {}
  private prune(): void {
    for (const table of [this.tickets, this.pages]) for (const [id, row] of table) {
      if (row.expires <= this.now()) table.delete(id);
    }
  }
  mint(value: unknown): string {
    const audience = parseSpaceHostAudience(value);
    if (!audience) throw new Error("Invalid or unsupported space-host audience.");
    this.prune();
    if (this.tickets.size + this.pages.size >= 128) throw new Error("Too many space-host entries.");
    if (this.pages.has(audience.channel) || [...this.tickets.values()].some(row => row.audience.channel === audience.channel)) {
      throw new Error("Space-host channel already exists.");
    }
    const ticket = randomBytes(24).toString("base64url");
    this.tickets.set(ticket, { audience, expires: this.now() + 60_000 });
    return ticket;
  }
  consume(ticket: string): SpaceHostAudience | null {
    this.prune();
    const row = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!row) return null;
    this.pages.set(row.audience.channel, { audience: row.audience, expires: this.now() + 300_000 });
    return { ...row.audience };
  }
  page(channel: string): SpaceHostAudience | null {
    this.prune();
    const row = this.pages.get(channel);
    return row ? { ...row.audience } : null;
  }
}

export function portalCsp(audience: SpaceHostAudience): string {
  const valid = parseSpaceHostAudience(audience);
  if (!valid) throw new Error("Invalid space-host audience.");
  return "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self'; frame-ancestors " + valid.parentOrigin;
}

/**
 * The outer application receives navigation metadata, never credentials or a management API.
 * Keep the actual manager and its children in their existing origin chain. A parent selection
 * only opens an already-running view; management remains an explicit action inside the manager.
 */
export function renderPortalPage(audience: SpaceHostAudience, native = false): string {
  portalCsp(audience);
  const config = JSON.stringify(audience).replaceAll("<", "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Spaces presentation</title>
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}#status{font:14px system-ui;padding:20px}</style></head><body><div id="status" role="status">Spaces</div><script>
"use strict";
${navDiagPortalPrelude(audience.channel)}
const navEmit = (ev, extra) => { try { emitNavDiag(ev, extra); } catch (e) {} };
const navEnd = () => { try { emitNavDiag.end(); } catch (e) {} };
const diagApi = new Set(), diagApiResults = new Set();
const audience = ${config};
const native = ${JSON.stringify(native)};
const failureCodes = ${JSON.stringify(PORTAL_FAILURE_CODES)};
const PORTAL_FAILURE_REASONS = ${JSON.stringify(PORTAL_FAILURE_REASONS)};
const PORTAL_FAILURE_CODES = failureCodes;
const NATIVE_PORTAL_FAILURE_HASH_LIMIT = ${NATIVE_PORTAL_FAILURE_HASH_LIMIT};
const parsePortalFailure = ${parsePortalFailure.toString()};
const nativePortalFailureHash = ${nativePortalFailureHash.toString()};
const parseSnapshot = ${parsePortalSnapshot.toString()};
const readEventFrames = ${readWorkbenchEventFrames.toString()};
const projectSpaceCreations = ${projectSpaceCreations.toString()};
const parseNativeCreateIntent = ${parseNativeCreateIntent.toString()};
const parseNativeDetailIntent = ${parseNativeDetailIntent.toString()};
const parseNativeSpaceHash = ${parseNativeSpaceHash.toString()};
let lastNativeRequest = 0, lastIntent = 0, serviceStopPreview = 0;
let lastTarget = null;
let stopped = false, preparing = false, selectionTimer, readyTimer;
let snapshot = null, managerView = null, frame = null, managerReady = false, viewReady = false, surfaceReady = false, pending = null, forwarded = null;
const lifetime = new AbortController();
const send = (type, extra = {}) => {
  if (stopped) return;
  if (native) {
    if (type === "failed") location.replace(nativePortalFailureHash(extra.failure) || "#failed");
    else if (type === "selected" || type === "selection-failed") {
      const target = extra.spaceId ?? pending?.spaceId;
      const request = parseNativeSpaceHash(location.hash);
      if (target && request?.kind === "select" && request.requestId === extra.requestId && request.target === target) location.replace("#" + (type === "selected" ? "selected" : "rejected") + "/" + extra.requestId + "/" + target);
    }
  } else parent.postMessage({ source: "dsh-spaces-portal", channel: audience.channel, type, ...extra }, audience.parentOrigin);
};
const fail = (reason, diagnostic = {}) => {
  if (stopped) return;
  navEmit("fail", { reason, code: diagnostic.code, status: diagnostic.status });
  navEmit("terminal");
  navEnd();
  send("failed", { failure: { reason,
    ...(failureCodes.includes(diagnostic.code) ? { code: diagnostic.code } : {}),
    ...(Number.isInteger(diagnostic.status) && diagnostic.status >= 100 && diagnostic.status <= 599 ? { status: diagnostic.status } : {}) } });
  stopped = true; abortStateStream(); lifetime.abort(); clearTimeout(selectionTimer); clearTimeout(readyTimer); if (frame) frame.remove();
};
class RequestFailure extends Error {
  constructor(diagnostic) { super("Portal request failed"); this.diagnostic = diagnostic; }
}
function visibleDeadline(ms, fire) {
  let remaining = ms, startedAt = 0, timer, done = false;
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  const now = () => typeof performance !== "undefined" && performance && typeof performance.now === "function" ? performance.now() : Date.now();
  const clear = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const start = () => {
    if (done || hidden() || timer !== undefined) return;
    startedAt = now();
    timer = setTimeout(() => {
      timer = undefined;
      if (done) return;
      done = true;
      cleanup();
      fire();
    }, remaining);
  };
  const pause = () => {
    if (timer === undefined) return;
    clear();
    remaining = Math.max(0, remaining - Math.max(0, now() - startedAt));
  };
  const changed = () => { if (hidden()) pause(); else start(); };
  const cleanup = () => {
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") document.removeEventListener("visibilitychange", changed);
  };
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("visibilitychange", changed);
  start();
  return { cancel() { done = true; clear(); cleanup(); } };
}
let stateStreamController = null, stateStreamToken = 0, stateOpeningDeadline = null, stateStallDeadline = null;
function clearStateDeadlines() {
  if (stateOpeningDeadline) stateOpeningDeadline.cancel();
  if (stateStallDeadline) stateStallDeadline.cancel();
  stateOpeningDeadline = null;
  stateStallDeadline = null;
}
function abortStateStream() {
  stateStreamToken++;
  clearStateDeadlines();
  const controller = stateStreamController;
  stateStreamController = null;
  if (controller) controller.abort();
}
function applyState(state) {
  if (stopped) return;
  if (!state || state.protocolVersion !== 2 || !["ready", "limited", "unavailable"].includes(state.availability) ||
      !Array.isArray(state.spaces) || state.spaces.length > 1000 ||
      state.spaces.some(row => !row || typeof row !== "object" || Array.isArray(row) || typeof row.hasWebApp !== "boolean")) {
    fail("state-invalid"); return;
  }
  // Validate every projected row before publishing presentation data to the host.
  const creating = projectSpaceCreations(state.jobs);
  const all = parseSnapshot({ serviceEpoch: state.serviceEpoch, managerId: state.managerId,
    ...(creating.length ? { creating } : {}),
    spaces: state.spaces.map(row => ({ id: row.id, displayName: row.displayName, status: row.status,
      generation: row.generation, ...(row.icon === undefined ? {} : { icon: row.icon }),
      ...(row.attention === undefined ? {} : { attention: row.attention }),
      ...(row.working === undefined ? {} : { working: row.working }) })) });
  if (!all) { fail("state-invalid"); return; }
  if (snapshot && snapshot.serviceEpoch !== state.serviceEpoch) { fail("service-changed"); return; }
  const previousManager = managerView || snapshot?.spaces.find(row => row.id === snapshot.managerId);
  const manager = all.spaces.find(row => row.id === state.managerId);
  if (!manager) { fail("manager-stopped"); return; }
  if (previousManager && (state.managerId !== (managerView?.spaceId || previousManager.id) ||
      manager.generation !== previousManager.generation)) { fail("manager-generation-changed"); return; }
  if (manager.status !== "running") { fail("manager-stopped"); return; }
  if (state.availability === "unavailable") { fail("state-request", { code: "workbench/unavailable" }); return; }
  snapshot = { ...all, spaces: all.spaces.filter(row => state.spaces.find(item => item.id === row.id).hasWebApp) };
  send("state", { snapshot });
  if (native) { nativeSelection(); void ensureManager(); }
  if (typeof document !== "undefined" && document.visibilityState === "hidden") abortStateStream();
}
async function stateRequestFailure(response) {
  let data = null;
  try { data = await response.json(); } catch (error) {}
  const code = data && data.ok === false && failureCodes.includes(data.error && data.error.code) ? data.error.code : undefined;
  throw new RequestFailure({ status: response.status, ...(code === undefined ? {} : { code }) });
}
function stateDiagResult(diag, status, ok, diagnostic) {
  if (!diag || diagApiResults.has("state")) return;
  diagApiResults.add("state");
  navEmit("api-result", { stage: "state", ...(status === undefined ? {} : { status }), ok,
    ...(diagnostic && diagnostic.code ? { code: diagnostic.code } : {}) });
}
async function openStateStream() {
  if (stopped || stateStreamController) return;
  const controller = new AbortController();
  const token = ++stateStreamToken;
  stateStreamController = controller;
  const current = () => !stopped && stateStreamController === controller && token === stateStreamToken && !controller.signal.aborted;
  const diag = !diagApi.has("state");
  if (diag) { diagApi.add("state"); navEmit("api-request", { stage: "state" }); }
  let status, firstFrame = false;
  stateOpeningDeadline = visibleDeadline(10_000, () => {
    if (!current() || firstFrame) return;
    stateDiagResult(diag, status, false, { code: "portal/request-deadline" });
    fail("state-request", { code: "portal/request-deadline" });
  });
  const resetStall = () => {
    if (stateStallDeadline) stateStallDeadline.cancel();
    stateStallDeadline = visibleDeadline(45_000, () => {
      if (!current()) return;
      stateDiagResult(diag, status, false, { code: "portal/stream-stalled" });
      fail("state-request", { code: "portal/stream-stalled" });
    });
  };
  try {
    let response;
    try {
      response = await fetch("/api/workbench/events", {
        method: "GET", credentials: "include", redirect: "error",
        headers: { accept: "text/event-stream" },
        signal: AbortSignal.any([lifetime.signal, controller.signal])
      });
    } catch (error) {
      throw new RequestFailure({ code: "portal/transport-failed" });
    }
    if (!current()) return;
    status = response.status;
    if (!response.ok) await stateRequestFailure(response);
    if (!(response.headers.get("content-type") || "").toLowerCase().includes("text/event-stream")) {
      throw new RequestFailure({ status, code: "portal/response-invalid" });
    }
    for await (const frame of readEventFrames(response)) {
      if (!current()) return;
      if (!firstFrame) {
        firstFrame = true;
        if (stateOpeningDeadline) stateOpeningDeadline.cancel();
        stateOpeningDeadline = null;
        stateDiagResult(diag, status, true);
      }
      resetStall();
      if (frame.event === "ping") continue;
      if (frame.event === "error") {
        const code = frame.data && failureCodes.includes(frame.data.code) ? frame.data.code : undefined;
        throw new RequestFailure({ ...(code === undefined ? {} : { code }) });
      }
      if (frame.event !== "state") throw new RequestFailure({ status, code: "portal/response-invalid" });
      applyState(frame.data);
      if (stopped) return;
    }
    throw new RequestFailure({ status, code: "portal/transport-failed" });
  } catch (error) {
    if (!current() || stopped) return;
    if (error instanceof Error && error.name === "WorkbenchEventsInvalid") {
      stateDiagResult(diag, status, false, { code: "portal/response-invalid" });
      fail("state-invalid", { status, code: "portal/response-invalid" });
      return;
    }
    const diagnostic = error instanceof RequestFailure ? error.diagnostic : { code: "portal/transport-failed" };
    stateDiagResult(diag, status, false, diagnostic);
    if (diagnostic.code === "portal/response-invalid") fail("state-invalid", diagnostic);
    else fail("state-request", diagnostic);
  } finally {
    if (stateStreamController === controller) stateStreamController = null;
    if (token === stateStreamToken) clearStateDeadlines();
  }
}
function stateVisibilityChanged() {
  if (stopped || typeof document === "undefined") return;
  if (document.visibilityState === "hidden") {
    if (snapshot !== null) abortStateStream();
  } else if (!stateStreamController) void openStateStream();
}
const rejected = (requestId, spaceId = pending?.spaceId) => send("selection-failed", { requestId, ...(native ? { spaceId } : { target: spaceId }) });
function forwardSelection() {
  if (!managerReady || !frame || !pending || stopped || forwarded === pending) return;
  const request = pending;
  forwarded = request;
  navEmit("select-forward");
  frame.contentWindow.postMessage({ source: "dsh-spaces-surface-parent", type: "select", requestId: request.requestId,
    serviceEpoch: managerView.serviceEpoch, spaceId: managerView.spaceId, generation: managerView.generation,
    channel: managerView.channel, target: request.spaceId,
    ...(request.targetGeneration === undefined ? {} : { targetGeneration: request.targetGeneration }) }, location.origin);
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(() => {
    if (pending === request) {
      navEmit("deadline", { stage: "selection" });
      navEmit("select-result", { result: "rejected" });
      navEnd();
      pending = null; rejected(request.requestId, request.spaceId);
    }
  }, 35000);
}
async function ensureManager() {
  if (frame || preparing || stopped) return;
  const row = snapshot && snapshot.spaces.find(item => item.id === snapshot.managerId && item.status === "running");
  if (!row) { if (pending) rejected(pending.requestId); pending = null; return; }
  preparing = true;
  try {
    managerView = { serviceEpoch: snapshot.serviceEpoch, spaceId: row.id, generation: row.generation, channel: audience.channel, origin: location.origin };
    frame = document.createElement("iframe");
    frame.title = "Spaces workbench";
    frame.referrerPolicy = "no-referrer";
    frame.allow = "clipboard-write";
    frame.src = "/workbench/" + audience.channel + (native ? "?native=1" : "?system=1");
    frame.addEventListener("load", () => {
      navEmit("iframe-load");
      if (stopped) return;
      frame.contentWindow.postMessage({ source: "dsh-spaces-view-parent", type: "ping", serviceEpoch: managerView.serviceEpoch,
        spaceId: managerView.spaceId, generation: managerView.generation, channel: managerView.channel }, location.origin);
    });
    navEmit("iframe-append");
    document.getElementById("status").remove(); document.body.append(frame);
    readyTimer = setTimeout(() => { if (!managerReady) { navEmit("deadline", { stage: "view" }); fail("view-ready-timeout"); } }, 35000);
  } catch (error) { fail("manager-view-request"); } finally { preparing = false; }
}
window.addEventListener("message", event => {
  if (stopped) return;
  const message = event.data;
  if (!message || typeof message !== "object" || Array.isArray(message)) return;
  if (frame && event.source === frame.contentWindow && event.origin === location.origin && managerView &&
      message.serviceEpoch === managerView.serviceEpoch && message.spaceId === managerView.spaceId &&
      message.generation === managerView.generation && message.channel === managerView.channel) {
    // A request to SHOW a Desktop confirmation, never authority to stop anything.
    if (native && managerReady && !pending && lastTarget === "@settings" &&
        message.source === "dsh-spaces-surface" && message.type === "service-stop-preview" &&
        Object.keys(message).sort().join(",") === "channel,generation,serviceEpoch,source,spaceId,type") {
      location.replace("#service-stop-preview/" + (++serviceStopPreview)); return;
    }
    if (message.source === "dsh-spaces-view") {
      const keys = Object.keys(message).sort().join(",");
      if (!["channel,generation,serviceEpoch,source,spaceId,state", "channel,generation,message,serviceEpoch,source,spaceId,state"].includes(keys) ||
          ("message" in message && typeof message.message !== "string")) return;
      if (message.state === "ready") { navEmit("view-ready", { accepted: true }); viewReady = true; managerReady = surfaceReady; if (managerReady) { clearTimeout(readyTimer); forwardSelection(); } }
      else if (message.state === "failed") fail("manager-view-failed");
      else if (message.state === "disconnected") fail("manager-disconnected");
    } else if (message.source === "dsh-spaces-surface" && message.type === "ready") {
      if (Object.keys(message).sort().join(",") !== "channel,generation,serviceEpoch,source,spaceId,type") return;
      navEmit("surface-ready", { accepted: true });
      surfaceReady = true; managerReady = viewReady;
      if (managerReady) { clearTimeout(readyTimer); forwardSelection(); }
    } else if (message.source === "dsh-spaces-surface" && pending && message.requestId === pending.requestId) {
      if (Object.keys(message).sort().join(",") !== "channel,generation,requestId,serviceEpoch,source,spaceId,target,type") return;
      if (message.type === "selected" && message.target === pending.spaceId) {
        navEmit("select-result", { result: "selected" }); navEnd();
        send("selected", { requestId: pending.requestId, ...(native ? { spaceId: pending.spaceId } : { target: pending.spaceId }) });
        // The completed selection decides which further fragment may follow.
        lastTarget = pending.spaceId; pending = null; clearTimeout(selectionTimer);
      } else if (message.type === "selection-failed") {
        navEmit("select-result", { result: "rejected" }); navEnd();
        rejected(pending.requestId); lastTarget = null; pending = null; clearTimeout(selectionTimer);
      }
    }
    return;
  }
  if (native || event.source !== parent || event.origin !== audience.parentOrigin ||
      message.source !== "dsh-spaces-portal-parent" || message.channel !== audience.channel) return;
  if (message.type === "intent") {
    const keys = Object.keys(message).sort().join(",");
    if (keys === "channel,intent,requestId,source,type" && message.intent === "create" &&
        Number.isSafeInteger(message.requestId) && message.requestId >= 1) forwardCreateIntent(message.requestId);
    else if (keys === "channel,intent,requestId,source,spaceId,type" && message.intent === "detail" &&
        Number.isSafeInteger(message.requestId) && message.requestId >= 1 &&
        typeof message.spaceId === "string" && /^[a-z0-9][a-z0-9-]{0,38}$/.test(message.spaceId)) {
      forwardDetailIntent({ requestId: message.requestId, spaceId: message.spaceId });
    }
    return;
  }
  if (!["channel,requestId,source,target,type", "channel,requestId,source,target,targetGeneration,type"].includes(Object.keys(message).sort().join(",")) ||
      message.type !== "select" ||
      !Number.isSafeInteger(message.requestId) || message.requestId < 1 ||
      !(message.target === "@settings" || typeof message.target === "string" && /^[a-z0-9][a-z0-9-]{0,38}$/.test(message.target)) ||
      ("targetGeneration" in message && (message.target === "@settings" || !Number.isSafeInteger(message.targetGeneration) || message.targetGeneration < 0))) return;
  // Cached status can lag a completed start/restart. The manager authorizes current running state.
  const allowed = snapshot && (message.target === "@settings" || snapshot.spaces.some(row => row.id === message.target && row.id !== snapshot.managerId));
  if (!allowed) { rejected(message.requestId, message.target); return; }
  pending = { requestId: message.requestId, spaceId: message.target, targetGeneration: message.targetGeneration };
  if (managerReady) forwardSelection(); else void ensureManager();
});
function nativeSelection() {
  if (!native || stopped || !snapshot) return;
  const intent = parseNativeCreateIntent(location.hash);
  if (intent !== null) { forwardCreateIntent(intent); return; }
  const detailIntent = parseNativeDetailIntent(location.hash);
  if (detailIntent !== null) { forwardDetailIntent(detailIntent); return; }
  const request = parseNativeSpaceHash(location.hash);
  if (!request || request.kind !== "select" || request.requestId <= lastNativeRequest) return;
  const { requestId, target, targetGeneration } = request; lastNativeRequest = requestId;
  const allowed = target === "@settings" || snapshot.spaces.some(row => row.id === target && row.id !== snapshot.managerId);
  if (!allowed) { send("selection-failed", {requestId, spaceId: target}); return; }
  navEmit("select-receive");
  pending = {requestId, spaceId: target, targetGeneration};
  if (managerReady) forwardSelection(); else void ensureManager();
}
/**
 * The host shell asks the manager for a new space through this closed
 * fragment. Only a completed settings selection may carry it and every id is
 * used once. The portal forwards that request and nothing else: it never
 * navigates, starts or mutates anything for it.
 */
function forwardCreateIntent(requestId) {
  if (requestId <= lastIntent) return;
  lastIntent = requestId;
  if (!managerReady || !frame || !managerView || pending || lastTarget !== "@settings") return;
  frame.contentWindow.postMessage({ source: "dsh-spaces-surface-parent", type: "intent", intent: "create", requestId,
    serviceEpoch: managerView.serviceEpoch, spaceId: managerView.spaceId, generation: managerView.generation,
    channel: managerView.channel }, location.origin);
}
function forwardDetailIntent(detailIntent) {
  if (detailIntent.requestId <= lastIntent) return;
  lastIntent = detailIntent.requestId;
  if (!managerReady || !frame || !managerView || pending || lastTarget !== "@settings") return;
  if (!snapshot || !snapshot.spaces.some(row => row.id === detailIntent.spaceId && row.id !== snapshot.managerId)) return;
  frame.contentWindow.postMessage({ source: "dsh-spaces-surface-parent", type: "intent", intent: "detail",
    requestId: detailIntent.requestId, targetSpaceId: detailIntent.spaceId,
    serviceEpoch: managerView.serviceEpoch, spaceId: managerView.spaceId, generation: managerView.generation,
    channel: managerView.channel }, location.origin);
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("visibilitychange", stateVisibilityChanged);
if (native) window.addEventListener("hashchange", nativeSelection);
window.addEventListener("pagehide", () => { armNavDiagBeacon(); navEmit("terminal"); flushNavDiag(true); navEnd(); stopped = true; abortStateStream(); lifetime.abort(); clearTimeout(selectionTimer); clearTimeout(readyTimer); });
void openStateStream();
</script></body></html>`;
}
