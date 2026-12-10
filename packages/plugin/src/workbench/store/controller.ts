/**
 * The workbench client.
 *
 * The controller is the facade of the client composition. It constructs the
 * shared context and the collaborators, fills the `parts` object they use to
 * reach each other, and exposes their public surface unchanged. Every
 * collaborator owns one concern of the client state machine:
 *
 * - `parts/state.ts` applies an observed state to the client.
 * - `parts/persistence.ts` owns the locale, the theme and the selected space.
 * - `parts/navigation.ts` owns the selection and the view session.
 * - `parts/overlays.ts` owns the dialogs, the tabs and the detail page.
 * - `parts/commands.ts` turns a user action into a workbench command.
 * - `parts/requests.ts` previews, submits and polls.
 * - `parts/jobs.ts` tracks the jobs and their product outcomes.
 * - `parts/product.ts` reads settings, runtimes, logs and the open space detail.
 *
 * The controller owns only the client lifetime: `start` subscribes the
 * environment listeners and opens the state observation, `stop` disconnects
 * this client without stopping the supervisor or spaces.
 */

import type { WorkbenchJob, WorkbenchSpace } from "../../../../../src/shared/workbench";
import type { PortalCreation } from "../../../../../src/shared/space-host";
import type { WorkbenchClientApi } from "../http-api";
import type { ViewSession } from "../view-session";
import { WorkbenchContext, type WorkbenchParts } from "./context";
import type { WorkbenchEnv } from "./types";
import { StateSync } from "./parts/state";
import { Persistence } from "./parts/persistence";
import { Navigation } from "./parts/navigation";
import { Overlays } from "./parts/overlays";
import { Commands } from "./parts/commands";
import { Requests } from "./parts/requests";
import { Jobs } from "./parts/jobs";
import { Product } from "./parts/product";

export class WorkbenchController {
  readonly ctx: WorkbenchContext;
  private readonly parts: WorkbenchParts;
  readonly views: ViewSession;
  private unsubVisibility: (() => void) | null = null;
  private unsubInteraction: (() => void) | null = null;
  private unsubMessages: (() => void) | null = null;

  // The client state access of the shared context.
  getSnapshot: WorkbenchContext["getSnapshot"];
  now: WorkbenchContext["now"];
  subscribe: WorkbenchContext["subscribe"];

  // Persistence.
  setLocale: Persistence["setLocale"];
  setTheme: Persistence["setTheme"];

  // Navigation.
  selectHome: Navigation["selectHome"];
  selectSpace: Navigation["selectSpace"];
  selectRunningSpace: Navigation["selectRunningSpace"];
  enterCreated: Navigation["enterCreated"];
  registerIframeWindow: Navigation["registerIframeWindow"];
  isRegisteredViewSource: Navigation["isRegisteredViewSource"];
  handleMessage: Navigation["handleMessage"];
  openIndependent: Navigation["openIndependent"];
  startSpace: Navigation["startSpace"];

  // Overlays.
  openCreate: Overlays["openCreate"];
  openRename: Overlays["openRename"];
  openIcon: Overlays["openIcon"];
  openSettings: Overlays["openSettings"];
  setSettingsTab: Overlays["setSettingsTab"];
  setHomeTab: Overlays["setHomeTab"];
  toggleMaintenance: Overlays["toggleMaintenance"];
  openDetail: Overlays["openDetail"];
  refreshSpaceDetail: Overlays["refreshSpaceDetail"];
  closeDetail: Overlays["closeDetail"];
  openMenu: Overlays["openMenu"];
  closeOverlay: Overlays["closeOverlay"];
  closePlan: Overlays["closePlan"];
  reportFailure: Overlays["reportFailure"];

  // Commands.
  createSpace: Commands["createSpace"];
  updateSpace: Commands["updateSpace"];
  moveSpace: Commands["moveSpace"];
  setHomeSettings: Commands["setHomeSettings"];
  saveHomeSettings: Commands["saveHomeSettings"];

  // Requests.
  preview: Requests["preview"];
  confirmPlan: Requests["confirmPlan"];
  cancelJob: Requests["cancelJob"];
  poll: Requests["poll"];
  recheckHiddenObservation: Requests["recheckHiddenObservation"];

  // Jobs.
  dismissPluginOutcome: Jobs["dismissPluginOutcome"];
  restartFromPluginOutcome: Jobs["restartFromPluginOutcome"];

  // Product reads.
  baseVersions: Product["baseVersions"];
  loadRuntimes: Product["loadRuntimes"];
  loadSettings: Product["loadSettings"];
  loadLogs: Product["loadLogs"];
  copyWorkbenchLog: Product["copyWorkbenchLog"];
  copyDiagnostics: Product["copyDiagnostics"];
  loadDetail: Product["loadDetail"];

  constructor(api: WorkbenchClientApi, env?: Partial<WorkbenchEnv>) {
    const parts = {} as WorkbenchParts;
    this.ctx = new WorkbenchContext(api, parts, env);
    parts.state = new StateSync(this.ctx, parts);
    parts.persistence = new Persistence(this.ctx, parts);
    parts.navigation = new Navigation(this.ctx, parts);
    parts.overlays = new Overlays(this.ctx, parts);
    parts.commands = new Commands(this.ctx, parts);
    parts.requests = new Requests(this.ctx, parts);
    parts.jobs = new Jobs(this.ctx, parts);
    parts.product = new Product(this.ctx, parts);
    this.parts = parts;
    this.views = this.ctx.views;

    this.getSnapshot = this.ctx.getSnapshot;
    this.now = this.ctx.now;
    this.subscribe = this.ctx.subscribe;

    this.setLocale = parts.persistence.setLocale;
    this.setTheme = parts.persistence.setTheme;

    this.selectHome = parts.navigation.selectHome;
    this.selectSpace = parts.navigation.selectSpace;
    this.selectRunningSpace = parts.navigation.selectRunningSpace;
    this.enterCreated = parts.navigation.enterCreated;
    this.registerIframeWindow = parts.navigation.registerIframeWindow;
    this.isRegisteredViewSource = parts.navigation.isRegisteredViewSource;
    this.handleMessage = parts.navigation.handleMessage;
    this.openIndependent = parts.navigation.openIndependent;
    this.startSpace = parts.navigation.startSpace;

    this.openCreate = parts.overlays.openCreate;
    this.openRename = parts.overlays.openRename;
    this.openIcon = parts.overlays.openIcon;
    this.openSettings = parts.overlays.openSettings;
    this.setSettingsTab = parts.overlays.setSettingsTab;
    this.setHomeTab = parts.overlays.setHomeTab;
    this.toggleMaintenance = parts.overlays.toggleMaintenance;
    this.openDetail = parts.overlays.openDetail;
    this.refreshSpaceDetail = parts.overlays.refreshSpaceDetail;
    this.closeDetail = parts.overlays.closeDetail;
    this.openMenu = parts.overlays.openMenu;
    this.closeOverlay = parts.overlays.closeOverlay;
    this.closePlan = parts.overlays.closePlan;
    this.reportFailure = parts.overlays.reportFailure;

    this.createSpace = parts.commands.createSpace;
    this.updateSpace = parts.commands.updateSpace;
    this.moveSpace = parts.commands.moveSpace;
    this.setHomeSettings = parts.commands.setHomeSettings;
    this.saveHomeSettings = parts.commands.saveHomeSettings;

    this.preview = parts.requests.preview;
    this.confirmPlan = parts.requests.confirmPlan;
    this.cancelJob = parts.requests.cancelJob;
    this.poll = parts.requests.poll;
    this.recheckHiddenObservation = parts.requests.recheckHiddenObservation;

    this.dismissPluginOutcome = parts.jobs.dismissPluginOutcome;
    this.restartFromPluginOutcome = parts.jobs.restartFromPluginOutcome;

    this.baseVersions = parts.product.baseVersions;
    this.loadRuntimes = parts.product.loadRuntimes;
    this.loadSettings = parts.product.loadSettings;
    this.loadLogs = parts.product.loadLogs;
    this.copyWorkbenchLog = parts.product.copyWorkbenchLog;
    this.copyDiagnostics = parts.product.copyDiagnostics;
    this.loadDetail = parts.product.loadDetail;
  }

  start(): void {
    if (this.ctx.running) return;
    this.ctx.running = true;
    this.unsubVisibility = this.ctx.env.onVisibilityChange(() => {
      if (this.ctx.env.hidden()) {
        if (this.ctx.ui.state !== null) this.parts.requests.pauseStateObservationForHidden();
      } else {
        this.parts.requests.observeState();
      }
    });
    this.unsubInteraction = this.ctx.env.onUserInteraction(() => {
      this.parts.requests.recheckHiddenObservation(true);
    });
    this.unsubMessages = this.ctx.env.addMessageListener((event) => this.parts.navigation.handleMessage(event));
    this.parts.requests.observeState();
  }

  /** Disconnect this client only. Does not stop the supervisor or spaces. */
  stop(): void {
    this.ctx.running = false;
    this.ctx.cycle += 1;
    this.ctx.stateGeneration += 1;
    this.parts.requests.abortStateObservation();
    this.parts.navigation.clearWait();
    this.unsubVisibility?.();
    this.unsubInteraction?.();
    this.unsubMessages?.();
    this.unsubVisibility = null;
    this.unsubInteraction = null;
    this.unsubMessages = null;
  }

  canMutate(): boolean {
    return this.parts.state.canMutate();
  }

  isBusy(): boolean {
    return this.parts.state.isBusy();
  }

  isGlobalBusy(): boolean {
    return this.parts.state.isGlobalBusy();
  }

  activeJobForSpace(spaceId: string): WorkbenchJob | undefined {
    return this.parts.state.activeJobForSpace(spaceId);
  }

  isSpaceBusy(spaceId: string): boolean {
    return this.parts.state.isSpaceBusy(spaceId);
  }

  isManagerId(spaceId: string): boolean {
    return this.parts.navigation.isManagerId(spaceId);
  }

  space(spaceId: string): WorkbenchSpace | undefined {
    return this.parts.navigation.space(spaceId);
  }

  workspaceSpaces(): WorkbenchSpace[] {
    return this.parts.navigation.workspaceSpaces();
  }

  hasActiveJobs(): boolean {
    return this.parts.jobs.hasActiveJobs();
  }

  visibleCreations(): PortalCreation[] {
    return this.parts.jobs.visibleCreations();
  }

  dismissCreation(jobId: string): void {
    this.parts.jobs.dismissCreation(jobId);
  }

  openCreation(creation: PortalCreation): void {
    this.parts.jobs.openCreation(creation);
  }
}
