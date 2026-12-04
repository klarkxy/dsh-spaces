/**
 * The API calls of the workbench client.
 *
 * This part owns the request side: the preview of a plan, the submit of a
 * command, the state stream and the busy accounting around them.
 */

import type { WorkbenchCommand, WorkbenchJob, WorkbenchPlanRequest } from "../../../../../../src/shared/workbench";
import type { WorkbenchMutationContext } from "../../../../../../src/shared/workbench";
import { localizeError, t } from "../../i18n";
import { ACTIVE_JOB, AUTO_CONFIRM_KINDS } from "../constants";
import { errorCode, intentKey } from "../errors";
import { workbenchRequestOrigin } from "../origin";
import { WorkbenchRemoteError } from "../../http-api";
import { pollDelayMs } from "../polling";
import type { SubmitOptions } from "../types";
import type { WorkbenchContext, WorkbenchParts } from "../context";

export class Requests {
  private readonly intentInflight = new Set<string>();
  private stateEventsController: AbortController | null = null;
  private stateEventsWatchdog: unknown = null;
  /** True after a snapshot exists and observation closed because the page is hidden. */
  private observationPausedForHidden = false;

  constructor(private readonly ctx: WorkbenchContext, private readonly parts: WorkbenchParts) {}

  preview = (request: WorkbenchPlanRequest): void => {
    if (!this.parts.state.canMutate()) {
      this.ctx.rejectReadonly();
      return;
    }
    if (request.kind === "space.delete" && this.parts.navigation.isManagerId(request.spaceId)) {
      this.ctx.patch({ planError: this.ctx.msg("app.managerProtected"), pendingPlan: null });
      return;
    }
    if (
      (request.kind === "plugin.install" || request.kind === "plugin.toggle") &&
      this.touchesManagerPlugins(request)
    ) {
      this.ctx.patch({ planError: this.ctx.msg("app.managerProtected"), pendingPlan: null });
      return;
    }
    void this.runPreview(request);
  };

  confirmPlan = (): void => {
    const pending = this.ctx.ui.pendingPlan;
    if (!pending) {
      this.ctx.patch({ planError: this.ctx.msg("app.noPlan"), requestOrigin: null });
      return;
    }
    // The plan takes the stage, so the failure of its execution is global.
    this.ctx.patch({ pendingPlan: null, overlay: null, requestOrigin: null });
    if (pending.request.kind === "service.shutdown") {
      void this.submitShutdown(pending.plan.id);
      return;
    }
    void this.submit({ kind: "plan.execute", planId: pending.plan.id }, { origin: null });
  };

  cancelJob = (id: string): void => {
    const job = this.ctx.ui.state?.jobs.find((item) => item.id === id);
    if (!job?.canCancel) return;
    const cycle = this.ctx.cycle;
    void this.ctx.wrap(async () => {
      const next = await this.ctx.api.cancel(id);
      if (!this.ctx.stillOpen(cycle)) return;
      this.parts.jobs.mergeJob(next);
    });
  };

  poll = async (): Promise<void> => {
    if (this.ctx.shutdownRequested || this.ctx.stateReadFailed) return;
    const cycle = this.ctx.cycle;
    const generation = ++this.ctx.stateGeneration;
    try {
      const state = await this.ctx.api.state();
      if (this.ctx.stateReadFailed || this.ctx.shutdownRequested || !this.ctx.stillOpen(cycle) || generation !== this.ctx.stateGeneration) return;
      this.parts.state.applyState(state);
    } catch (error) {
      if (!this.ctx.stillOpen(cycle) || generation !== this.ctx.stateGeneration) return;
      this.ctx.failStateRead(error);
    }
  };

  private async runPreview(request: WorkbenchPlanRequest): Promise<void> {
    const context = this.mutationContext();
    const origin = workbenchRequestOrigin(this.ctx.ui, request);
    if (!context) {
      this.ctx.patch({
        pendingPlan: null,
        planError: localizeError(this.ctx.ui.locale, "workbench/unsupported"),
        commandPending: this.ctx.wrapDepth > 0,
        requestOrigin: origin,
      });
      return;
    }
    const cycle = this.ctx.cycle;
    // A preview holds a busy slot in the same accounting as wrap(): a read
    // that finishes while the preview is still in flight must not clear it.
    this.ctx.wrapDepth += 1;
    this.ctx.patch({ planError: null, pendingPlan: null, commandPending: true, requestOrigin: origin });
    try {
      const plan = await this.ctx.api.preview(request, context);
      if (!this.ctx.stillOpen(cycle)) return;
      // D1: a non-destructive stop or restart runs from its preview. Every
      // other kind, and every destructive plan, still asks for a confirmation.
      if (AUTO_CONFIRM_KINDS.has(request.kind) && !plan.destructive && plan.taskActivity === "idle") {
        // The plan takes the stage, so the failure of its execution is global.
        this.ctx.patch({ pendingPlan: null, planError: null, commandPending: this.ctx.wrapDepth - 1 > 0, overlay: null, requestOrigin: null });
        void this.submit({ kind: "plan.execute", planId: plan.id }, { origin: null });
        return;
      }
      this.ctx.patch({ pendingPlan: { request, plan }, planError: null, commandPending: this.ctx.wrapDepth - 1 > 0, overlay: null, requestOrigin: null });
    } catch (error) {
      if (!this.ctx.stillOpen(cycle)) return;
      // The surface that started the preview stays open, so the reason of the
      // failed preview stays next to the control that caused it.
      this.ctx.patch({
        pendingPlan: null,
        planError: localizeError(this.ctx.ui.locale, errorCode(error)),
        commandPending: this.ctx.wrapDepth - 1 > 0,
      });
    } finally {
      this.ctx.wrapDepth = Math.max(0, this.ctx.wrapDepth - 1);
    }
  }

  /** The surface that owns the failure of a rename or an icon change. */
  updateOrigin(spaceId: string): string | null {
    if (this.ctx.ui.overlay?.type === "rename") return "rename";
    if (this.ctx.ui.overlay?.type === "icon") return "icon";
    return workbenchRequestOrigin(this.ctx.ui, { kind: "space.update", spaceId });
  }

  async submit(command: WorkbenchCommand, options: SubmitOptions = {}): Promise<void> {
    if (!this.parts.state.canMutate()) {
      this.ctx.rejectReadonly();
      return;
    }
    const context = options.context ?? this.mutationContext();
    const origin = options.origin === undefined ? workbenchRequestOrigin(this.ctx.ui, command) : options.origin;
    if (!context) {
      this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, "workbench/unsupported"), requestOrigin: origin });
      return;
    }
    const key = intentKey(command);
    if (this.intentInflight.has(key)) return;
    const requestId = this.ctx.intentRequestIds.get(key) ?? this.ctx.env.uuid();
    this.ctx.intentRequestIds.set(key, requestId);
    this.intentInflight.add(key);
    if (command.kind === "space.create") {
      this.ctx.submittedCreates.set(requestId, {
        spaceId: command.input.name,
        intent: this.ctx.navigationIntent,
        autoEnter: options.autoEnter !== false,
      });
    }
    const cycle = this.ctx.cycle;
    this.ctx.patch({ requestOrigin: origin });
    try {
      await this.ctx.wrap(async () => {
        const job = await this.ctx.api.submit(command, requestId, context);
        if (!this.ctx.stillOpen(cycle)) return;
        this.parts.jobs.mergeJob(job);
        this.parts.jobs.noteCreated(job);
        this.parts.jobs.onProductJob(job);
        if (!ACTIVE_JOB.has(job.status)) this.ctx.intentRequestIds.delete(key);
        options.onJob?.(job);
        await this.poll();
      });
    } finally {
      this.intentInflight.delete(key);
    }
  }

  private async submitShutdown(planId: string): Promise<void> {
    const context = this.mutationContext();
    if (!context || !this.parts.state.canMutate()) { this.ctx.rejectReadonly(); return; }
    const requestId = this.ctx.env.uuid(), cycle = this.ctx.cycle;
    this.ctx.shutdownRequested = true;
    this.ctx.stateGeneration++;
    this.abortStateObservation();
    const unconfirmed = t(this.ctx.ui.locale, "app.shutdownUnconfirmed");
    this.ctx.patch({ commandPending: true, commandError: unconfirmed, error: null, requestOrigin: null });
    try {
      const job = await this.ctx.api.submit({ kind: "plan.execute", planId }, requestId, context);
      if (!this.ctx.stillOpen(cycle)) return;
      this.parts.jobs.mergeJob(job);
      if (job.status === "failed" || job.status === "cancelled") {
        this.ctx.shutdownRequested = false;
        this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, job.error ?? { code: "workbench/failed" }) });
        this.observeState();
      } else if (job.status === "succeeded") {
        this.ctx.patch({ commandError: null });
      } else {
        await this.watchShutdownJob(job.id, cycle);
      }
    } catch (error) {
      if (!this.ctx.stillOpen(cycle)) return;
      if (errorCode(error).code) {
        this.ctx.shutdownRequested = false;
        this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, errorCode(error)) });
        this.observeState();
      }
    } finally {
      if (this.ctx.stillOpen(cycle)) this.ctx.patch({ commandPending: false });
    }
  }

  /**
   * A queued or running shutdown job keeps its unconfirmed notice while the
   * job is read — never resubmitted — until it settles. A read failure keeps
   * the notice too: the service may already be gone, so the generic
   * state-read error page would misreport the outcome.
   */
  private async watchShutdownJob(jobId: string, cycle: number): Promise<void> {
    while (this.ctx.stillOpen(cycle) && this.ctx.shutdownRequested) {
      await new Promise<void>((resolve) => {
        this.ctx.env.setTimeout(resolve, pollDelayMs(true, this.ctx.env.hidden()));
      });
      if (!this.ctx.stillOpen(cycle) || !this.ctx.shutdownRequested) return;
      let job: WorkbenchJob;
      try {
        job = await this.ctx.api.job(jobId);
      } catch {
        return;
      }
      if (!this.ctx.stillOpen(cycle)) return;
      this.parts.jobs.mergeJob(job);
      if (!ACTIVE_JOB.has(job.status)) {
        if (job.status === "succeeded") {
          this.ctx.patch({ commandError: null });
        } else {
          this.ctx.shutdownRequested = false;
          this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, job.error ?? { code: "workbench/failed" }) });
          this.observeState();
        }
        return;
      }
    }
  }

  private mutationContext(): WorkbenchMutationContext | null {
    const state = this.ctx.ui.state;
    if (!state || state.protocolVersion !== 2) return null;
    if (!state.serviceEpoch || !state.revision) return null;
    return { serviceEpoch: state.serviceEpoch, expectedRevision: state.revision };
  }

  private touchesManagerPlugins(request: WorkbenchPlanRequest): boolean {
    if (request.kind === "plugin.install") {
      return request.spaceIds.some((id) => this.parts.navigation.isManagerId(id));
    }
    if (request.kind === "plugin.toggle") return this.parts.navigation.isManagerId(request.spaceId);
    return false;
  }

  /** Open the single state stream whenever this client is allowed to observe. */
  observeState(): void {
    if (
      !this.ctx.running ||
      this.ctx.shutdownRequested ||
      this.ctx.stateReadFailed ||
      (this.ctx.ui.state !== null && this.ctx.env.hidden()) ||
      this.stateEventsController
    ) {
      return;
    }
    this.observationPausedForHidden = false;
    const controller = new AbortController();
    this.stateEventsController = controller;
    this.armStateEventsWatchdog(controller);
    void this.consumeStateEvents(controller);
  }

  abortStateObservation(): void {
    this.observationPausedForHidden = false;
    const controller = this.stateEventsController;
    this.stateEventsController = null;
    this.clearStateEventsWatchdog();
    controller?.abort();
  }

  /** Close the stream after a snapshot because the page is hidden, and remember that pause. */
  pauseStateObservationForHidden(): void {
    if (this.ctx.ui.state === null) return;
    this.abortStateObservation();
    this.observationPausedForHidden = true;
  }

  /**
   * Recheck a hidden pause after visibility restores, a user action, or a host
   * signal that the surface is displayed. Visible pages reopen the stream. A
   * displayed surface that still reports hidden is a terminal read failure.
   */
  recheckHiddenObservation(displayed: boolean): void {
    if (
      !this.observationPausedForHidden ||
      !this.ctx.running ||
      this.ctx.shutdownRequested ||
      this.ctx.stateReadFailed
    ) {
      return;
    }
    if (!this.ctx.env.hidden()) {
      this.observeState();
      return;
    }
    if (!displayed) return;
    this.ctx.failStateRead(new WorkbenchRemoteError(null, "The Spaces workbench was shown while the page still reported hidden.", {
      endpoint: "/api/workbench/events",
      failureKind: "rpc-transport",
    }));
  }

  private stateEventsCurrent(controller: AbortController): boolean {
    return this.stateEventsController === controller && !controller.signal.aborted;
  }

  private clearStateEventsWatchdog(): void {
    if (this.stateEventsWatchdog !== null) this.ctx.env.clearTimeout(this.stateEventsWatchdog);
    this.stateEventsWatchdog = null;
  }

  private armStateEventsWatchdog(controller: AbortController): void {
    this.clearStateEventsWatchdog();
    this.stateEventsWatchdog = this.ctx.env.setTimeout(() => {
      if (!this.stateEventsCurrent(controller)) return;
      this.ctx.failStateRead(new WorkbenchRemoteError(null, "The Spaces service stopped sending state updates.", {
        endpoint: "/api/workbench/events",
        failureKind: "rpc-transport",
      }));
    }, 45_000);
  }

  private async consumeStateEvents(controller: AbortController): Promise<void> {
    const cycle = this.ctx.cycle;
    try {
      for await (const item of this.ctx.api.stateEvents(controller.signal)) {
        if (!this.stateEventsCurrent(controller) || !this.ctx.stillOpen(cycle)) return;
        this.armStateEventsWatchdog(controller);
        if (item.type !== "state") continue;
        ++this.ctx.stateGeneration;
        this.parts.state.applyState(item.state);
        if (this.ctx.env.hidden()) {
          this.pauseStateObservationForHidden();
          return;
        }
      }
      if (this.stateEventsCurrent(controller) && this.ctx.stillOpen(cycle)) {
        this.ctx.failStateRead(new WorkbenchRemoteError(null, "The Spaces service state stream ended.", {
          endpoint: "/api/workbench/events",
          failureKind: "rpc-transport",
        }));
      }
    } catch (error) {
      if (this.stateEventsCurrent(controller) && this.ctx.stillOpen(cycle)) this.ctx.failStateRead(error);
    } finally {
      if (this.stateEventsController === controller) {
        this.stateEventsController = null;
        this.clearStateEventsWatchdog();
      }
    }
  }

}
