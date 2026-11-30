import { isNativeSpaceTarget, parsePortalFailure, parsePortalSnapshot, parseSpaceHostAudience, portalMessage, PORTAL_PARENT_SOURCE,
  type NativeSpaceTarget } from "../../../../../src/shared/space-host";
import type { NavDiagRecord } from "../../../../../src/shared/nav-diag";
import type { WorkbenchGuideApi, WorkbenchGuideRole } from "../../types";
import { hostTexts } from "./host-texts";
import { hostErrorDetail } from "./host-error-detail";
import type { HostLaunch, HostSurfaceTransport, LaunchSink, SurfaceTransportEvents } from "./host-shell-core";

export interface PortalFrame {
  readonly contentWindow: { postMessage(value: unknown, origin: string): void } | null;
  focus(): void;
  remove(): void;
}

export interface WebPortalEnvironment {
  origin(): string;
  channel(): string;
  setTimeout(handler: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  listen(handler: (event: { source: unknown; origin: string; data: unknown }) => void): () => void;
  createFrame(container: HTMLElement, src: string): PortalFrame;
}

export function browserWebPortalEnvironment(): WebPortalEnvironment {
  return {
    origin: () => window.location.origin,
    channel: () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join(""),
    setTimeout: (handler, ms) => setTimeout(handler, ms),
    clearTimeout: timer => clearTimeout(timer),
    listen: handler => {
      window.addEventListener("message", handler);
      return () => window.removeEventListener("message", handler);
    },
    createFrame: (container, src) => {
      const frame = document.createElement("iframe");
      frame.className = "dsh-host-portal-frame";
      frame.title = "Spaces surface";
      frame.dataset.spacesHostSurface = "true";
      frame.referrerPolicy = "no-referrer";
      frame.allow = "clipboard-write";
      frame.src = src;
      container.appendChild(frame);
      return frame;
    },
  };
}

/** The Web host surface and launch policy: one audience-bound portal iframe. */
export class WebPortalSurface implements HostSurfaceTransport, HostLaunch {
  private events!: SurfaceTransportEvents;
  private sink!: LaunchSink;
  private container?: HTMLElement;
  private frame?: PortalFrame;
  private portalOrigin?: string;
  private entryTimer?: ReturnType<typeof setTimeout>;
  private unlisten?: () => void;
  private role?: WorkbenchGuideRole;
  private intentSequence = 0;
  readonly channel: string;
  readonly trail: NavDiagRecord[] = [];

  constructor(private readonly guideApi: WorkbenchGuideApi, private readonly env: WebPortalEnvironment) {
    this.channel = env.channel();
  }

  bindEvents(events: SurfaceTransportEvents): this { this.events = events; return this; }
  bindSink(sink: LaunchSink): this { this.sink = sink; return this; }
  attach(container: HTMLElement): void { this.container = container; }
  get ready(): boolean { return !!this.frame; }
  note(): void {}
  outcome(): void {}
  visibility(): void {}

  private clearEntryTimer(): void {
    if (this.entryTimer !== undefined) this.env.clearTimeout(this.entryTimer);
    this.entryTimer = undefined;
  }

  private supportsTransport(): boolean {
    return !!parseSpaceHostAudience({ parentOrigin: this.env.origin(), channel: "0".repeat(32) });
  }

  async start(role: WorkbenchGuideRole): Promise<void> {
    this.role = role;
    if (!this.supportsTransport()) { this.sink.fail(hostTexts().unsupported, undefined, "launch"); return; }
    if (role.managerId) await this.connect();
    else this.sink.setPhase("initialize");
  }

  async initialize(): Promise<void> {
    if (this.sink.stopped || (this.sink.phase !== "initialize" && this.sink.phase !== "start")) return;
    if (!this.supportsTransport()) { this.sink.fail(hostTexts().unsupported, undefined, "launch"); return; }
    this.sink.setPhase("connecting");
    try {
      const result = await this.guideApi.initialize();
      if (this.sink.stopped) return;
      if (!result.ok || result.unavailable) {
        this.sink.fail((result.reasons ?? []).filter(reason => typeof reason === "string").join("\n") || null, undefined, "launch");
        return;
      }
      await this.connect();
    } catch (error) {
      if (!this.sink.stopped) this.sink.fail(hostErrorDetail(error), undefined, "launch", error);
    }
  }

  private async connect(): Promise<void> {
    if (this.sink.stopped || !this.container) return;
    this.sink.setPhase("connecting");
    const audience = parseSpaceHostAudience({ parentOrigin: this.env.origin(), channel: this.channel });
    if (!audience) throw new Error("unsupported-host-transport");
    const target = await this.guideApi.portalTarget(audience);
    if (this.sink.stopped) return;
    if (!target.available && !target.unavailable && this.role?.managerId) { this.sink.setPhase("start"); return; }
    if (!target.available || target.unavailable || typeof target.origin !== "string" ||
        !parseSpaceHostAudience({ parentOrigin: target.origin, channel: this.channel }) ||
        typeof target.path !== "string" || !/^\/portal-bootstrap\/[A-Za-z0-9_-]{32}$/.test(target.path)) {
      this.sink.fail((target.reasons ?? []).filter(reason => typeof reason === "string").join("\n") || null, undefined, "launch");
      return;
    }
    this.portalOrigin = target.origin;
    this.unlisten ??= this.env.listen(event => this.handleMessage(event));
    this.frame = this.env.createFrame(this.container, target.origin + target.path);
    this.clearEntryTimer();
    this.entryTimer = this.env.setTimeout(() => {
      if (!this.sink.stopped && this.sink.phase === "connecting") this.events.portalFailed({ reason: "portal-entry-timeout" });
    }, 30000);
  }

  private handleMessage(event: { source: unknown; origin: string; data: unknown }): void {
    if (this.sink.stopped || !this.frame?.contentWindow || !this.portalOrigin) return;
    const message = portalMessage(event, this.frame.contentWindow, this.portalOrigin, this.channel);
    if (!message) return;
    const keys = Object.keys(message).sort().join(",");
    if (message.type === "state" && keys === "channel,snapshot,source,type") {
      const snapshot = parsePortalSnapshot(message.snapshot);
      if (!snapshot) { this.events.portalFailed({ reason: "state-invalid" }); return; }
      if (this.sink.inventory && snapshot.serviceEpoch !== this.sink.inventory.serviceEpoch) {
        this.events.portalFailed({ reason: "service-changed" }); return;
      }
      const first = !this.sink.inventory;
      this.clearEntryTimer();
      this.sink.directory(snapshot);
      if (first) this.sink.ready();
    } else if (message.type === "failed" && keys === "channel,failure,source,type") {
      const failure = parsePortalFailure(message.failure);
      if (failure) this.events.portalFailed(failure);
    } else if ((message.type === "selected" || message.type === "selection-failed") &&
        keys === "channel,requestId,source,target,type" &&
        typeof message.requestId === "number" && isNativeSpaceTarget(message.target)) {
      if (message.type === "selected") this.events.selected(message.requestId, message.target);
      else this.events.rejected(message.requestId, message.target);
    }
  }

  async open(): Promise<void> {
    if (!this.frame) throw new Error("Spaces portal is not open.");
  }

  select(request: { requestId: number; target: NativeSpaceTarget; generation?: number }, guard: { current(): boolean; awaiting(): boolean }): void {
    if (!guard.current() || !this.frame?.contentWindow || !this.portalOrigin) return;
    this.frame.contentWindow.postMessage({ source: PORTAL_PARENT_SOURCE, channel: this.channel, type: "select",
      requestId: request.requestId, target: request.target,
      ...(request.generation === undefined ? {} : { targetGeneration: request.generation }) }, this.portalOrigin);
  }

  focus(): void { this.frame?.focus(); }

  handOverCreateIntent(): void {
    if (!this.frame?.contentWindow || !this.portalOrigin) { this.events.intentHandoffFailed("create"); return; }
    this.frame.contentWindow.postMessage({ source: PORTAL_PARENT_SOURCE, channel: this.channel, type: "intent",
      intent: "create", requestId: ++this.intentSequence }, this.portalOrigin);
  }

  handOverDetailIntent(spaceId: string): void {
    if (!this.frame?.contentWindow || !this.portalOrigin) { this.events.intentHandoffFailed("detail"); return; }
    this.frame.contentWindow.postMessage({ source: PORTAL_PARENT_SOURCE, channel: this.channel, type: "intent",
      intent: "detail", requestId: ++this.intentSequence, spaceId }, this.portalOrigin);
  }

  selectionDeadlineDetail(): string { return hostTexts().selectionDeadline; }
  settle(): void { this.clearEntryTimer(); }
  stop(): void { this.clearEntryTimer(); }
  dispose(): void {
    this.clearEntryTimer();
    this.unlisten?.(); this.unlisten = undefined;
    this.frame?.remove(); this.frame = undefined;
  }
}
