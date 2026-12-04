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
 * - `parts/product.ts` reads the catalog, the library, the logs and the rest.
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
  openSaveTemplate: Overlays["openSaveTemplate"];
  openExportShare: Overlays["openExportShare"];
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
  closeImport: Overlays["closeImport"];
  reportFailure: Overlays["reportFailure"];

  // Commands.
  createSpace: Commands["createSpace"];
  updateSpace: Commands["updateSpace"];
  moveSpace: Commands["moveSpace"];
  refreshCatalog: Commands["refreshCatalog"];
  downloadPlugin: Commands["downloadPlugin"];
  removeLibraryItem: Commands["removeLibraryItem"];
  previewInstallSelected: Commands["previewInstallSelected"];
  installCatalogPlugin: Commands["installCatalogPlugin"];
  setHomeSettings: Commands["setHomeSettings"];
  saveHomeSettings: Commands["saveHomeSettings"];
  saveTemplate: Commands["saveTemplate"];
  deleteTemplate: Commands["deleteTemplate"];
  createFromTemplate: Commands["createFromTemplate"];
  exportShare: Commands["exportShare"];
  previewImportArchive: Commands["previewImportArchive"];
  confirmImport: Commands["confirmImport"];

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
  setPluginQuery: Product["setPluginQuery"];
  setPluginSpace: Product["setPluginSpace"];
  setPluginCatalog: Product["setPluginCatalog"];
  clearPluginCatalog: Product["clearPluginCatalog"];
  setPluginVersion: Product["setPluginVersion"];
  setPluginSpec: Product["setPluginSpec"];
  loadPluginVersions: Product["loadPluginVersions"];
  searchPlugins: Product["searchPlugins"];
  loadCatalog: Product["loadCatalog"];
  loadLibrary: Product["loadLibrary"];
  loadRuntimes: Product["loadRuntimes"];
  loadSettings: Product["loadSettings"];
  loadLogs: Product["loadLogs"];
  copyWorkbenchLog: Product["copyWorkbenchLog"];
  loadTemplates: Product["loadTemplates"];
  setTemplateId: Product["setTemplateId"];
  setTemplateName: Product["setTemplateName"];
  setTemplateDisplayName: Product["setTemplateDisplayName"];
  setTemplateSpaceId: Product["setTemplateSpaceId"];
  setTemplateIncludeConfig: Product["setTemplateIncludeConfig"];
  setShareSpaceId: Product["setShareSpaceId"];
  setShareIncludeConfig: Product["setShareIncludeConfig"];
  setImportName: Product["setImportName"];
  setImportDisplayName: Product["setImportDisplayName"];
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
    this.openSaveTemplate = parts.overlays.openSaveTemplate;
    this.openExportShare = parts.overlays.openExportShare;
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
    this.closeImport = parts.overlays.closeImport;
    this.reportFailure = parts.overlays.reportFailure;

    this.createSpace = parts.commands.createSpace;
    this.updateSpace = parts.commands.updateSpace;
    this.moveSpace = parts.commands.moveSpace;
    this.refreshCatalog = parts.commands.refreshCatalog;
    this.downloadPlugin = parts.commands.downloadPlugin;
    this.removeLibraryItem = parts.commands.removeLibraryItem;
    this.previewInstallSelected = parts.commands.previewInstallSelected;
    this.installCatalogPlugin = parts.commands.installCatalogPlugin;
    this.setHomeSettings = parts.commands.setHomeSettings;
    this.saveHomeSettings = parts.commands.saveHomeSettings;
    this.saveTemplate = parts.commands.saveTemplate;
    this.deleteTemplate = parts.commands.deleteTemplate;
    this.createFromTemplate = parts.commands.createFromTemplate;
    this.exportShare = parts.commands.exportShare;
    this.previewImportArchive = parts.commands.previewImportArchive;
    this.confirmImport = parts.commands.confirmImport;

    this.preview = parts.requests.preview;
    this.confirmPlan = parts.requests.confirmPlan;
    this.cancelJob = parts.requests.cancelJob;
    this.poll = parts.requests.poll;
    this.recheckHiddenObservation = parts.requests.recheckHiddenObservation;

    this.dismissPluginOutcome = parts.jobs.dismissPluginOutcome;
    this.restartFromPluginOutcome = parts.jobs.restartFromPluginOutcome;

    this.baseVersions = parts.product.baseVersions;
    this.setPluginQuery = parts.product.setPluginQuery;
    this.setPluginSpace = parts.product.setPluginSpace;
    this.setPluginCatalog = parts.product.setPluginCatalog;
    this.clearPluginCatalog = parts.product.clearPluginCatalog;
    this.setPluginVersion = parts.product.setPluginVersion;
    this.setPluginSpec = parts.product.setPluginSpec;
    this.loadPluginVersions = parts.product.loadPluginVersions;
    this.searchPlugins = parts.product.searchPlugins;
    this.loadCatalog = parts.product.loadCatalog;
    this.loadLibrary = parts.product.loadLibrary;
    this.loadRuntimes = parts.product.loadRuntimes;
    this.loadSettings = parts.product.loadSettings;
    this.loadLogs = parts.product.loadLogs;
    this.copyWorkbenchLog = parts.product.copyWorkbenchLog;
    this.loadTemplates = parts.product.loadTemplates;
    this.setTemplateId = parts.product.setTemplateId;
    this.setTemplateName = parts.product.setTemplateName;
    this.setTemplateDisplayName = parts.product.setTemplateDisplayName;
    this.setTemplateSpaceId = parts.product.setTemplateSpaceId;
    this.setTemplateIncludeConfig = parts.product.setTemplateIncludeConfig;
    this.setShareSpaceId = parts.product.setShareSpaceId;
    this.setShareIncludeConfig = parts.product.setShareIncludeConfig;
    this.setImportName = parts.product.setImportName;
    this.setImportDisplayName = parts.product.setImportDisplayName;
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
