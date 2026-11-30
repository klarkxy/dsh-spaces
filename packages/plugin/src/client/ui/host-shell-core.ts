import { isNativeSpaceTarget, portalFailureDetail, parsePortalSnapshot, PORTAL_SPACE_RE,
  type NativeSpaceTarget, type PortalSnapshot, type PortalFailure, type PortalCreation } from "../../../../../src/shared/space-host";
import type { NavDiagRecord } from "../../../../../src/shared/nav-diag";
import type { ClientFailureReport, ClientFailureStage, DesktopLaunchState, DesktopSpaceAction, WorkbenchGuideApi, WorkbenchGuideRole } from "../../types";
import { publicGuideDetail } from "../guide-detail";
import { WorkbenchRemoteError } from "../workbench-remote";
import { hostTexts } from "./host-texts";
import { hostErrorDetail } from "./host-error-detail";
import { HostActivityPoller, type HostGlow } from "../host-activity";

type HostLaunchPhase = DesktopLaunchState["phase"];
type HostNavigationIntent = "settings" | "create" | "detail";
export const MAIN_HOST_IDS = new Set(["desktop", "web"]);
export type HostShellState = { phase: "loading" | "initialize" | "start" | HostLaunchPhase | "ready" | "stopping" | "service-stopped" | "failed"; inventory: PortalSnapshot | null;
  selected: "current" | NativeSpaceTarget; pending: NativeSpaceTarget | null; error: string | null; detail: string | null;
  failedAt: string | null; cleanupDetail: string | null; instanceRetained: boolean | null;
  portalFailure: PortalFailure | null; guide: boolean;
  navigationIntent: HostNavigationIntent | null; createHandoff: boolean;
  operation: { spaceId: string; action: DesktopSpaceAction["action"] } | null; operationError: string | null;
  notice: string | null; serviceStopRequest: number;
  spaceConfirmation: { request: DesktopSpaceAction; activity: "busy" | "unknown" } | null;
  creationFailed: PortalCreation | null;
  /** Per-space button glow for the current native host space: green while working, yellow while needing attention. */
  hostGlow: HostGlow };

/** The surface the core drives; NativeGuestTransport implements it today. */
export interface HostSurfaceTransport {
  readonly channel: string;
  readonly ready: boolean;
  readonly trail: NavDiagRecord[];
  attach(container: HTMLElement): void;
  note(ev: string, extra?: object): void;
  outcome(ev: "ready" | "fail", endNow: boolean): void;
  open(): Promise<void>;
  select(request: { requestId: number; target: NativeSpaceTarget; generation?: number }, guard: { current(): boolean; awaiting(): boolean }): void;
  focus(): void;
  handOverCreateIntent(): void;
  handOverDetailIntent(spaceId: string): void;
  selectionDeadlineDetail(): string;
  dispose(): void;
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

export type LaunchDiagnostics = { detail: string | null; cleanupDetail: string | null; instanceRetained: boolean | null };

/** What the launch policy may observe and change on the host shell core. */
export interface LaunchSink {
  readonly stopped: boolean;
  readonly phase: HostShellState["phase"];
  readonly inventory: PortalSnapshot | null;
  /** The document is hidden (the controller's visibilityDocument state). */
  readonly hidden: boolean;
  /** Busy launch phases and "idle": `patch({ phase })`. */
  setPhase(phase: Exclude<HostShellState["phase"], "ready" | "failed" | "service-stopped" | "stopping">): void;
  /** One accepted directory snapshot: `patch({ phase: "ready", inventory: snapshot })`. */
  directory(snapshot: PortalSnapshot): void;
  /** The first directory after a ready launch was accepted: controller runs `consumeIntent()` if `!stopped && phase === "ready"`. */
  ready(): void;
  /** Launch record says stopped: the old `finishStopped(diagnostics)` body. */
  serviceStopped(diagnostics: LaunchDiagnostics): void;
  /** Terminal failure: controller `fail(detail, null, diagnostics, stage, cause)`. */
  fail(detail: string | null, diagnostics: { cleanupDetail: string | null; instanceRetained: boolean | null } | undefined, stage: ClientFailureStage, cause?: unknown): void;
}

/** How the core reaches "ready" and receives its directory; DesktopLaunchPolicy implements it today. */
export interface HostLaunch {
  start(role: WorkbenchGuideRole): Promise<void>;
  visibility(hidden: boolean): void;
  settle(error: unknown): void;
  stop(): void;
}

export interface HostShellParts {
  transport(events: SurfaceTransportEvents, wanted: () => boolean): HostSurfaceTransport;
  launch(sink: LaunchSink): HostLaunch;
}

export interface HostShellOptions {
  /** Failure stage reported when the role read or launch start throws. */
  launchStage: ClientFailureStage;
  /** Outer selection deadline. */
  selectionDeadlineMs: number;
  /** ClientFailureReport.surface value. */
  surface: ClientFailureReport["surface"];
}

/** The host-neutral shell state machine driving one surface transport and launch policy. */
export class HostShellCore {
  protected state: HostShellState = { phase: "loading", inventory: null, selected: "current", pending: null, error: null, detail: null, failedAt: null, cleanupDetail: null, instanceRetained: null, portalFailure: null, guide: false, navigationIntent: null, createHandoff: false, operation: null, operationError: null, notice: null, serviceStopRequest: 0, spaceConfirmation: null, creationFailed: null, hostGlow: null };
  /** Creation job ids seen queued/running this session; failed entries need it to stay visible. */
  private seenCreations = new Set<string>();
  private dismissedCreations = new Set<string>();
  private listeners = new Set<() => void>();
  protected stopped = false;
  private started = false;
  private selectionTimer?: ReturnType<typeof setTimeout>;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private sequence = 0;
  /** Non-zero while a navigation still wants the native guest. Main clears it. */
  private desiredGuest = 0;
  /** Set only for the settings selection that openCreate is performing. */
  private selectingCreate = false;
  private readySpaces = new Map<string, number>();
  private failedSpaces = new Map<string, number>();
  private navigationGeneration?: number;
  protected role: WorkbenchGuideRole | null = null;
  private launch: HostLaunch;
  private transport: HostSurfaceTransport;
  /** Set while the next settings selection must also open the create dialog. */
  private createIntent = false;
  /** Set while the next settings selection must open one space's detail page. */
  private detailIntentSpaceId: string | null = null;
  /** Latest settings or create choice. Main, failure and stop clear it. */
  private intent: HostNavigationIntent | null = null;
  /** Current-space sidebar button glow; absent when the host offers no `hostActivity`. */
  private activityPoller?: HostActivityPoller;
  private visibilityChangedAt: string | null = null;
  private visibilityDocument?: Document;
  private visibilityListener?: () => void;
  constructor(protected readonly guideApi: WorkbenchGuideApi, parts: HostShellParts, private readonly options: HostShellOptions) {
    const host = this;
    this.launch = parts.launch({
      get stopped() { return host.stopped; },
      get phase() { return host.state.phase; },
      get inventory() { return host.state.inventory; },
      get hidden() { return host.visibilityDocument?.visibilityState === "hidden"; },
      setPhase: phase => host.patch({ phase, ...(phase === "initialize" || phase === "start" ? { guide: true } : {}) }),
      directory: snapshot => host.patch({ phase: "ready", inventory: snapshot }),
      ready: () => { if (!host.stopped && host.state.phase === "ready") host.consumeIntent(); },
      serviceStopped: diagnostics => host.finishStopped(diagnostics),
      fail: (detail, diagnostics, stage, cause) => host.fail(detail, null, diagnostics, stage, cause),
    });
    this.transport = parts.transport({
      selected: (requestId, target) => this.transportSelected(requestId, target),
      rejected: (requestId, target) => this.transportRejected(requestId, target),
      serviceStopPreview: () => this.transportServiceStopPreview(),
      portalFailed: failure => this.transportPortalFailed(failure),
      intentHandoffFailed: kind => this.transportIntentHandoffFailed(kind),
      fail: (detail, stage, cause) => this.transportFail(detail, stage, cause),
    }, () => !this.stopped && this.desiredGuest !== 0);
    const read = guideApi.hostActivity?.bind(guideApi);
    if (read) this.activityPoller = new HostActivityPoller(read, hostGlow => this.patch({ hostGlow }));
    const visibilityDocument = typeof document === "undefined" ? undefined : document;
    if (visibilityDocument && typeof visibilityDocument.addEventListener === "function") {
      this.visibilityDocument = visibilityDocument;
      this.visibilityListener = () => {
        this.visibilityChangedAt = new Date().toISOString();
        this.launch.visibility(visibilityDocument.visibilityState === "hidden");
      };
      visibilityDocument.addEventListener("visibilitychange", this.visibilityListener);
    }
  }
  get disposedBeforeTerminal(): boolean {
    return this.stopped && this.state.phase !== "failed" && this.state.phase !== "service-stopped";
  }
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = () => this.state;
  get supportsSpaceActions() { return !!this.guideApi.spaceAction && this.role?.capabilities.spaceActions === true; }
  get hostProfileId(): string | null { return this.role?.profileId ?? null; }
  spaceStatus = (spaceId: string): string => {
    const row = this.state.inventory?.spaces.find(space => space.id === spaceId);
    if (!row) return "unknown";
    if (this.state.operation?.spaceId === spaceId) return this.state.operation.action === "stop" ? "stopping" : row.status === "running" ? "opening" : "starting";
    if (row.status !== "running") return row.status;
    if (this.state.pending === spaceId) return "opening";
    if (this.failedSpaces.get(spaceId) === row.generation) return "failed";
    return this.readySpaces.get(spaceId) === row.generation ? "running" : "unopened";
  };
  dismissOperationError = () => this.patch({ operationError: null });
  protected notify(notice: string) {
    clearTimeout(this.noticeTimer); this.patch({ notice });
    this.noticeTimer = setTimeout(() => this.patch({ notice: null }), 8000);
  }
  protected patch(change: Partial<HostShellState>) {
    if ("inventory" in change) {
      for (const table of [this.readySpaces, this.failedSpaces]) {
        for (const [id, generation] of table) {
          if (!change.inventory?.spaces.some(row => row.id === id && row.status === "running" && row.generation === generation) ||
              change.inventory.serviceEpoch !== this.state.inventory?.serviceEpoch) table.delete(id);
        }
      }
      if (change.inventory && change.inventory.serviceEpoch !== this.state.inventory?.serviceEpoch) {
        this.seenCreations.clear(); this.dismissedCreations.clear();
      }
      for (const creation of change.inventory?.creating ?? []) {
        if (creation.status !== "failed") this.seenCreations.add(creation.jobId);
      }
    }
    this.state = { ...this.state, ...change }; for (const fn of this.listeners) fn();
  }
  /** Creation placeholders visible in this session: all active, plus failed ones seen while active and not dismissed. */
  visibleCreations = (): PortalCreation[] => {
    const creating = this.state.inventory?.creating ?? [];
    return creating.filter(creation =>
      creation.status !== "failed" || (this.seenCreations.has(creation.jobId) && !this.dismissedCreations.has(creation.jobId)));
  };
  dismissCreation = (jobId: string): void => {
    this.dismissedCreations.add(jobId);
    this.patch(this.state.creationFailed?.jobId === jobId ? { creationFailed: null } : {});
  };
  openCreation = (creation: PortalCreation): void => {
    if (creation.status === "failed") { this.patch({ creationFailed: creation }); return; }
    this.select("@settings");
  };
  closeCreationFailed = (): void => { this.patch({ creationFailed: null }); };
  protected reasonText(reasons: string[] | undefined): string | null {
    return this.reasonLines(reasons);
  }
  private reasonLines(reasons: string[] | undefined): string | null {
    const lines = (reasons ?? []).map(item => publicGuideDetail(item)).filter(Boolean);
    return lines.length ? lines.join("\n") : null;
  }
  async start(container: HTMLElement) {
    if (this.started) return;
    this.started = true;
    this.transport.attach(container);
    this.activityPoller?.start();
    try {
      const role = await this.guideApi.role();
      if (this.stopped) return;
      if (role.unavailable || !role.profileId) return this.fail(this.reasonText(role.reasons), null, undefined, "role");
      this.role = role;
      await this.launch.start(role);
    } catch (error) {
      if (!this.stopped) this.fail(hostErrorDetail(error), null, undefined, this.options.launchStage, error);
    }
  }
  private finishStopped(diagnostics: LaunchDiagnostics) {
    this.intent = null; this.createIntent = false; this.detailIntentSpaceId = null; this.desiredGuest = 0;
    this.patch({ phase: "service-stopped", guide: false, selected: "current", pending: null, navigationIntent: null, createHandoff: false,
      error: null, detail: diagnostics.detail, failedAt: null, cleanupDetail: diagnostics.cleanupDetail, instanceRetained: diagnostics.instanceRetained, inventory: null });
  }
  private consumeIntent() {
    const intent = this.intent;
    if (!intent || this.stopped || this.state.phase !== "ready") return;
    this.intent = null;
    this.patch({ navigationIntent: null });
    if (intent === "create") {
      this.createIntent = true;
      this.detailIntentSpaceId = null;
      this.selectingCreate = true;
      this.patch({ createHandoff: true });
      this.select("@settings");
      this.selectingCreate = false;
      return;
    }
    if (intent === "detail" && this.detailIntentSpaceId) {
      this.createIntent = false;
      this.selectingCreate = true;
      this.patch({ createHandoff: false });
      this.select("@settings");
      this.selectingCreate = false;
      return;
    }
    this.createIntent = false;
    this.detailIntentSpaceId = null;
    this.patch({ createHandoff: false });
    this.select("@settings");
  }
  showCurrent = () => {
    this.sequence++; this.desiredGuest = 0; clearTimeout(this.selectionTimer);
    this.createIntent = false; this.detailIntentSpaceId = null; this.intent = null;
    this.patch({ selected: "current", pending: null, guide: false, navigationIntent: null, createHandoff: false });
  };

  /**
   * Open the create dialog of the workbench.
   *
   * The desktop shell does not own the management surface: it navigates the
   * guest to its settings page and then hands over a closed create intent
   * through the portal fragment. The portal page forwards that intent to the
   * guest, which opens its own create dialog on top of the settings page.
   */
  openCreate = () => {
    if (this.stopped) { this.clearNavigationIntent(); this.select("@settings"); return; }
    if (this.state.phase === "failed" || this.state.phase === "service-stopped" || this.state.phase === "stopping") {
      this.clearNavigationIntent();
      if (this.state.phase !== "stopping") this.select("@settings");
      return;
    }
    this.createIntent = true;
    this.detailIntentSpaceId = null;
    this.intent = "create";
    this.patch({ navigationIntent: "create", createHandoff: true, ...(this.state.phase === "ready" ? {} : { guide: true }) });
    if (this.state.phase !== "ready") return;
    this.selectingCreate = true;
    this.select("@settings");
    this.selectingCreate = false;
  };
  /**
   * Open one space's detail page inside the workbench settings surface.
   *
   * Navigates the guest to `@settings` first and then hands over a closed
   * `#intent/detail/<requestId>/<spaceId>` fragment through the portal.
   */
  openSpaceSettings = (spaceId: string) => {
    if (!PORTAL_SPACE_RE.test(spaceId) || MAIN_HOST_IDS.has(spaceId) || spaceId === this.state.inventory?.managerId) return;
    if (this.stopped) { this.clearNavigationIntent(); this.select("@settings"); return; }
    if (this.state.phase === "failed" || this.state.phase === "service-stopped" || this.state.phase === "stopping") {
      this.clearNavigationIntent();
      if (this.state.phase !== "stopping") this.select("@settings");
      return;
    }
    if (this.state.phase === "ready" && this.state.selected === "@settings" && !this.state.pending &&
        !this.state.guide && !this.state.operation && this.transport.ready) {
      this.clearNavigationIntent();
        this.transport.focus();
      this.transport.handOverDetailIntent(spaceId);
      return;
    }
    this.createIntent = false;
    this.detailIntentSpaceId = spaceId;
    this.intent = "detail";
    this.patch({ navigationIntent: "detail", createHandoff: false, ...(this.state.phase === "ready" ? {} : { guide: true }) });
    if (this.state.phase !== "ready") return;
    this.selectingCreate = true;
    this.select("@settings");
    this.selectingCreate = false;
  };
  select = (target: NativeSpaceTarget) => {
    if (!isNativeSpaceTarget(target)) return;
    // After a failure this controller is stopped for good (let it crash). A
    // later click shows the recorded failure again instead of doing nothing;
    // it never reconnects or retries.
    if (this.stopped) { if (["failed", "service-stopped", "stopping"].includes(this.state.phase) && !this.state.guide) this.patch({ guide: true }); return; }
    if (this.state.phase === "stopping") return;
    if (this.state.phase !== "ready") {
      if (target !== "@settings" || this.selectingCreate) return;
      this.createIntent = false;
      this.detailIntentSpaceId = null;
      this.intent = this.state.phase === "failed" || this.state.phase === "service-stopped" ? null : "settings";
      this.patch({ navigationIntent: this.intent, createHandoff: false, guide: true });
      return;
    }
    if (target === "@settings" && !this.selectingCreate) {
      this.createIntent = false;
      this.detailIntentSpaceId = null;
      this.intent = null;
      this.patch({ navigationIntent: null, createHandoff: false });
    }
    if (this.state.operation) return;
    const inventory = this.state.inventory;
    const running = inventory?.spaces.some(s => s.id === target && s.id !== inventory.managerId && s.status === "running");
    // Navigation to a live child is presentation only. The manager owns the
    // ready-frame cache and validates its identity before acknowledging it.
    if (!target.startsWith("@") && !running && this.supportsSpaceActions) {
      void this.spaceAction(target, "open"); return;
    }
    if (!target.startsWith("@") && !running) {
      this.patch({ guide: true, error: hostTexts().spaceNotRunning, detail: null }); return;
    }
    this.navigate(target);
  };

  cancelSpaceAction = () => this.patch({ spaceConfirmation: null });
  confirmSpaceAction = () => {
    const confirmed = this.state.spaceConfirmation;
    if (!confirmed) return;
    this.patch({ spaceConfirmation: null });
    void this.spaceAction(confirmed.request.spaceId, confirmed.request.action, confirmed.request);
  };
  spaceAction = async (spaceId: string, action: DesktopSpaceAction["action"], confirmed?: DesktopSpaceAction) => {
    const inventory = this.state.inventory;
    if (this.stopped || this.state.phase !== "ready" || this.state.operation || !this.supportsSpaceActions ||
        !inventory || !inventory.spaces.some(row => row.id === spaceId && row.id !== inventory.managerId && !MAIN_HOST_IDS.has(row.id))) return;
    let request: DesktopSpaceAction = { spaceId, action, serviceEpoch: inventory.serviceEpoch };
    if (action === "stop" || action === "restart") {
      if (confirmed) {
        if (confirmed.serviceEpoch !== inventory.serviceEpoch || confirmed.expectedGeneration !== inventory.spaces.find(row => row.id === spaceId)?.generation) {
          this.patch({ operationError: hostTexts().spaceChangedRetry }); return;
        }
        request = confirmed;
      } else {
        this.patch({ operation: { spaceId, action }, operationError: null });
        try {
          const activity = this.guideApi.spaceActivity ? await this.guideApi.spaceActivity(spaceId, inventory.serviceEpoch)
            : { activity: "unknown" as const, generation: inventory.spaces.find(row => row.id === spaceId)!.generation };
          if (this.stopped) return;
          request.expectedGeneration = activity.generation;
          if (activity.activity !== "idle") {
            this.patch({ operation: null, spaceConfirmation: { request: { ...request, interruptAccepted: true }, activity: activity.activity } }); return;
          }
        } catch (error) {
          if (!this.stopped) this.patch({ operation: null, operationError: hostErrorDetail(error) }); return;
        }
      }
    }
    const enter = action === "open" || action === "start" || (action === "restart" && this.state.selected === spaceId);
    if (action === "stop" || action === "restart") { this.readySpaces.delete(spaceId); this.failedSpaces.delete(spaceId); }
    if ((action === "stop" || action === "restart") && (this.state.selected === spaceId || this.state.pending === spaceId)) this.showCurrent();
    const intent = enter ? ++this.sequence : this.sequence;
    if (enter) this.desiredGuest = intent;
    if (enter) clearTimeout(this.selectionTimer);
    this.patch({ ...(enter ? { pending: null } : {}), operation: { spaceId, action }, operationError: null });
    // This explicit open owns both operations. Preparing the authenticated
    // presentation can run alongside the child launch; it never starts a child.
    const preparation = enter ? this.transport.open().then(() => null, error => ({ error })) : null;
    try {
      const snapshot = parsePortalSnapshot(await this.guideApi.spaceAction!(request));
      if (this.stopped) return;
      if (!snapshot || snapshot.serviceEpoch !== inventory.serviceEpoch) throw Error("The space service changed during the operation.");
      this.patch({ inventory: snapshot, operation: null, ...(enter && intent === this.sequence ? { pending: spaceId } : {}) });
      const name = snapshot.spaces.find(row => row.id === spaceId)?.displayName ?? spaceId;
      if (action === "stop") this.notify(hostTexts().spaceStoppedNotice.replace("{name}", name));
      else if (action === "restart") this.notify(hostTexts().spaceRestartedNotice.replace("{name}", name));
      else if (inventory.spaces.find(row => row.id === spaceId)?.status !== "running") this.notify(hostTexts().spaceStartedNotice.replace("{name}", name));
      if (enter && intent === this.sequence) {
        const prepared = await preparation;
        if (this.stopped || intent !== this.sequence) return;
        if (prepared) { this.fail(hostErrorDetail(prepared.error), null, undefined, "guest-bootstrap", prepared.error); return; }
        this.navigate(spaceId);
      }
    } catch (error) {
      if (!this.stopped) this.patch({ operation: null, operationError: hostErrorDetail(error) ?? hostTexts().spaceActionFailed });
    }
  };

  private navigate(target: NativeSpaceTarget) {
    const requestId = ++this.sequence;
    this.desiredGuest = requestId;
    const generation = target.startsWith("@") ? undefined : this.state.inventory?.spaces.find(row => row.id === target)?.generation;
    this.navigationGeneration = generation;
    this.patch({ pending: target, error: null, detail: null, guide: false });
    clearTimeout(this.selectionTimer);
    this.selectionTimer = setTimeout(() => {
      if (this.sequence === requestId) {
        this.transport.note("deadline", { stage: "selection" });
        this.fail(this.transport.selectionDeadlineDetail(), null, undefined, "selection-timeout");
      }
    }, this.options.selectionDeadlineMs);
    this.transport.select({ requestId, target, generation }, {
      current: () => !this.stopped && requestId === this.sequence,
      awaiting: () => !this.stopped && requestId === this.sequence && this.state.pending === target,
    });
  }
  private transportSelected(requestId: number, target: NativeSpaceTarget): void {
    if (this.stopped) return;
    if (requestId !== this.sequence || target !== this.state.pending) return;
    clearTimeout(this.selectionTimer);
    const row = this.state.inventory?.spaces.find(space => space.id === target);
    if (row?.status === "running" && row.generation === this.navigationGeneration) { this.readySpaces.set(row.id, row.generation); this.failedSpaces.delete(row.id); }
    this.patch({ selected: target, pending: null, guide: false });
    this.transport.focus();
    if (this.createIntent && target === "@settings") {
      this.createIntent = false;
      this.detailIntentSpaceId = null;
      this.transport.handOverCreateIntent();
    } else if (this.detailIntentSpaceId && target === "@settings") {
      const spaceId = this.detailIntentSpaceId;
      this.detailIntentSpaceId = null;
      this.transport.handOverDetailIntent(spaceId);
    }
    this.transport.outcome("ready", true);
  }
  private transportRejected(requestId: number, target: NativeSpaceTarget): void {
    if (this.stopped) return;
    if (requestId !== this.sequence || target !== this.state.pending) return;
    clearTimeout(this.selectionTimer);
    const row = this.state.inventory?.spaces.find(space => space.id === target);
    this.readySpaces.delete(target);
    if (row) this.failedSpaces.set(row.id, row.generation);
    this.patch({ pending: null, guide: true, error: hostTexts().spaceViewFailed, detail: null });
    this.transport.outcome("fail", true);
    this.reportFailure("selection-rejected", hostTexts().spaceViewFailed, new Date().toISOString());
  }
  private transportServiceStopPreview(): void {
    if (this.state.phase === "ready" && this.state.selected === "@settings" && !this.state.pending && !this.state.operation)
      this.patch({ serviceStopRequest: this.state.serviceStopRequest + 1 });
  }
  private transportPortalFailed(failure: PortalFailure | null): void {
    this.fail(failure ? portalFailureDetail(failure) : hostTexts().portalFailureNoDetail, failure, undefined, "portal");
  }
  private transportIntentHandoffFailed(kind: "create" | "detail"): void {
    this.patch({ guide: true, error: kind === "create" ? hostTexts().createDialogFailed : hostTexts().spaceSettingsFailed, detail: null });
  }
  private transportFail(detail: string | null, stage: ClientFailureStage, cause?: unknown): void {
    this.fail(detail, null, undefined, stage, cause);
  }
  private clearNavigationIntent() {
    this.intent = null; this.createIntent = false; this.detailIntentSpaceId = null;
    if (this.state.navigationIntent || this.state.createHandoff) this.patch({ navigationIntent: null, createHandoff: false });
  }
  protected reportFailure(
    stage: ClientFailureStage,
    detail: string | null,
    failedAt: string,
    portalFailure: PortalFailure | null = null,
    cause?: unknown,
  ) {
    if (!this.guideApi.reportClientFailure) return;
    const boundedDetail = detail ? publicGuideDetail(detail).slice(0, 500) || null : null;
    const report: ClientFailureReport = {
      surface: this.options.surface,
      channel: this.transport.channel,
      stage,
      detail: boundedDetail,
      failedAt,
      portalFailure,
      visibility: {
        state: this.visibilityDocument?.visibilityState === "hidden" ? "hidden" : "visible",
        changedAt: this.visibilityChangedAt,
      },
      ...(this.transport.trail.length > 0 ? { navTrail: this.transport.trail } : {}),
      ...(cause instanceof WorkbenchRemoteError ? {
        ...(cause.endpoint ? { rpcEndpoint: cause.endpoint } : {}),
        rpcFailureKind: cause.failureKind,
        ...(cause.connectionState ? { connectionState: cause.connectionState } : {}),
      } : {}),
    };
    void this.guideApi.reportClientFailure(report).catch(() => undefined);
  }
  protected fail(
    detail: string | null = null,
    portalFailure: PortalFailure | null = null,
    diagnostics?: { cleanupDetail: string | null; instanceRetained: boolean | null },
    stage: ClientFailureStage = "navigation",
    cause?: unknown,
  ) {
    if (this.stopped) return;
    this.transport.outcome("fail", false);
    // Background discovery must not cover the main application. Keep the
    // failure terminal and inspectable; show it immediately only when the user
    // is already using or opening a Spaces surface.
    this.intent = null; this.createIntent = false; this.detailIntentSpaceId = null; this.desiredGuest = 0;
    const guide = this.state.guide || this.state.selected !== "current" || this.state.pending !== null;
    this.launch.settle(cause ?? new Error(detail ?? "Directory observation failed."));
    const failedAt = new Date().toISOString();
    this.patch({ phase: "failed", pending: null, operation: null, inventory: null, selected: "current", guide,
      navigationIntent: null, createHandoff: false, error: hostTexts().serviceUnavailable, detail, failedAt,
      cleanupDetail: diagnostics?.cleanupDetail ?? null, instanceRetained: diagnostics?.instanceRetained ?? null, portalFailure });
    this.reportFailure(stage, detail, failedAt, portalFailure, cause);
    this.stop();
  }
  stop = () => {
    if (this.stopped) return;
    this.stopped = true; this.desiredGuest = 0;
    this.activityPoller?.stop();
    if (this.visibilityDocument && this.visibilityListener && typeof this.visibilityDocument.removeEventListener === "function") {
      this.visibilityDocument.removeEventListener("visibilitychange", this.visibilityListener);
    }
    this.visibilityDocument = undefined; this.visibilityListener = undefined; this.visibilityChangedAt = null;
    this.sequence++; this.launch.stop(); clearTimeout(this.selectionTimer);
    clearTimeout(this.noticeTimer);
    this.transport.dispose();
  };
}
