import { lstatSync } from "../../../shared/node/filesystem";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProfileStatus } from "../../../shared/types";
import type {
  WorkbenchJob,
  WorkbenchMutationContext,
  WorkbenchPlan,
  WorkbenchPlanRequest,
} from "../../../shared/workbench";
import { pinDetailFor } from "../products/plugin-exact-source";
import { parsePluginSource } from "../../../shared/plugin-source";
import type { HomeOperationLock } from "../home/home-operation-lock";
import type { SpaceMessageRouter } from "../message-bus/router";
import type { ProfileRegistry } from "../profile/profile-registry";
import { WORKBENCH_CONTROL_DIR_NAME, WORKBENCH_JOBS_DIR_NAME, type WorkbenchJobContext, type WorkbenchJobStore } from "../maintenance/workbench-jobs";
import { WorkbenchPublicError } from "./errors";
import type { SupervisorInstanceRecords } from "./instance-records";
import type { SupervisorLifecycle } from "./lifecycle";
import type { SpaceRunRegistry } from "./space-runs";
import type { StoredPlan, WorkbenchMaintenance, WorkbenchSupervisorOptions } from "./types";
import type { DiagnosticLogger } from "../diagnostics/rotating-log";
import {
  assertModelSyncLiveCapable,
  assertModelSyncPreview,
  describeModelSync,
  type ModelSyncSummary,
  type PreparedMainModelSync,
} from "../llm/main-model-sync";

const PLAN_TTL_MS = 5 * 60_000;

export interface SupervisorPlansHost {
  diagnosticLog: DiagnosticLogger;
  whileIdle?<T>(spaceId: string, action: () => Promise<T>): Promise<T>;
  home: string;
  lifecycle: SupervisorLifecycle;
  runs: SpaceRunRegistry;
  instances: () => SupervisorInstanceRecords;
  lock: HomeOperationLock;
  registry: ProfileRegistry;
  now: () => Date;
  messageBus: SpaceMessageRouter;
  options: WorkbenchSupervisorOptions;
  jobs: () => WorkbenchJobStore | undefined;
  maintenance: () => WorkbenchMaintenance | null;
  closeHttp: () => Promise<void>;
  dropWritable: () => void;
  requireSpace: (spaceId: string) => string;
  requireManaged: (spaceId: string) => string;
  protectSpecial: (id: string, options: { allowManager: boolean }) => void;
  statusOf: (id: string) => ProfileStatus;
  ownedSpaceIds: () => string[];
  stopOwned: (spaceId: string) => Promise<void>;
  stopOwnedAll: () => Promise<{ terminated: string[] }>;
  captureCleanStop: () => string[];
  writeCleanStop: (reason: "service-shutdown", runningSpaceIds: string[]) => void;
  startSpace: (spaceId: string, ctx: WorkbenchJobContext) => Promise<WorkbenchJob["result"]>;
  /** Verified main profile of this epoch; throws when the main space is not connected. */
  mainProfile: () => string;
  /** Read the main space afresh; its snapshot stays in Supervisor memory. */
  prepareModelSync: (spaceId: string) => Promise<PreparedMainModelSync>;
  /** Read-only live settings/ledger preflight, shared by preview and execution. */
  modelLivePreview?: (prepared: PreparedMainModelSync, spaceId: string) => Promise<ModelSyncSummary>;
  /** Write through the running child, or undefined when no live surface exists. */
  modelLive?: (
    prepared: PreparedMainModelSync,
    spaceId: string,
    ctx: WorkbenchJobContext,
    expected: ModelSyncSummary | undefined,
  ) => Promise<WorkbenchJob["result"]>;
  /**
   * Run one `plugin.live.*` request through the child's own pluginManager
   * inside the current serialized job; absent when the child remote
   * surface cannot be composed (the op fails closed).
   */
  pluginLive?: (
    request: Extract<WorkbenchPlanRequest, { kind: 'plugin.live.install' | 'plugin.live.update' | 'plugin.live.entry' | 'plugin.live.remove' }>,
    ctx: WorkbenchJobContext,
  ) => Promise<WorkbenchJob["result"] | void>;
  currentServiceEpoch: () => string;
  stateRevision: () => string;
  productObservation: () => { serviceEpoch: string; expectedRevision: string };
  assertLiveContext: (context: WorkbenchMutationContext) => void;
}

export class SupervisorPlans {
  readonly plans = new Map<string, StoredPlan>();
  private stoppedShutdownJobId: string | null = null;
  private pendingCleanStopIds: string[] | null = null;
  private pendingCleanStopTerminated: string[] | null = null;
  private shutdownStopFailure: unknown;

  constructor(private readonly host: SupervisorPlansHost) {}

  async previewLocal(request: WorkbenchPlanRequest, observedActivity?: "idle" | "busy" | "unknown"): Promise<WorkbenchPlan> {
    this.host.diagnosticLog.debug("plan.preview", "Plan preview requested.", { kind: request.kind, space: "spaceId" in request ? request.spaceId : null });
    const id = "spaceId" in request ? this.host.requireSpace(request.spaceId) : "";
    if (request.kind === "space.stop" || request.kind === "space.restart" || request.kind === "space.delete") {
      this.host.requireManaged(id);
      this.host.protectSpecial(id, { allowManager: request.kind !== "space.delete" });
      if (request.kind === "space.delete") this.host.protectSpecial(id, { allowManager: false });
    }
    let policyChanges: string[] | undefined;
    let modelsSync: ModelSyncSummary | undefined;
    if (request.kind === "space.models.sync") {
      this.host.requireManaged(id);
      this.host.protectSpecial(id, { allowManager: false });
      const status = this.host.statusOf(id);
      if (status !== "running" && status !== "stopped" && status !== "crashed") {
        throw new WorkbenchPublicError("workbench/conflict", `The space ${id} is ${status}; model sync accepts running, stopped, or crashed spaces. Wait for the current transition to finish and preview again.`);
      }
      // Main-space reads and their failures happen before any write.
      const prepared = await this.host.prepareModelSync(id);
      modelsSync = status === "running"
        ? await this.prepareLivePreview(prepared, id)
        : prepared.summary;
      policyChanges = [
        `Copy the model settings of the main space (${modelsSync.mainProfile}) into ${id}: model routes, DeepSeek settings, the default model and the credentials they use.`,
        modelsSync.cleanup?.removedRoutes.length || modelsSync.cleanup?.removedCredentials.length || modelsSync.cleanup?.removedDefaults.length
          ? `Only unchanged items from the previous sync ledger that disappeared from the main space are removed: ${modelsSync.cleanup.removedRoutes.length} routes, ${modelsSync.cleanup.removedCredentials.length} credentials, ${modelsSync.cleanup.removedDefaults.length} defaults/DeepSeek fields.`
          : modelsSync.cleanup ? "No ledger-proven old sync items will be removed. First syncs never delete by name." : "No prior cleanup record is available; no old items are treated as removed.",
        "Routes and keys added or changed by this space stay. Referenced keys and settings without an official running deletion surface are retained and reported.",
        "Sign-in based routes (OAuth) are not copied. This copies once; later main-space changes require another explicit sync.",
      ];
    }
    if (request.kind === "plugin.live.install" || request.kind === "plugin.live.update" ||
        request.kind === "plugin.live.entry" || request.kind === "plugin.live.remove") {
      this.host.requireManaged(id);
      this.host.protectSpecial(id, { allowManager: false });
      const status = this.host.statusOf(id);
      if (status !== "running") {
        throw new WorkbenchPublicError(
          "workbench/conflict",
          `The space ${id} is ${status}; ${request.kind} requires a running space. ` +
          `Use the stopped-space plugin ops (plugin.install, plugin.remove, plugin.toggle) instead.`,
        );
      }
      policyChanges = livePlanChanges(request);
    }
    const running = id && this.host.statusOf(id) === "running" ? [id] : [];
    const taskActivity = request.kind === "space.stop" || request.kind === "space.restart"
      ? observedActivity ?? "unknown" : undefined;
    const observed = this.host.productObservation();
    const plan: WorkbenchPlan = {
      id: randomUUID(),
      kind: request.kind,
      ...(taskActivity ? { taskActivity } : {}),
      title: request.kind,
      scope: request.kind === "service.shutdown" ? "controller" : "space",
      affectedSpaceIds: id ? [id] : this.host.ownedSpaceIds(),
      runningSpaceIds: request.kind === "service.shutdown"
        ? this.host.ownedSpaceIds().filter((name) => this.host.statusOf(name) === "running")
        : running,
      ...(modelsSync ? { modelsSync } : {}),
      changes: policyChanges ?? (request.kind === "space.delete" ? [
        "Remove this space's profile and installed plugins.",
        request.removeData ? "Delete this space's isolated sessions and storage." : "Keep this space's isolated sessions and storage on disk.",
      ] : [request.kind]),
      destructive: request.kind === "space.delete" || request.kind === "service.shutdown",
      expiresAt: new Date(this.host.now().getTime() + PLAN_TTL_MS).toISOString(),
      serviceEpoch: observed.serviceEpoch,
      stateRevision: observed.expectedRevision,
    };
    const stored: StoredPlan = { plan, request, fingerprint: this.fingerprint(request) };
    this.plans.set(plan.id, stored);
    this.host.instances().writeLifecyclePlan(stored);
    return plan;
  }

  async executePlan(planId: string, ctx: WorkbenchJobContext): Promise<WorkbenchJob["result"] | void> {
    this.host.diagnosticLog.info("plan.execute", "Plan execution requested.", { plan: planId });
    const stored = this.plans.get(planId) ?? this.host.instances().readLifecyclePlan(planId);
    if (stored) {
      if (stored.consumed) throw new WorkbenchPublicError("workbench/not-found");
      if (!stored.admitted && Date.parse(stored.plan.expiresAt) <= this.host.now().getTime()) {
        this.host.instances().consumeLifecyclePlan(planId);
        throw new WorkbenchPublicError("workbench/invalid-input", "The preview expired. Request a new preview.");
      }
      if (!stored.plan.serviceEpoch || stored.plan.serviceEpoch !== this.host.currentServiceEpoch()) {
        throw new WorkbenchPublicError("workbench/conflict", "The preview belongs to another service epoch.");
      }
      if (stored.plan.scope !== "space" && (!stored.plan.stateRevision || stored.plan.stateRevision !== this.host.stateRevision())) {
        throw new WorkbenchPublicError("workbench/conflict", "The target changed. Request a new preview.");
      }
      const fingerprint = this.fingerprint(stored.request);
      if (fingerprint !== stored.fingerprint) {
        throw new WorkbenchPublicError("workbench/conflict", "The target changed. Request a new preview.");
      }
      this.host.instances().consumeLifecyclePlan(planId);
      if (stored.request.kind === "service.shutdown") {
        if (!this.host.lifecycle.activeJobId) throw new WorkbenchPublicError("workbench/invalid-input", "Shutdown requires an active job.");
        this.host.lifecycle.relinquishKind = stored.request.kind;
        this.host.lifecycle.relinquishJobId = this.host.lifecycle.activeJobId;
        this.stoppedShutdownJobId = null;
        this.pendingCleanStopIds = null;
        this.pendingCleanStopTerminated = null;
        this.shutdownStopFailure = undefined;
      }
      return this.executeLocal(stored, ctx);
    }
    const maintenance = this.host.maintenance();
    if (!maintenance) throw new WorkbenchPublicError("workbench/maintenance");
    return maintenance.execute(planId, ctx);
  }

  admitPlan(planId: string): { scope: WorkbenchPlan["scope"]; affectedSpaceIds: string[] } {
    const stored = this.plans.get(planId) ?? this.host.instances().readLifecyclePlan(planId);
    if (stored) {
      if (stored.consumed) throw new WorkbenchPublicError("workbench/not-found");
      if (Date.parse(stored.plan.expiresAt) <= this.host.now().getTime()) {
        this.host.instances().consumeLifecyclePlan(planId);
        throw new WorkbenchPublicError("workbench/invalid-input", "The preview expired. Request a new preview.");
      }
      if (!stored.plan.serviceEpoch || stored.plan.serviceEpoch !== this.host.currentServiceEpoch()) {
        throw new WorkbenchPublicError("workbench/conflict", "The preview belongs to another service epoch.");
      }
      if (stored.plan.scope !== "space" && (!stored.plan.stateRevision || stored.plan.stateRevision !== this.host.stateRevision())) {
        throw new WorkbenchPublicError("workbench/conflict", "The target changed. Request a new preview.");
      }
      if (this.fingerprint(stored.request) !== stored.fingerprint) {
        throw new WorkbenchPublicError("workbench/conflict", "The target changed. Request a new preview.");
      }
      stored.admitted = true;
      this.host.instances().writeLifecyclePlan(stored);
      return {
        scope: stored.plan.scope,
        affectedSpaceIds: stored.plan.scope === "space" ? [...stored.plan.affectedSpaceIds] : [],
      };
    }
    const maintenance = this.host.maintenance();
    if (!maintenance) throw new WorkbenchPublicError("workbench/maintenance");
    if (!maintenance.admitPlan) return { scope: "home", affectedSpaceIds: [] };
    return maintenance.admitPlan(planId);
  }

  private async executeLocal(stored: StoredPlan, ctx: WorkbenchJobContext): Promise<WorkbenchJob["result"] | void> {
    const request = stored.request;
    switch (request.kind) {
      case "space.stop": {
        ctx.phase("stop");
        const id = this.host.requireManaged(request.spaceId);
        if (stored.plan.taskActivity === "idle" && this.host.whileIdle) await this.host.whileIdle(id, () => this.host.stopOwned(id));
        else await this.host.stopOwned(id);
        return;
      }
      case "space.restart": {
        ctx.phase("restart");
        const id = this.host.requireManaged(request.spaceId);
        if (stored.plan.taskActivity === "idle" && this.host.whileIdle) await this.host.whileIdle(id, () => this.host.stopOwned(id));
        else await this.host.stopOwned(id);
        await this.host.startSpace(id, ctx);
        return;
      }
      case "space.delete": {
        ctx.phase("delete");
        const id = this.host.requireManaged(request.spaceId);
        this.host.protectSpecial(id, { allowManager: false });
        await this.host.lock.run("space.delete", async () => {
          await this.host.stopOwned(id);
          const profileDir = join(this.host.home, "profiles", id);
          const profileStat = lstatSync(profileDir);
          if (!profileStat.isDirectory() || profileStat.isSymbolicLink()) {
            throw new WorkbenchPublicError("workbench/protected");
          }
          if (request.removeData && existsSync(this.host.registry.hubDataDir(id))) {
            const dataStat = lstatSync(this.host.registry.hubDataDir(id));
            if (!dataStat.isDirectory() || dataStat.isSymbolicLink()) {
              throw new WorkbenchPublicError("workbench/protected");
            }
          }
          this.host.registry.removeOfficialProfile(id);
          if (request.removeData) this.host.registry.removeHubData(id);
          this.host.registry.removeMeta(id);
        });
        return;
      }
      case "space.models.sync": {
        const id = this.host.requireManaged(request.spaceId);
        this.host.protectSpecial(id, { allowManager: false });
        ctx.phase("prepare");
        ctx.message("Reading the main space model settings before writing.");
        const prepared = await this.host.prepareModelSync(id);
        const status = this.host.statusOf(id);
        if (status !== "running" && status !== "stopped" && status !== "crashed") {
          throw new WorkbenchPublicError("workbench/conflict", `The space ${id} is ${status}; model sync was not written. Wait for the current transition to finish and preview again.`);
        }
        ctx.cancellable(false);
        ctx.phase("models-sync");
        if (status === "running") {
          if (!this.host.modelLive) throw new WorkbenchPublicError("workbench/unavailable", "The running space settings surface is unavailable; no model settings were written.");
          // The child applies volatile settings itself; its process stays running.
          this.host.diagnosticLog.info("models.live.started", "Live model sync started.", { space: id, routes: prepared.summary.routes.length, credentials: prepared.summary.credentials.length });
          const result = await this.host.modelLive(prepared, id, ctx, stored.plan.modelsSync);
          this.host.diagnosticLog.info("models.live.completed", "Live model sync completed.", { space: id });
          return result;
        }
        // Stopped/crashed is the only supervisor-side file-write path.
        assertModelSyncPreview(prepared, stored.plan.modelsSync);
        const summary = await this.host.lock.run("space.models.sync", () => prepared.apply(id));
        this.host.diagnosticLog.info("models.files.completed", "Stopped-space model files were written and verified.", { space: id });
        ctx.message(describeModelSync(summary));
        return { spaceId: id, modelsSync: summary, steps: [{ step: "models-sync", status: "done", detail: describeModelSync(summary) }] };
      }
      case "plugin.live.install":
      case "plugin.live.update":
      case "plugin.live.entry":
      case "plugin.live.remove": {
        ctx.phase("live-plugin");
        const id = this.host.requireManaged(request.spaceId);
        this.host.protectSpecial(id, { allowManager: false });
        // The execute-time fingerprint already binds status + generation;
        // the runner re-checks the same identity before every child call.
        if (this.host.statusOf(id) !== "running") {
          throw new WorkbenchPublicError(
            "workbench/conflict",
            `The space ${id} stopped since the plan was frozen; the live operation was not submitted.`,
          );
        }
        if (!this.host.pluginLive) {
          throw new WorkbenchPublicError("workbench/unavailable", "The child remote surface is unavailable.");
        }
        // Same job lane as every other profile writer: no supervisor-side
        // write can overlap the child's own pluginManager application.
        return await this.host.pluginLive(request, ctx);
      }
      case "service.shutdown": {
        ctx.phase("stopping-children");
        this.host.lifecycle.sealing = true;
        let cleanStopIds: string[] = [];
        try {
          cleanStopIds = this.host.captureCleanStop();
          this.pendingCleanStopTerminated = (await this.host.stopOwnedAll()).terminated;
        } catch (error) {
          this.shutdownStopFailure = error;
          this.host.lifecycle.maintenanceBlocked = true;
          throw error;
        }
        this.pendingCleanStopIds = cleanStopIds;
        this.stoppedShutdownJobId = this.host.lifecycle.relinquishJobId;
        ctx.phase("finalizing");
        return;
      }
      default:
        throw new WorkbenchPublicError("workbench/invalid-input");
    }
  }

  private async prepareLivePreview(prepared: PreparedMainModelSync, spaceId: string): Promise<ModelSyncSummary> {
    // Known snapshot limits refuse before even a Remote read. Any required
    // cleanup namespaces are checked by the shared read-only preview below.
    assertModelSyncLiveCapable(prepared.snapshot);
    if (!this.host.modelLivePreview) {
      throw new WorkbenchPublicError("workbench/unavailable", "The running space model settings preview is unavailable; no model settings were written.");
    }
    return this.host.modelLivePreview(prepared, spaceId);
  }

  private fingerprint(request: WorkbenchPlanRequest): string {
    const scanned = "spaceId" in request && typeof this.host.registry.scan === "function"
      ? this.host.registry.scan().find((item) => item.name === request.spaceId)
      : undefined;
    const spaces =
      "spaceId" in request
        ? [{
            id: request.spaceId,
            exists: Boolean(scanned),
            status: this.host.statusOf(request.spaceId),
            generation: this.host.runs.generation(request.spaceId),
            dshVersion: scanned?.meta?.dshVersion ?? null,
            displayName: scanned?.meta?.displayName ?? null,
            icon: scanned?.meta?.icon ?? null,
          }]
        : this.host.ownedSpaceIds().map((id) => ({ id, status: this.host.statusOf(id) }));
    return JSON.stringify({ request, spaces, owner: Boolean(this.host.lifecycle.handle) });
  }

  private async finishRelinquish(): Promise<void> {
    const kind = this.host.lifecycle.relinquishKind;
    if (!kind) return;
    this.host.lifecycle.endRelinquish();
    this.host.messageBus.close();
    if (kind === "service.shutdown") {
      const terminated = this.pendingCleanStopTerminated ?? [];
      if (terminated.length) {
        this.host.diagnosticLog.info("clean-stop.skipped", "The clean-stop ledger was not written because an owned process tree was terminated.", { spaces: terminated.join(",") });
      } else {
        this.host.writeCleanStop("service-shutdown", this.pendingCleanStopIds ?? []);
      }
      this.pendingCleanStopIds = null;
      this.pendingCleanStopTerminated = null;
    }
    this.host.dropWritable();
    if (kind === "service.shutdown") {
      this.host.lifecycle.sealing = true;
      this.host.lifecycle.closed = true;
      await this.host.closeHttp();
      await this.host.options.onNormalExit?.();
    }
  }

  async afterPlanJobSettled(jobId: string): Promise<void> {
    if (this.host.lifecycle.relinquishKind && this.host.lifecycle.relinquishJobId === jobId) {
      if (!this.jobPersistedSuccess(jobId)) {
        this.host.lifecycle.endRelinquish();
        this.host.lifecycle.maintenanceBlocked = true;
        this.host.lifecycle.blocked = true;
        const stopped = this.stoppedShutdownJobId === jobId;
        const stopFailed = this.shutdownStopFailure !== undefined;
        const stage = stopFailed ? "stop" : stopped ? "final-save" : "before-stop";
        this.host.lifecycle.shutdownFailure = stage;
        const reason = stopFailed
          ? "Owned processes could not be stopped. Shutdown failed; the supervisor exits."
          : stopped
            ? "Shutdown completion could not be saved. Owned processes stopped; the supervisor exits."
            : "Shutdown failed before owned-process stopping began; the supervisor exits.";
        this.host.lifecycle.reasons.push(reason);
        const error = stopFailed ? this.shutdownStopFailure : this.jobError(jobId) ?? new Error(reason);
        this.host.diagnosticLog.fault(
          "supervisor.shutdown-failed",
          "Supervisor shutdown failed; the process exits non-zero without releasing run rights.",
          error,
          { stage },
        );
        this.invokeFatalExit(error);
        return;
      }
      await this.finishRelinquish();
    }
  }

  private invokeFatalExit(error: unknown): void {
    try {
      const result = this.host.options.onFatalExit?.(error);
      if (result) {
        Promise.resolve(result).catch((cause: unknown) => {
          this.host.diagnosticLog.error("supervisor.fatal-exit-failed", "The fatal-exit hook itself failed.", cause);
        });
      }
    } catch (cause) {
      this.host.diagnosticLog.error("supervisor.fatal-exit-failed", "The fatal-exit hook itself failed.", cause);
    }
  }

  private jobError(jobId: string): Error | undefined {
    try {
      const error = this.host.jobs()?.job(jobId).error;
      return error ? new Error(error.message) : undefined;
    } catch {
      return undefined;
    }
  }

  private jobPersistedSuccess(jobId: string): boolean {
    const jobs = this.host.jobs();
    if (!jobs) return false;
    try {
      if (jobs.job(jobId).status !== "succeeded") return false;
    } catch {
      return false;
    }
    try {
      const raw = readFileSync(join(this.host.home, WORKBENCH_CONTROL_DIR_NAME, WORKBENCH_JOBS_DIR_NAME, `${jobId}.json`), "utf8");
      const parsed = JSON.parse(raw) as { status?: string };
      return parsed.status === "succeeded";
    } catch {
      return false;
    }
  }
}

/** Approval-time change text for the running-space ops (path B). */
function livePlanChanges(request: WorkbenchPlanRequest): string[] {
  const appliedBy = "The change is applied inside the running space by the child's own plugin manager; no supervisor-side profile write happens.";
  switch (request.kind) {
    case "plugin.live.install": {
      let detail = "an exact source";
      try {
        detail = pinDetailFor(parsePluginSource(request.source));
      } catch {
        // The shared parser already validated this; the plan text keeps the
        // frozen request rather than reformatting it.
      }
      return [
        `Install plugin ${detail} into the running space ${request.spaceId} through its own plugin manager (installBundle).`,
        appliedBy,
      ];
    }
    case "plugin.live.update":
      return [
        `Update plugin ${request.packageName} to ${request.version} inside the running space ${request.spaceId} through its own plugin manager (updateBundle).`,
        appliedBy,
      ];
    case "plugin.live.entry":
      return [
        `${request.enabled ? "Enable" : "Disable"} loader entry ${request.entryId} inside the running space ${request.spaceId} through its own plugin manager (setPluginEnabled).`,
        appliedBy,
      ];
    case "plugin.live.remove":
      return [
        `Remove plugin ${request.packageName} from the running space ${request.spaceId} through its own plugin manager (removeBundle).`,
        appliedBy,
      ];
    default:
      return [request.kind];
  }
}
