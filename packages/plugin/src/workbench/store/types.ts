/**
 * The state and shape vocabulary of the workbench client.
 *
 * These declarations were the head of `workbench/store.ts`. They move here
 * unchanged: the types describe the client state, not the behaviour that
 * produces it, so every part module imports them from here.
 */

import type { SpaceDetail } from "../../../../../src/shared/spaces-control";
import type { ThemePreference } from "../../../../../src/shared/types";
import type {
  WorkbenchBackup,
  WorkbenchJob,
  WorkbenchMutationContext,
  WorkbenchPlan,
  WorkbenchPlanRequest,
  WorkbenchRuntime,
  WorkbenchState,
} from "../../../../../src/shared/workbench";
import type {
  WorkbenchDiagnostics,
  WorkbenchHomeSettings,
  WorkbenchProductObservation,
  WorkbenchProductOutcome,
} from "../../../../../src/shared/workbench-product";
import type { WorkbenchLogEntry } from "../../../../../src/shared/workbench-log";
import type { WorkbenchLocale } from "../i18n";
import type { StorageLike } from "../persistence";
import type { ViewFrameState, ViewMessageEvent } from "../view-session";

export type HomeTab = "overview" | "spaces" | "runtime";

export type CreateDialogMode = "blank";

export type OverlayKind =
  | { type: "create"; overSettings?: boolean }
  | { type: "rename"; spaceId: string; overSettings?: boolean }
  | { type: "icon"; spaceId: string; overSettings?: boolean }
  | { type: "settings" }
  | { type: "menu"; spaceId: string; x: number; y: number; overSettings?: boolean }
  | { type: "creation-failed"; jobId: string }
  | null;

/** Whether the settings surface is open, either directly or beneath a child overlay. */
export function isSettingsOverlay(overlay: OverlayKind): boolean {
  return overlay?.type === "settings" || Boolean(overlay && "overSettings" in overlay && overlay.overSettings);
}

export interface SettingsDraft {
  settings: WorkbenchHomeSettings;
  saved?: WorkbenchHomeSettings;
  observation: WorkbenchProductObservation;
  dirty: boolean;
}

/** The options of one submit. */
export interface SubmitOptions {
  /** The mutation context of a prepared plan. */
  context?: WorkbenchMutationContext;
  /** The surface that owns the failure of this command. */
  origin?: string | null;
  /** For space.create, whether to start and enter the space automatically upon completion. */
  autoEnter?: boolean;
  /** Called with the accepted job, before the next poll. */
  onJob?: (job: WorkbenchJob) => void;
}

export interface WorkbenchEnv {
  uuid(): string;
  storage: StorageLike;
  systemLocaleTag(): string;
  hidden(): boolean;
  onVisibilityChange(listener: () => void): () => void;
  onUserInteraction(listener: () => void): () => void;
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  now(): number;
  handshakeTimeoutMs: number;
  startTimeoutMs: number;
  disableAutoRestore?: boolean;
  openUrl(url: string): void;
  downloadFile(fileName: string, archiveBase64: string): void;
  writeClipboard(text: string): Promise<void>;
  addMessageListener(listener: (event: ViewMessageEvent) => void): () => void;
}

export interface WorkbenchUiState {
  locale: WorkbenchLocale;
  theme: ThemePreference;
  boot: "loading" | "ready" | "error";
  error: string | null;
  state: WorkbenchState | null;
  selected: "home" | string;
  pendingId: string | null;
  createdNotice: { spaceId: string } | null;
  frames: ViewFrameState[];
  visibleSpaceId: string | null;
  viewError: { spaceId: string; message: string } | null;
  overlay: OverlayKind;
  pendingPlan: { request: WorkbenchPlanRequest; plan: WorkbenchPlan } | null;
  planError: string | null;
  commandError: string | null;
  /** The surface that owns the last failure. A failure without an origin stays global. */
  requestOrigin: string | null;
  commandPending: boolean;
  readError: Partial<Record<WorkbenchReadSurface, string>>;
  homeTab: HomeTab;
  settingsTab: "general" | "advanced" | HomeTab;
  /** The space whose detail page is open inside the spaces tab. */
  detailSpaceId: string | null;
  /** The maintenance group of the settings navigation, remembered for this session. */
  maintenanceExpanded: boolean;
  settingsDraft: SettingsDraft | null;
  settingsStatus: "idle" | "loading" | "ready" | "error";
  detail: SpaceDetail | null;
  detailStatus: "idle" | "loading" | "ready" | "error";
  backups: WorkbenchBackup[];
  diagnostics: WorkbenchDiagnostics | null;
  diagnosticsStatus: "idle" | "loading" | "ready" | "error";
  logs: WorkbenchLogEntry[];
  logsStatus: "idle" | "loading" | "ready" | "error";
  logsError: string | null;
  runtimes: WorkbenchRuntime[];
  runtimesStatus: "idle" | "loading" | "ready" | "error";
  lastProductOutcome: WorkbenchProductOutcome | null;
  pluginOutcomeNotice: {
    jobId: string;
    application: "applied" | "restart-required";
    spaceIds: string[];
  } | null;
}

export type WorkbenchReadSurface =
  | "settings"
  | "runtimes"
  | "package"
  | "diagnostics"
  | "detail"
  | "logs";
