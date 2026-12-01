/**
 * The shared context of the workbench client.
 *
 * The controller was one class of 1,957 lines, then a chain of nine parts
 * that inherited from each other. It is now a composition: this context owns
 * the state, the environment and the helpers every collaborator needs, and
 * the collaborators themselves live in `./parts/`, one per concern. The
 * facade in `./controller.ts` constructs the context and the collaborators
 * and exposes their public surface.
 *
 * The context owns the client lifetime counters and the shared state-read
 * failure path; behavior-specific request and observation logic lives in the
 * collaborators. The context also holds the `parts` object the facade fills,
 * because the shared failure path aborts the state observation and the shared
 * command wrapper records a local log line — both owned by collaborators that
 * only exist after construction.
 */

import type { WorkbenchClientApi } from "../http-api";
import { localizeError, t, type WorkbenchMessageKey } from "../i18n";
import { isHomeSelection, persistWasEmpty, readPersist } from "../persistence";
import { ViewSession } from "../view-session";
import { errorCode, localLogMessage } from "./errors";
import { createDefaultEnv } from "./env";
import type { WorkbenchEnv, WorkbenchReadSurface, WorkbenchUiState } from "./types";
import type { StateSync } from "./parts/state";
import type { Persistence } from "./parts/persistence";
import type { Navigation } from "./parts/navigation";
import type { Overlays } from "./parts/overlays";
import type { Commands } from "./parts/commands";
import type { Requests } from "./parts/requests";
import type { Jobs } from "./parts/jobs";
import type { Product } from "./parts/product";

/**
 * The collaborators of the workbench client, one per concern. The facade
 * constructs them with this object and then fills it, so a collaborator can
 * call a member that another collaborator owns at runtime.
 */
export interface WorkbenchParts {
  state: StateSync;
  persistence: Persistence;
  navigation: Navigation;
  overlays: Overlays;
  commands: Commands;
  requests: Requests;
  jobs: Jobs;
  product: Product;
}

export class WorkbenchContext {
  readonly views = new ViewSession();
  readonly env: WorkbenchEnv;
  readonly iframeWindows = new Map<string, unknown>();
  readonly intentRequestIds = new Map<string, string>();
  running = false;
  shutdownRequested = false;
  stateGeneration = 0;
  stateObservation = 0;
  // User navigation is independent of view tokens advanced by startup observations.
  navigationIntent = 0;
  cycle = 0;
  wrapDepth = 0;
  private requestSurface = 0;
  readonly handledProductJobs = new Set<string>();
  readonly watchedCreates = new Set<string>();
  readonly dismissedCreations = new Set<string>();
  /** Set only by the current poll generation's own rejection. Late failures cannot set it. */
  stateReadFailed = false;
  submittedSettingsJson: string | null = null;
  restoreId: string | null;
  /** Creates this client submitted, keyed by request id. */
  readonly submittedCreates = new Map<string, { spaceId: string; intent: number; autoEnter: boolean }>();
  persistEmpty: boolean;
  ui: WorkbenchUiState;
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly api: WorkbenchClientApi,
    private readonly parts: WorkbenchParts,
    env?: Partial<WorkbenchEnv>,
  ) {
    this.env = { ...createDefaultEnv(), ...env };
    this.persistEmpty = persistWasEmpty(this.env.storage);
    const persist = readPersist(this.env.storage, this.env.systemLocaleTag());
    this.restoreId = this.env.disableAutoRestore || isHomeSelection(persist.selectedId) ? null : persist.selectedId;
    this.ui = {
      locale: persist.locale,
      theme: persist.theme,
      boot: "loading",
      error: null,
      state: null,
      selected: "home",
      pendingId: null,
      createdNotice: null,
      frames: [],
      visibleSpaceId: null,
      viewError: null,
      overlay: null,
      pendingPlan: null,
      planError: null,
      commandError: null,
      requestOrigin: null,
      commandPending: false,
      readError: {},
      homeTab: "overview",
      settingsTab: "general",
      detailSpaceId: null,
      maintenanceExpanded: false,
      settingsDraft: null,
      settingsStatus: "idle",
      detail: null,
      detailStatus: "idle",
      backups: [],
      diagnostics: null,
      diagnosticsStatus: "idle",
      logs: [],
      logsStatus: "idle",
      logsError: null,
      plugins: [],
      pluginQuery: "",
      pluginSpaceId: "",
      pluginCatalogId: "",
      pluginVersion: "",
      pluginSpec: "",
      pluginsStatus: "idle",
      pluginVersions: {},
      catalog: null,
      catalogStatus: "idle",
      library: [],
      libraryStatus: "idle",
      runtimes: [],
      runtimesStatus: "idle",
      templates: [],
      templatesStatus: "idle",
      templateId: "",
      templateName: "",
      templateDisplayName: "",
      templateSpaceId: "",
      templateIncludeConfig: false,
      shareSpaceId: "",
      shareIncludeConfig: false,
      importPreview: null,
      importName: "",
      importDisplayName: "",
      lastProductOutcome: null,
      pluginOutcomeNotice: null,
    };
  }

  getSnapshot = (): WorkbenchUiState => this.ui;

  now = (): number => this.env.now();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  stillOpen(cycle: number): boolean {
    return cycle === this.cycle;
  }

  patch(partial: Partial<WorkbenchUiState>): void {
    this.ui = { ...this.ui, ...partial };
    for (const listener of this.listeners) listener();
  }

  msg(key: WorkbenchMessageKey): string {
    return t(this.ui.locale, key);
  }

  failStateRead(error: unknown, includeBoot = true): void {
    if (this.stateReadFailed) return;
    this.stateReadFailed = true;
    this.parts.requests.abortStateObservation();
    this.patch({
      ...(includeBoot ? { boot: this.ui.state || this.ui.frames.length > 0 ? "ready" as const : "error" as const } : {}),
      error: localizeError(this.ui.locale, errorCode(error)),
    });
  }

  readErrors(surface: WorkbenchReadSurface, message?: string): WorkbenchUiState["readError"] {
    const next = { ...this.ui.readError };
    if (message) next[surface] = message;
    else delete next[surface];
    return next;
  }

  clearRequestError(): void {
    ++this.requestSurface;
    this.patch({ commandError: null, requestOrigin: null });
  }

  rejectReadonly(): void {
    const state = this.ui.state;
    const code = state && state.protocolVersion !== 2 ? "workbench/unsupported" : "workbench/read-only";
    this.patch({ commandError: localizeError(this.ui.locale, code), pendingPlan: null, requestOrigin: null });
  }

  async wrap(action: () => Promise<void>, onError?: (message: string) => void): Promise<void> {
    const cycle = this.cycle;
    const requestSurface = this.requestSurface;
    if (!this.stillOpen(cycle)) return;
    this.wrapDepth += 1;
    this.patch({ commandPending: true, commandError: this.wrapDepth === 1 ? null : this.ui.commandError });
    try {
      await action();
      if (!this.stillOpen(cycle)) return;
      this.patch({ commandPending: this.wrapDepth - 1 > 0 });
    } catch (error) {
      if (!this.stillOpen(cycle)) return;
      const message = localizeError(this.ui.locale, errorCode(error));
      onError?.(message);
      const local = localLogMessage(error);
      if (local) this.parts.product.persistLocalLog(local);
      this.patch({
        commandPending: this.wrapDepth - 1 > 0,
        commandError: onError || requestSurface !== this.requestSurface ? this.ui.commandError : message,
      });
    } finally {
      this.wrapDepth = Math.max(0, this.wrapDepth - 1);
    }
  }
}
