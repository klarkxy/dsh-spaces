import { parseNativeSpaceHash, parseNativePortalFailureHash, nativeCreateIntentHash, parseNativeCreateIntent, nativeDetailIntentHash, parseNativeDetailIntent,
  type NativeSpaceTarget, type PortalFailure } from "../../../../../src/shared/space-host";
import type { ClientFailureStage, WorkbenchGuideApi, WorkbenchReturnTarget } from "../../types";
import { createNavDiag, parseNavDiag, type NavDiagRecord } from "../../../../../src/shared/nav-diag";
import { hostTexts } from "./host-texts";
import { hostErrorDetail } from "./host-error-detail";

/** The desktop browser bridge offered by the official Desktop host. */
export interface DesktopBrowserBridge {
  acquire(workspace: string): Promise<{ lease: string; partition: string }>;
  release(lease: string): Promise<void>;
}

interface Guest extends HTMLElement { loadURL(url: string): Promise<void>; getURL(): string }

/**
 * The desktop browser bridge of the running host, or `null` when the host
 * does not offer one.
 */
export function desktopBrowserBridge(root: typeof globalThis = globalThis): DesktopBrowserBridge | null {
  const carrier = (root as unknown as { dshDesktop?: { protocolVersion?: number; browser?: DesktopBrowserBridge } }).dshDesktop;
  return root.location?.protocol === "dsh-app:" && root.location.hostname === "app" && root.parent === root.window &&
    carrier?.protocolVersion === 1 && typeof carrier.browser?.acquire === "function" && typeof carrier.browser.release === "function" ? carrier.browser : null;
}

export interface SurfaceTransportEvents {
  /** The portal acknowledged `#selected/<requestId>/<target>`. */
  selected(requestId: number, target: NativeSpaceTarget): void;
  /** The portal answered `#rejected/<requestId>/<target>`. */
  rejected(requestId: number, target: NativeSpaceTarget): void;
  /** The portal asked for `#service-stop-preview/<n>`. */
  serviceStopPreview(): void;
  /** `#failed` (null) or a parsed `#failed...` fragment (parse result, may be null). */
  portalFailed(failure: PortalFailure | null): void;
  /** A same-document intent load was rejected and its fragment is not committed. */
  intentHandoffFailed(kind: "create" | "detail"): void;
  /** Guest-side terminal failure. */
  fail(detail: string | null, stage: ClientFailureStage, cause?: unknown): void;
}

/** One native guest, one lifetime. It has no Node API or product script execution channel. */
export class NativeGuestTransport {
  private guest?: Guest;
  private lease?: string;
  private opening?: Promise<void>;
  private container?: HTMLElement;
  private nativeUrl?: string;
  readonly channel: string = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
  private lifetime = new AbortController();
  /** Monotonic id of the last create intent handed to the portal page. */
  private intentSequence = 0;
  private navTrail: NavDiagRecord[] = [];
  /** First-navigation diagnosis. Calls must not change navigation. */
  private navDiag = createNavDiag("controller", row => this.recordNavDiag(row));
  private navNavigateNoted = false;
  private navOutcomeNoted = false;
  private disposed = false;
  constructor(
    private guideApi: Pick<WorkbenchGuideApi, "returnTarget">,
    private bridge: DesktopBrowserBridge,
    private events: SurfaceTransportEvents,
    /** True while the controller is alive and a navigation still wants the guest (`!stopped && desiredGuest !== 0`). */
    private wanted: () => boolean,
  ) {}
  attach(container: HTMLElement): void {
    this.container = container;
  }
  get ready(): boolean {
    return !!this.guest && !!this.nativeUrl;
  }
  get trail(): NavDiagRecord[] {
    return [...this.navTrail];
  }
  note(ev: string, extra?: object): void {
    try { this.navDiag(ev, extra); } catch { /* diagnosis never changes navigation */ }
  }
  private navEnd() {
    try { this.navDiag.end(); } catch { /* diagnosis never changes navigation */ }
  }
  /** First selected, rejected, or portal failure closes the diagnosis. */
  outcome(ev: "ready" | "fail", endNow: boolean): void {
    if (this.navOutcomeNoted) return;
    this.navOutcomeNoted = true;
    this.note(ev);
    if (endNow) this.navEnd();
  }
  open(): Promise<void> {
    if (this.opening) return this.opening;
    this.opening = this.createGuest(); return this.opening;
  }
  private async createGuest() {
    const target: WorkbenchReturnTarget = await this.guideApi.returnTarget();
    this.note("return-target");
    if (!this.wanted()) { this.opening = undefined; return; }
    const origin = new URL(target.origin ?? "about:blank");
    if (!target.available || origin.origin !== target.origin || origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" ||
      origin.username || origin.password || !/^\/bootstrap\/[A-Za-z0-9_-]{16,128}$/.test(target.path ?? "")) throw Error("return target rejected");
    const reservation = await this.bridge.acquire("dsh-spaces:" + target.origin + ":" + this.channel);
    this.note("bridge-acquired");
    if (!this.wanted()) {
      this.opening = undefined;
      await this.bridge.release(reservation.lease).catch(() => console.error("Spaces native guest release failed."));
      return;
    }
    this.lease = reservation.lease;
    const element = document.createElement("webview") as Guest; this.guest = element;
    this.note("guest-created");
    element.className = "dsh-native-guest";
    element.setAttribute("partition", reservation.partition);
    element.setAttribute("name", reservation.lease);
    element.setAttribute("src", "about:blank#" + reservation.lease);
    element.setAttribute("aria-label", hostTexts().guestContent);
    const ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      let initialFinished = false;
      const finish = (error: Error | null = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.lifetime.signal.removeEventListener("abort", aborted);
        element.removeEventListener("did-stop-loading", onStop);
        error ? reject(error) : resolve();
      };
      const aborted = () => finish(new Error("native guest load aborted"));
      const timeout = setTimeout(() => finish(new Error(hostTexts().guestInitialLoadTimeout)), 15000);
      this.lifetime.signal.addEventListener("abort", aborted, { once: true });
      // dom-ready is only an observation. Electron can settle the next loadURL
      // on this blank page's did-finish-load or did-stop-loading, so bootstrap
      // waits until that finish has been seen and its stop has arrived.
      element.addEventListener("dom-ready", () => { this.note("guest-dom-ready"); }, { once: true });
      element.addEventListener("did-finish-load", () => { initialFinished = true; }, { once: true });
      const onStop = () => {
        if (settled || !initialFinished) return;
        this.note("guest-load-stopped");
        finish();
      };
      element.addEventListener("did-stop-loading", onStop);
    });
    element.addEventListener("did-fail-load", event => {
      const failure = event as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean; validatedURL?: string };
      try {
        this.navDiag("did-fail-load", {
          url: failure.validatedURL, isMainFrame: failure.isMainFrame, errorCode: failure.errorCode,
          ignored: failure.isMainFrame === false || failure.errorCode === -3,
        });
      } catch { /* diagnosis never changes the failure decision */ }
      if (failure.isMainFrame !== false && failure.errorCode !== -3) {
        // The validated URL can carry credentials; only the numeric code and its description are reported.
        const bits = [
          typeof failure.errorCode === "number" ? String(failure.errorCode) : null,
          typeof failure.errorDescription === "string" && failure.errorDescription ? failure.errorDescription : null,
        ].filter((part): part is string => part !== null);
        this.events.fail(hostTexts().guestLoadFailed.replace("{detail}", bits.join(" ") || "unknown"), "guest-load");
      }
    });
    element.addEventListener("did-start-navigation", event => { this.note("did-start-navigation", event); });
    element.addEventListener("did-frame-navigate", event => { this.note("did-frame-navigate", event); });
    element.addEventListener("render-process-gone", event => {
      const details = (event as Event & { details?: { reason?: unknown; exitCode?: unknown } }).details;
      const bits = [
        typeof details?.reason === "string" && details.reason ? details.reason : null,
        typeof details?.exitCode === "number" ? String(details.exitCode) : null,
      ].filter((part): part is string => part !== null);
      this.events.fail(hostTexts().guestProcessGone.replace("{detail}", bits.join(", ") || "unknown"), "guest-crashed");
    });
    element.addEventListener("did-navigate-in-page", event => { this.note("did-navigate-in-page", event); this.observe(); });
    this.container!.append(element); await ready;
    if (!this.wanted()) {
      element.remove(); this.guest = undefined; this.opening = undefined;
      const lease = this.lease; this.lease = undefined;
      if (lease) await this.bridge.release(lease).catch(() => console.error("Spaces native guest release failed."));
      return;
    }
    this.nativeUrl = target.origin + "/native/" + this.channel;
    // Exchange the single-use token directly into the native portal. Visiting
    // the ordinary root first also mounts a manager UI that is then discarded.
    this.note("bootstrap-load-start");
    try {
      await element.loadURL(target.origin + target.path + "?native=" + this.channel);
    } catch (error) {
      this.note("bootstrap-load-reject");
      throw new Error(hostTexts().guestBootstrapFailed, { cause: error });
    }
    this.note("bootstrap-load-complete");
    if (!this.disposed && element.getURL() !== this.nativeUrl) throw Error("native channel rejected");
    element.addEventListener("did-navigate", () => { if (!this.disposed && !element.getURL().startsWith(this.nativeUrl! + "#") && element.getURL() !== this.nativeUrl) this.events.fail(hostTexts().guestNavigatedAway, "guest-navigated"); });
  }
  private observe(observedUrl?: string) {
    if (this.disposed || !this.guest || !this.nativeUrl) return;
    let url: URL;
    try { url = new URL(observedUrl ?? this.guest.getURL()); }
    catch { this.events.fail(hostTexts().invalidPortalAddress, "guest-navigated"); return; }
    if (url.origin + url.pathname !== this.nativeUrl || url.search || url.username || url["password"]) { this.events.fail(hostTexts().invalidPortalAddress, "guest-navigated"); return; }
    if (/^#service-stop-preview\/[1-9][0-9]{0,9}$/.test(url.hash)) {
      this.events.serviceStopPreview();
      return;
    }
    if (url.hash === "#failed") { this.events.portalFailed(null); return; }
    if (url.hash.startsWith("#failed")) {
      this.events.portalFailed(parseNativePortalFailureHash(url.hash));
      return;
    }
    // Create and detail intents are requests, never answers and never failures.
    if (parseNativeCreateIntent(url.hash) !== null || parseNativeDetailIntent(url.hash) !== null) return;
    const answer = parseNativeSpaceHash(url.hash);
    if (!answer || answer.kind === "select") return;
    if (answer.kind === "rejected") this.events.rejected(answer.requestId, answer.target);
    else this.events.selected(answer.requestId, answer.target);
  }
  select(request: { requestId: number; target: NativeSpaceTarget; generation?: number },
         guard: { current(): boolean; awaiting(): boolean }): void {
    const { requestId, target, generation } = request;
    if (!this.navNavigateNoted) {
      this.navNavigateNoted = true;
      this.note("user-select", { targetKind: target === "@settings" ? "settings" : "space" });
    }
    const fragment = "#select/" + requestId + "/" + target + (generation === undefined ? "" : "/" + generation);
    let selectRejected = false;
    void this.open().then(async () => {
      if (!guard.current()) return;
      this.note("select-load-start");
      try {
        await this.guest!.loadURL(this.nativeUrl! + fragment);
      } catch (error) {
        selectRejected = true;
        throw error;
      }
      this.note("select-load-complete");
    }).catch((error) => {
      this.note("select-load-reject");
      if (!guard.awaiting()) return;
      // Electron can reject the request URL after the page has already acknowledged
      // the same-document navigation. Read that exact acknowledgement before failing.
      try {
        const actual = this.guest?.getURL();
        this.observe(actual);
        // The fragment is already committed even when Electron rejects loadURL.
        // Keep waiting for its bounded acknowledgement; do not send it again.
        if (guard.awaiting() && actual !== this.nativeUrl + fragment) {
          this.events.fail(
            selectRejected ? hostTexts().selectionLoadMismatch : hostErrorDetail(error) ?? hostTexts().guestOpenFailed,
            selectRejected ? "navigation" : "guest-bootstrap",
            error,
          );
        }
      } catch (innerError) { this.events.fail(hostErrorDetail(innerError), "navigation", innerError); }
    });
  }
  focus(): void {
    this.guest?.focus();
  }
  /**
   * The manager guest lives in another origin than this shell. The portal
   * page in between carries the closed create intent to it.
   */
  handOverCreateIntent(): void {
    const intent = this.nativeUrl + nativeCreateIntentHash(++this.intentSequence);
    // Electron can reject the same-document hash load after the fragment is
    // already committed. The committed URL decides; a rejected hash load
    // never fails this shell.
    void this.guest!.loadURL(intent).catch(() => {
      try {
        if (this.guest?.getURL() !== intent) this.events.intentHandoffFailed("create");
      } catch { this.events.intentHandoffFailed("create"); }
    });
  }
  handOverDetailIntent(spaceId: string): void {
    const intent = this.nativeUrl + nativeDetailIntentHash(++this.intentSequence, spaceId);
    void this.guest!.loadURL(intent).catch(() => {
      try {
        if (this.guest?.getURL() !== intent) this.events.intentHandoffFailed("detail");
      } catch { this.events.intentHandoffFailed("detail"); }
    });
  }
  selectionDeadlineDetail(): string {
    const ignoredEvents = new Set([
      "did-start-navigation",
      "did-frame-navigate",
      "did-navigate-in-page",
      "deadline",
      "fail",
      "terminal",
      "destroyed",
    ]);
    const tail = this.navTrail.filter(row => !ignoredEvents.has(row.ev)).slice(-5);
    if (tail.length === 0) return hostTexts().selectionDeadline;
    const stages = tail.map(row => `${row.src}:${row.ev}${row.stage ? `(${row.stage})` : ""}`).join(" -> ");
    return hostTexts().selectionDeadline + hostTexts().selectionStageSuffix.replace("{stages}", stages);
  }
  private recordNavDiag(row: NavDiagRecord) {
    const clean = parseNavDiag(JSON.stringify(row));
    if (!clean) return;
    if (this.navTrail.length >= 64) this.navTrail.shift();
    this.navTrail.push(clean);
  }
  dispose(): void {
    this.disposed = true;
    this.lifetime.abort();
    this.guest?.remove(); this.guest = undefined;
    const lease = this.lease; this.lease = undefined;
    if (lease) void this.bridge.release(lease).catch(() => console.error("Spaces native guest release failed."));
    this.note("destroyed");
    this.navEnd();
  }
}
