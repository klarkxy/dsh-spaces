import type { ResumeSpacesMode } from "../../../src/shared/types";
import type { PortalSnapshot, SpaceHostAudience } from "../../../src/shared/space-host";
import type { DesktopSpaceAction } from "./types";
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from "@deepseek-ai/dsh-typert-protocol";
import type {
  ClientFailureReport,
  DesktopLaunchState,
  WorkbenchBootstrapResult,
  WorkbenchGuideRole,
  WorkbenchInitializeResult,
  WorkbenchReturnTarget,
  WorkbenchServiceRestartPreview,
} from "./types";
import { TYPERT } from "./typert.host";
import "./host/remote-errors";

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface TypertRemoteNamespace$workbenchGuide {
    spaceActivity: (spaceId: string, serviceEpoch: string) => Promise<RemoteResult<{ activity: "idle" | "busy" | "unknown"; generation: number }>>;
    hostActivity: () => Promise<RemoteResult<{ attention: "required" | "none" | "unknown"; working: "busy" | "idle" | "unknown" }>>;
    presentationSnapshot: () => Promise<RemoteResult<PortalSnapshot>>;
    observePresentation: (signal?: AbortSignal) => RemoteStreamHandle<{ type: "snapshot"; snapshot: PortalSnapshot } | { type: "ping" }, never>;
    spaceAction: (request: DesktopSpaceAction) => Promise<RemoteResult<PortalSnapshot>>;
    role: () => Promise<RemoteResult<WorkbenchGuideRole>>;
    bootstrap: () => Promise<RemoteResult<WorkbenchBootstrapResult>>;
    returnTarget: () => Promise<RemoteResult<WorkbenchReturnTarget>>;
    portalTarget: (audience: SpaceHostAudience) => Promise<RemoteResult<WorkbenchReturnTarget>>;
    initialize: () => Promise<RemoteResult<WorkbenchInitializeResult>>;
    previewServiceRestart: () => Promise<RemoteResult<WorkbenchServiceRestartPreview>>;
    previewServiceStop: () => Promise<RemoteResult<WorkbenchServiceRestartPreview>>;
    stopService: (confirmationId: string) => Promise<RemoteResult<WorkbenchBootstrapResult>>;
    restartService: (confirmationId: string, resumeMode?: ResumeSpacesMode) => Promise<RemoteResult<WorkbenchBootstrapResult>>;
    beginDesktopLaunch: () => Promise<RemoteResult<DesktopLaunchState>>;
    desktopLaunchState: () => Promise<RemoteResult<DesktopLaunchState>>;
    reportClientFailure: (report: ClientFailureReport) => Promise<RemoteResult<{ recorded: boolean }>>;
  }
  interface TypertRemoteMap {
    "workbenchGuide/spaceActivity": (spaceId: string, serviceEpoch: string) => Promise<RemoteResult<{ activity: "idle" | "busy" | "unknown"; generation: number }>>;
    "workbenchGuide/hostActivity": () => Promise<RemoteResult<{ attention: "required" | "none" | "unknown"; working: "busy" | "idle" | "unknown" }>>;
    "workbenchGuide/presentationSnapshot": () => Promise<RemoteResult<PortalSnapshot>>;
    "workbenchGuide/observePresentation": (signal?: AbortSignal) => RemoteStreamHandle<{ type: "snapshot"; snapshot: PortalSnapshot } | { type: "ping" }, never>;
    "workbenchGuide/spaceAction": (request: DesktopSpaceAction) => Promise<RemoteResult<PortalSnapshot>>;
    "workbenchGuide/role": () => Promise<RemoteResult<WorkbenchGuideRole>>;
    "workbenchGuide/bootstrap": () => Promise<RemoteResult<WorkbenchBootstrapResult>>;
    "workbenchGuide/returnTarget": () => Promise<RemoteResult<WorkbenchReturnTarget>>;
    "workbenchGuide/portalTarget": (audience: SpaceHostAudience) => Promise<RemoteResult<WorkbenchReturnTarget>>;
    "workbenchGuide/initialize": () => Promise<RemoteResult<WorkbenchInitializeResult>>;
    "workbenchGuide/previewServiceRestart": () => Promise<RemoteResult<WorkbenchServiceRestartPreview>>;
    "workbenchGuide/previewServiceStop": () => Promise<RemoteResult<WorkbenchServiceRestartPreview>>;
    "workbenchGuide/stopService": (confirmationId: string) => Promise<RemoteResult<WorkbenchBootstrapResult>>;
    "workbenchGuide/restartService": (confirmationId: string, resumeMode?: ResumeSpacesMode) => Promise<RemoteResult<WorkbenchBootstrapResult>>;
    "workbenchGuide/beginDesktopLaunch": () => Promise<RemoteResult<DesktopLaunchState>>;
    "workbenchGuide/desktopLaunchState": () => Promise<RemoteResult<DesktopLaunchState>>;
    "workbenchGuide/reportClientFailure": (report: ClientFailureReport) => Promise<RemoteResult<{ recorded: boolean }>>;
  }
  interface TypertRemoteNamespaceMap {
    workbenchGuide: TypertRemoteNamespace$workbenchGuide;
  }
}

export const TYPERT_REMOTE: TypertRemoteContribution = {
  package: "dsh-spaces",
  descriptors: TYPERT.invocations.map((row) => ({
    id: row.id,
    service: row.service,
    namespace: row.namespace,
    method: row.method,
    invocation: row.invocation,
    ...(row.mode === undefined ? {} : { mode: row.mode }),
    ...(row.cancellation === undefined ? {} : { cancellation: row.cancellation }),
    parameters: row.parameters,
    result: row.result,
    sourceLocation: row.sourceLocation,
  })),
};

export default TYPERT_REMOTE;
