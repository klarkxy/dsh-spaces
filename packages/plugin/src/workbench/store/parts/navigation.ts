/**
 * The selection and navigation state of the workbench client.
 *
 * This part owns where the user is: the selected space, the pending view, the
 * frames and the navigation intent. The code moves unchanged from
 * `workbench/store.ts`.
 */

import { reportedOrFallback } from "../../../../../../src/shared/public-reason";
import type { WorkbenchSpace, WorkbenchState, WorkbenchView } from "../../../../../../src/shared/workbench";
import { acceptViewMessage, authorizedViewSrc, type ViewFrameState, type ViewMessageEvent } from "../../view-session";
import { errorCode } from "../errors";
import { workbenchRequestOrigin } from "../origin";
import type { WorkbenchContext, WorkbenchParts } from "../context";

export class Navigation {
  private readonly pendingViewRequests = new Set<string>();
  private waitTimer: unknown = null;

  constructor(private readonly ctx: WorkbenchContext, private readonly parts: WorkbenchParts) {}

  selectHome = (): void => {
    this.parts.requests.recheckHiddenObservation(false);
    ++this.ctx.navigationIntent;
    this.ctx.clearRequestError();
    this.clearWait();
    this.ctx.views.commitHome();
    this.ctx.patch({
      selected: "home",
      pendingId: null,
      visibleSpaceId: null,
      viewError: null,
      overlay: this.ctx.ui.overlay?.type === "menu" ? null : this.ctx.ui.overlay,
      frames: this.ctx.views.list(),
    });
    this.parts.persistence.writePersist();
  };

  selectSpace = (spaceId: string): void => {
    this.parts.requests.recheckHiddenObservation(false);
    const space = this.space(spaceId);
    if (!space) return;
    ++this.ctx.navigationIntent;
    this.beginSpace(space, true);
  };

  /** Presentation-only navigation: a stopped or foreign entry never becomes an implicit start. */
  selectRunningSpace = async (spaceId: string, isCurrent: () => boolean = () => true, targetGeneration?: number): Promise<boolean> => {
    if (this.ctx.stateReadFailed || this.ctx.shutdownRequested || !isCurrent()) return false;
    const cycle = this.ctx.cycle, intent = ++this.ctx.navigationIntent;
    const cached = this.ctx.views.get(spaceId), known = this.space(spaceId), current = this.ctx.ui.state;
    if ((targetGeneration === undefined || cached?.generation === targetGeneration) &&
        (cached?.status === "failed" || cached?.status === "reconnecting")) return false;
    // Only an already authenticated, mounted page can bypass the read. Both
    // observers must agree on its lifetime; stream updates and view events invalidate it.
    if (targetGeneration !== undefined && known?.generation === targetGeneration &&
        known.status === "running" && known.hasWebApp && !known.isHost && current?.managerId !== spaceId &&
        current?.protocolVersion === 2 && current.availability !== "unavailable" && !current.maintenance &&
        cached?.status === "ready" && cached.src && cached.generation === targetGeneration &&
        cached.view?.serviceEpoch === current.serviceEpoch && this.ctx.iframeWindows.has(`${spaceId}:${targetGeneration}`)) {
      this.beginSpace(known, false);
      return true;
    }
    try {
      // The outer host has its own inventory. A normal selection reads current
      // authority once instead of rejecting from this iframe's older observation.
      const observation = this.ctx.stateObservation;
      ++this.ctx.stateGeneration;
      let state = await this.ctx.api.state();
      if (this.ctx.stateReadFailed || !this.ctx.stillOpen(cycle) || !isCurrent() || intent !== this.ctx.navigationIntent) return false;
      // A newer observation must not be replaced by this delayed response.
      if (observation !== this.ctx.stateObservation) state = this.ctx.ui.state!;
      else this.parts.state.applyState(state);
      if (!isCurrent() || intent !== this.ctx.navigationIntent || state.serviceEpoch !== current?.serviceEpoch) return false;
      const space = state.spaces.find(item => item.id === spaceId);
      if (!space || space.status !== "running" || !space.hasWebApp || space.isHost || state.managerId === spaceId || state.availability === "unavailable" || state.maintenance) return false;
      const frame = this.ctx.views.get(spaceId);
      if (frame?.status === "failed" || frame?.status === "reconnecting") return false;
      if (this.ctx.views.pendingSpaceId === spaceId && frame?.generation === space.generation &&
          (frame.status === "loading" || frame.status === "pending")) {
        // Adjacent clicks share the existing authorization request and handshake.
        this.continuePending(state);
      } else this.beginSpace(space, false);
      return true;
    } catch (error) {
      if (this.ctx.stillOpen(cycle)) {
        this.ctx.failStateRead(error, false);
      }
      return false;
    } finally {
      // A selection can supersede an in-flight explicit read; keep observation
      // alive after a successful read, but never reopen after a discovery failure.
      if (this.ctx.stillOpen(cycle)) {
        this.parts.requests.observeState();
        this.parts.requests.recheckHiddenObservation(false);
      }
    }
  };

  enterCreated = (): void => {
    const spaceId = this.ctx.ui.createdNotice?.spaceId;
    if (!spaceId) return;
    this.ctx.patch({ createdNotice: null });
    this.selectSpace(spaceId);
  };

  registerIframeWindow = (spaceId: string, generation: number, win: unknown): void => {
    const key = `${spaceId}:${generation}`;
    if (win) this.ctx.iframeWindows.set(key, win);
    else this.ctx.iframeWindows.delete(key);
  };

  isRegisteredViewSource = (event: ViewMessageEvent, frame: ViewFrameState): boolean => {
    return Boolean(frame.view && event.origin === frame.view.origin &&
      event.source === this.ctx.iframeWindows.get(`${frame.spaceId}:${frame.generation}`));
  };

  handleMessage = (event: ViewMessageEvent): void => {
    for (const frame of this.ctx.views.list()) {
      const iframeWindow = this.ctx.iframeWindows.get(`${frame.spaceId}:${frame.generation}`);
      const message = acceptViewMessage(event, frame, iframeWindow);
      if (!message) continue;
      this.ctx.views.onAcceptedMessage(frame.spaceId, message);
      this.syncSelection();
      return;
    }
  };

  openIndependent = (spaceId: string): void => {
    const cycle = this.ctx.cycle;
    void this.ctx.wrap(async () => {
      const view = await this.ctx.api.view(spaceId);
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.env.openUrl(authorizedViewSrc(view));
    });
  };

  startSpace = (spaceId: string): void => {
    this.selectSpace(spaceId);
  };

  isManagerId(spaceId: string): boolean {
    const state = this.ctx.ui.state;
    if (!state) return false;
    if (state.managerId && state.managerId === spaceId) return true;
    return this.space(spaceId)?.isHost === true;
  }

  space(spaceId: string): WorkbenchSpace | undefined {
    return this.ctx.ui.state?.spaces.find((item) => item.id === spaceId);
  }

  workspaceSpaces(): WorkbenchSpace[] {
    return (this.ctx.ui.state?.spaces ?? []).filter((space) => !this.isManagerId(space.id));
  }

  workspaceIds(): string[] {
    return this.workspaceSpaces().map((space) => space.id);
  }

  beginSpace(space: WorkbenchSpace, startIfStopped: boolean): void {
    if (space.status !== "running") {
      if (!startIfStopped) return;
      if (!space.managed) {
        this.ctx.patch({ commandError: this.ctx.msg("app.unmanaged") });
        return;
      }
      if (!this.parts.state.canMutate()) {
        this.ctx.rejectReadonly();
        return;
      }
      this.ctx.clearRequestError();
      const decision = this.ctx.views.requestSpace(space);
      this.syncSelection();
      void this.parts.requests.submit({ kind: "space.start", spaceId: space.id }, { origin: workbenchRequestOrigin(this.ctx.ui, { kind: "space.start", spaceId: space.id }) });
      this.armWait(decision.token, this.ctx.env.startTimeoutMs, space.id, "start");
      return;
    }
    this.ctx.clearRequestError();
    const decision = this.ctx.views.requestSpace(space);
    if (decision.reuseReady) {
      this.ctx.views.commitPending(space.id, decision.token);
      this.syncSelection();
      return;
    }
    this.syncSelection();
    if (decision.load) void this.loadAuthorizedView(space.id, decision.token);
    this.armWait(decision.token, this.ctx.env.handshakeTimeoutMs, space.id, "handshake");
  }

  continuePending(state: WorkbenchState): void {
    const pendingId = this.ctx.views.pendingSpaceId;
    if (!pendingId) return;
    const space = state.spaces.find((item) => item.id === pendingId);
    if (!space) {
      this.ctx.views.failView(pendingId, this.ctx.views.selectToken, "view-failed");
      this.syncSelection();
      return;
    }
    const frame = this.ctx.views.get(pendingId);
    if (space.status !== "running") return;
    if (!frame || frame.generation !== space.generation) {
      this.beginSpace(space, false);
      return;
    }
    if (frame.status === "loading" && frame.view === null) {
      void this.loadAuthorizedView(pendingId, frame.selectToken);
    }
  }

  private async loadAuthorizedView(spaceId: string, token: number): Promise<void> {
    const cycle = this.ctx.cycle;
    const requestKey = `${spaceId}:${token}`;
    if (this.pendingViewRequests.has(requestKey)) return;
    this.pendingViewRequests.add(requestKey);
    if (this.ctx.views.isCurrentToken(token)) this.armWait(token, this.ctx.env.handshakeTimeoutMs, spaceId, "handshake");
    try {
      const view: WorkbenchView = await this.ctx.api.view(spaceId);
      if (!this.ctx.stillOpen(cycle)) return;
      if (!this.ctx.views.isCurrentToken(token)) {
        this.ctx.views.applyView(spaceId, token, view);
        this.syncSelection();
        return;
      }
      this.ctx.views.applyView(spaceId, token, view);
      this.syncSelection();
    } catch (error) {
      if (!this.ctx.stillOpen(cycle)) return;
      const reason = reportedOrFallback(errorCode(error).message, "");
      this.ctx.views.failView(spaceId, token, reason || "view-failed");
      this.syncSelection();
    } finally {
      this.pendingViewRequests.delete(requestKey);
    }
  }

  private syncSelection(): void {
    const selected = this.ctx.views.committedSpaceId ?? "home";
    const changed = selected !== this.ctx.ui.selected;
    this.ctx.patch({
      selected,
      pendingId: this.ctx.views.pendingSpaceId,
      frames: this.ctx.views.list(),
      visibleSpaceId: this.ctx.views.visibleSpaceId,
      viewError: this.ctx.views.viewError,
      overlay: this.ctx.ui.overlay?.type === "menu" ? null : this.ctx.ui.overlay,
    });
    if (changed) this.parts.persistence.writePersist();
  }

  private armWait(token: number, ms: number, spaceId: string, kind: "start" | "handshake"): void {
    this.clearWait();
    this.waitTimer = this.ctx.env.setTimeout(() => {
      if (!this.ctx.views.isCurrentToken(token)) return;
      if (this.ctx.views.pendingSpaceId !== spaceId) return;
      const frame = this.ctx.views.get(spaceId);
      if (kind === "handshake" && frame?.status === "ready") return;
      if (kind === "start") {
        const space = this.space(spaceId);
        if (space?.status === "running") return;
      }
      this.ctx.views.failView(spaceId, token, "timeout");
      this.ctx.patch({ commandError: this.ctx.msg("app.handshakeTimeout") });
      this.syncSelection();
    }, ms);
  }

  clearWait(): void {
    if (this.waitTimer !== null) this.ctx.env.clearTimeout(this.waitTimer);
    this.waitTimer = null;
  }
}
