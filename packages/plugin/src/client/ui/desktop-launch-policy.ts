import { parsePortalSnapshot, type PortalSnapshot } from "../../../../../src/shared/space-host";
import type { ClientFailureStage, DesktopLaunchState, WorkbenchGuideApi } from "../../types";
import { publicGuideDetail } from "../guide-detail";
import { hostTexts } from "./host-texts";
import { hostErrorDetail } from "./host-error-detail";
import type { NativeState } from "./native-controller";

const LAUNCH_POLL_MS = 1500;
const LAUNCH_BUSY = new Set<DesktopLaunchState["phase"]>(["discovering", "preparing", "launching", "starting", "connecting"]);

export type LaunchDiagnostics = { detail: string | null; cleanupDetail: string | null; instanceRetained: boolean | null };

function reasonLines(reasons: string[] | undefined): string | null {
  const lines = (reasons ?? []).map(item => publicGuideDetail(item)).filter(Boolean);
  return lines.length ? lines.join("\n") : null;
}

function bounded(text: string | undefined): string | null {
  if (!text) return null;
  const detail = publicGuideDetail(text);
  return detail || null;
}

export function launchDiagnostics(snapshot: DesktopLaunchState): LaunchDiagnostics {
  const failure = snapshot.failure;
  if (!failure) return { detail: reasonLines(snapshot.reasons), cleanupDetail: null, instanceRetained: null };
  return {
    detail: bounded(failure.primaryReason),
    cleanupDetail: bounded(failure.cleanupReason),
    instanceRetained: failure.instanceRetained === true,
  };
}

/** What the launch policy may observe and change on the host shell core. */
export interface LaunchSink {
  readonly stopped: boolean;
  readonly phase: NativeState["phase"];
  readonly inventory: PortalSnapshot | null;
  /** The document is hidden (the controller's visibilityDocument state). */
  readonly hidden: boolean;
  /** Busy launch phases and "idle": `patch({ phase })`. */
  setPhase(phase: DesktopLaunchState["phase"]): void;
  /** One accepted directory snapshot: `patch({ phase: "ready", inventory: snapshot })`. */
  directory(snapshot: PortalSnapshot): void;
  /** The first directory after a ready launch was accepted: controller runs `consumeIntent()` if `!stopped && phase === "ready"`. */
  ready(): void;
  /** Launch record says stopped: the old `finishStopped(diagnostics)` body. */
  serviceStopped(diagnostics: LaunchDiagnostics): void;
  /** Terminal failure: controller `fail(detail, null, diagnostics, stage, cause)`. */
  fail(detail: string | null, diagnostics: { cleanupDetail: string | null; instanceRetained: boolean | null } | undefined, stage: ClientFailureStage, cause?: unknown): void;
}

export class DesktopLaunchPolicy {
  private directoryController?: AbortController;
  private directoryWatchdog?: ReturnType<typeof setTimeout>;
  private firstDirectory?: Promise<void>;
  private directoryStreamNeeded = false;
  private firstDirectoryResolve?: () => void;
  private firstDirectoryReject?: (error: unknown) => void;
  private launchTimer?: ReturnType<typeof setTimeout>;
  private directoryVersion = 0;
  private launchGeneration = 0;
  private launchSettled = false;
  private launchOperationId: string | null = null;
  private launchEpoch: string | null = null;
  private launchManagerId: string | null = null;
  constructor(
    private guideApi: WorkbenchGuideApi,
    private sink: LaunchSink,
    private options: { readOnly: boolean },
  ) {}
  /** Called by the controller after a successful role check. Contains: the observePresentation check, the readOnly desktopLaunchState branch, beginDesktopLaunch, applyLaunch, and the same catch (stage readOnly ? "reload-surface" : "launch"). */
  async start(): Promise<void> {
    const generation = ++this.launchGeneration;
    try {
      if (!this.guideApi.observePresentation) return this.sink.fail(hostTexts().desktopLaunchUnsupported, undefined, "launch");
      if (this.options.readOnly) {
        if (!this.guideApi.desktopLaunchState) return this.sink.fail(hostTexts().desktopLaunchUnsupported, undefined, "reload-surface");
        const snapshot = await this.guideApi.desktopLaunchState();
        if (this.sink.stopped || generation !== this.launchGeneration) return;
        await this.applyLaunch(snapshot, generation);
        return;
      }
      if (!this.guideApi.beginDesktopLaunch || !this.guideApi.desktopLaunchState) return this.sink.fail(hostTexts().desktopLaunchUnsupported, undefined, "launch");
      const snapshot = await this.guideApi.beginDesktopLaunch();
      if (this.sink.stopped || generation !== this.launchGeneration) return;
      await this.applyLaunch(snapshot, generation);
    } catch (error) {
      if (!this.sink.stopped && generation === this.launchGeneration) this.sink.fail(hostErrorDetail(error), undefined, this.options.readOnly ? "reload-surface" : "launch", error);
    }
  }
  /** Controller visibility listener calls this: hidden → abortDirectoryStream(); visible → if (!sink.stopped && (sink.phase === "ready" || directoryStreamNeeded)) openDirectoryStream(). */
  visibility(hidden: boolean): void {
    if (hidden) this.abortDirectoryStream();
    else if (!this.sink.stopped && (this.sink.phase === "ready" || this.directoryStreamNeeded)) this.openDirectoryStream();
  }
  /** Called from controller.fail(): launchSettled = true; rejectFirstDirectory(error). */
  settle(error: unknown): void {
    this.launchSettled = true;
    this.rejectFirstDirectory(error);
  }
  /** Called from controller.stop(): launchGeneration++; launchSettled = true; rejectFirstDirectory(new Error("Directory observation stopped.")); abortDirectoryStream(); clearTimeout(launchTimer). */
  stop(): void {
    this.launchGeneration++;
    this.launchSettled = true;
    this.rejectFirstDirectory(new Error("Directory observation stopped."));
    this.abortDirectoryStream();
    clearTimeout(this.launchTimer);
  }
  private resolveFirstDirectory(): void {
    const resolve = this.firstDirectoryResolve;
    this.firstDirectoryResolve = undefined;
    this.firstDirectoryReject = undefined;
    resolve?.();
  }

  private rejectFirstDirectory(error: unknown): void {
    const reject = this.firstDirectoryReject;
    this.firstDirectoryResolve = undefined;
    this.firstDirectoryReject = undefined;
    reject?.(error);
  }

  private abortDirectoryStream(): void {
    this.directoryVersion++;
    this.directoryController?.abort();
    this.directoryController = undefined;
    clearTimeout(this.directoryWatchdog);
    this.directoryWatchdog = undefined;
  }

  private openDirectoryStream(): void {
    if (this.sink.stopped || this.sink.phase === "failed" || this.sink.phase === "service-stopped") return;
    if (!this.guideApi.observePresentation) { this.sink.fail(hostTexts().desktopLaunchUnsupported, undefined, "launch"); return; }
    if (this.sink.hidden) return;
    this.abortDirectoryStream();
    const controller = new AbortController();
    this.directoryController = controller;
    const version = this.directoryVersion;
    this.armDirectoryWatchdog(controller);
    void this.consumeDirectoryStream(controller, version);
  }

  private armDirectoryWatchdog(controller: AbortController): void {
    clearTimeout(this.directoryWatchdog);
    this.directoryWatchdog = setTimeout(() => {
      if (this.directoryController === controller && !controller.signal.aborted && !this.sink.stopped) {
        this.sink.fail(hostTexts().directoryStreamStalled, undefined, "directory-stream");
      }
    }, 45_000);
  }

  private async consumeDirectoryStream(controller: AbortController, version: number): Promise<void> {
    try {
      for await (const item of this.guideApi.observePresentation!(controller.signal)) {
        if (this.directoryController !== controller || controller.signal.aborted || this.sink.stopped) return;
        this.armDirectoryWatchdog(controller);
        if (item.type !== "snapshot") continue;
        const snapshot = parsePortalSnapshot(item.snapshot);
        if (!snapshot) throw Error("presentation snapshot rejected");
        if (this.acceptedDirectoryMismatch(snapshot)) {
          const error = Error("presentation snapshot launch identity changed");
          this.sink.fail(hostTexts().launchObservationEnded, undefined, "directory-stream", error);
          return;
        }
        if (this.sink.inventory && snapshot.serviceEpoch !== this.sink.inventory.serviceEpoch) throw Error("presentation snapshot epoch changed");
        if (version === this.directoryVersion) {
          this.sink.directory(snapshot);
          this.directoryStreamNeeded = false;
          this.resolveFirstDirectory();
        }
      }
      if (this.directoryController === controller && !controller.signal.aborted && !this.sink.stopped) {
        const error = Error("The Spaces service state stream ended.");
        this.sink.fail(hostErrorDetail(error), undefined, "directory-stream", error);
      }
    } catch (error) {
      if (this.directoryController !== controller || controller.signal.aborted || this.sink.stopped) return;
      this.sink.fail(hostErrorDetail(error), undefined, "directory-stream", error);
    }
  }

  private async applyLaunch(snapshot: DesktopLaunchState, generation: number) {
    if (this.sink.stopped || generation !== this.launchGeneration) return;
    // A live observer reports the change and stops. A replaced generation never reaches here.
    if (!this.acceptsLaunch(snapshot)) { this.sink.fail(hostTexts().launchObservationEnded, undefined, "launch"); return; }
    const phase = snapshot.phase;
    if (LAUNCH_BUSY.has(phase)) {
      this.sink.setPhase(phase);
      this.scheduleLaunchPoll(generation);
      return;
    }
    this.launchSettled = true;
    clearTimeout(this.launchTimer);
    if (phase === "ready") {
      this.directoryStreamNeeded = true;
      this.firstDirectory = new Promise<void>((resolvePromise, rejectPromise) => {
        this.firstDirectoryResolve = resolvePromise;
        this.firstDirectoryReject = rejectPromise;
      });
      this.openDirectoryStream();
      try { await this.firstDirectory; }
      catch { return; }
      if (this.sink.stopped || generation !== this.launchGeneration || this.sink.phase !== "ready") return;
      this.sink.ready();
      return;
    }
    if (phase === "failed") { this.failLaunch(snapshot); return; }
    if (phase === "stopped") { this.sink.serviceStopped(launchDiagnostics(snapshot)); return; }
    if (phase === "idle") { this.sink.setPhase(phase); return; }
    this.sink.fail(hostTexts().desktopLaunchUnsupported, undefined, "launch");
  }
  private acceptsLaunch(snapshot: DesktopLaunchState): boolean {
    if (snapshot.operationId) {
      if (this.launchOperationId && snapshot.operationId !== this.launchOperationId) return false;
      this.launchOperationId = snapshot.operationId;
    }
    if (snapshot.serviceEpoch) {
      if (this.launchEpoch && snapshot.serviceEpoch !== this.launchEpoch) return false;
      this.launchEpoch = snapshot.serviceEpoch;
    }
    if (snapshot.managerId) {
      if (this.launchManagerId && snapshot.managerId !== this.launchManagerId) return false;
      this.launchManagerId = snapshot.managerId;
    }
    return true;
  }
  /** First and later inventories stay on the launch epoch and manager already accepted. */
  private acceptedDirectoryMismatch(snapshot: PortalSnapshot): boolean {
    return (this.launchEpoch !== null && snapshot.serviceEpoch !== this.launchEpoch) ||
      (this.launchManagerId !== null && snapshot.managerId !== this.launchManagerId);
  }
  private scheduleLaunchPoll(generation: number) {
    clearTimeout(this.launchTimer);
    this.launchTimer = setTimeout(() => { void this.pollLaunch(generation); }, LAUNCH_POLL_MS);
  }
  private async pollLaunch(generation: number) {
    if (this.sink.stopped || this.launchSettled || generation !== this.launchGeneration || !this.guideApi.desktopLaunchState) return;
    try {
      const snapshot = await this.guideApi.desktopLaunchState();
      if (this.sink.stopped || this.launchSettled || generation !== this.launchGeneration) return;
      await this.applyLaunch(snapshot, generation);
    } catch (error) {
      if (!this.sink.stopped && !this.launchSettled && generation === this.launchGeneration) this.sink.fail(hostErrorDetail(error), undefined, "launch-poll", error);
    }
  }
  private failLaunch(snapshot: DesktopLaunchState) {
    const diagnostics = launchDiagnostics(snapshot);
    this.sink.fail(diagnostics.detail, diagnostics, "launch");
  }
}
