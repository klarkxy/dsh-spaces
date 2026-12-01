/**
 * The state of the workbench client.
 *
 * This part owns the transition from one observed state to the next: what the
 * state does to the view session, to the selection and to the tracked jobs.
 */

import type { WorkbenchSpace, WorkbenchState } from "../../../../../../src/shared/workbench";
import { localizeError } from "../../i18n";
import { ACTIVE_JOB, CREATE_JOB } from "../constants";
import type { WorkbenchContext, WorkbenchParts } from "../context";

export class StateSync {
  private primedProductJobs = false;

  constructor(private readonly ctx: WorkbenchContext, private readonly parts: WorkbenchParts) {}

  applyState(state: WorkbenchState): void {
    ++this.ctx.stateObservation;
    const previousEpoch = this.ctx.ui.state?.serviceEpoch;
    const epochChanged = previousEpoch !== undefined && previousEpoch !== state.serviceEpoch;
    const epochDestroyed = this.ctx.views.syncServiceEpoch(state.serviceEpoch);
    const destroyed = this.ctx.views.syncGenerations(state.spaces);
    for (const spaceId of [...epochDestroyed, ...destroyed]) {
      for (const key of [...this.ctx.iframeWindows.keys()]) {
        if (key.startsWith(`${spaceId}:`)) this.ctx.iframeWindows.delete(key);
      }
    }
    let selected = this.ctx.ui.selected;
    const noticeId = this.ctx.ui.createdNotice?.spaceId;
    const noticeRemoved = Boolean(noticeId && this.ctx.ui.state?.spaces.some(space => space.id === noticeId) &&
      !state.spaces.some(space => space.id === noticeId));
    const selectedWasRemoved = selected !== "home" && !state.spaces.some((space) => space.id === selected);
    if (selectedWasRemoved) {
      selected = "home";
      this.ctx.views.commitHome();
    }
    const pluginSpaceId =
      this.ctx.ui.pluginSpaceId && state.spaces.some((space) => space.id === this.ctx.ui.pluginSpaceId)
        ? this.ctx.ui.pluginSpaceId
        : this.workspaceSpacesFrom(state)[0]?.id ?? "";
    const templateSpaceId =
      this.ctx.ui.templateSpaceId && state.spaces.some((space) => space.id === this.ctx.ui.templateSpaceId)
        ? this.ctx.ui.templateSpaceId
        : pluginSpaceId;
    const shareSpaceId =
      this.ctx.ui.shareSpaceId && state.spaces.some((space) => space.id === this.ctx.ui.shareSpaceId)
        ? this.ctx.ui.shareSpaceId
        : pluginSpaceId;
    const protocolError =
      state.protocolVersion !== 2 ? localizeError(this.ctx.ui.locale, "workbench/unsupported") : this.ctx.ui.error;
    let pluginOutcomeNotice = epochChanged ? null : this.ctx.ui.pluginOutcomeNotice;
    if (pluginOutcomeNotice) {
      const kept = pluginOutcomeNotice.spaceIds.filter((id) => {
        const found = state.spaces.find((space) => space.id === id);
        if (!found) return false;
        if (pluginOutcomeNotice!.application === "restart-required" && found.status !== "running") return false;
        return true;
      });
      pluginOutcomeNotice = kept.length > 0 ? { ...pluginOutcomeNotice, spaceIds: kept } : null;
    }
    this.ctx.patch({
      boot: "ready",
      error: state.protocolVersion === 2 ? null : protocolError,
      state,
      selected,
      createdNotice: epochChanged || noticeId === selected || noticeRemoved ? null : this.ctx.ui.createdNotice,
      pluginOutcomeNotice,
      pluginSpaceId,
      templateSpaceId,
      shareSpaceId,
      frames: this.ctx.views.list(),
      visibleSpaceId: this.ctx.views.visibleSpaceId,
      viewError: this.ctx.views.viewError,
    });
    if (selectedWasRemoved) this.parts.persistence.writePersist();
    const priming = !this.primedProductJobs;
    if (priming) {
      this.primedProductJobs = true;
      for (const item of state.jobs) {
        if (!ACTIVE_JOB.has(item.status)) this.ctx.handledProductJobs.add(item.id);
      }
    }
    if (epochChanged) {
      for (const item of state.jobs) {
        if (!ACTIVE_JOB.has(item.status)) this.ctx.handledProductJobs.add(item.id);
        else this.ctx.handledProductJobs.delete(item.id);
      }
      this.ctx.watchedCreates.clear();
      this.ctx.dismissedCreations.clear();
    }
    for (const item of state.jobs) {
      if (ACTIVE_JOB.has(item.status) && CREATE_JOB.has(item.kind)) this.ctx.watchedCreates.add(item.id);
      this.parts.jobs.noteCreated(item, priming || epochChanged || !this.ctx.watchedCreates.has(item.id));
      this.parts.jobs.onProductJob(item);
    }
    const restoreId = this.ctx.restoreId;
    if (restoreId) {
      this.ctx.restoreId = null;
      const restore = state.spaces.find((item) => item.id === restoreId);
      if (restore?.status === "running") this.parts.navigation.beginSpace(restore, false);
    }
    this.parts.navigation.continuePending(state);
    this.parts.jobs.flushAutoEnter(state);
  }

  canMutate(): boolean {
    if (this.ctx.shutdownRequested || this.ctx.stateReadFailed) return false;
    const state = this.ctx.ui.state;
    if (!state) return false;
    if (state.protocolVersion !== 2) return false;
    if (state.availability === "unavailable") return false;
    return state.writable === true;
  }

  isBusy(): boolean {
    return this.ctx.ui.commandPending || this.parts.jobs.hasActiveJobs() || this.ctx.ui.state?.maintenance === true;
  }

  isGlobalBusy(): boolean {
    if (this.ctx.ui.state?.maintenance === true) return true;
    return (this.ctx.ui.state?.jobs ?? []).some(
      (job) => ACTIVE_JOB.has(job.status) && job.affectedSpaceIds.length === 0,
    );
  }

  activeJobForSpace(spaceId: string): import("../../../../../../src/shared/workbench").WorkbenchJob | undefined {
    return (this.ctx.ui.state?.jobs ?? []).find(
      (job) =>
        ACTIVE_JOB.has(job.status) &&
        (job.affectedSpaceIds.length === 0 || job.affectedSpaceIds.includes(spaceId)),
    );
  }

  isSpaceBusy(spaceId: string): boolean {
    return this.ctx.ui.commandPending || Boolean(this.activeJobForSpace(spaceId)) || this.ctx.ui.state?.maintenance === true;
  }

  private workspaceSpacesFrom(state: WorkbenchState): WorkbenchSpace[] {
    return state.spaces.filter((space) => space.id !== state.managerId && !space.isHost);
  }
}
