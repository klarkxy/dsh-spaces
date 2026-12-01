import { parsePortalSnapshot } from "../../../../../src/shared/space-host";
import type { ResumeSpacesMode } from "../../../../../src/shared/types";
import type { WorkbenchGuideApi } from "../../types";
import { WorkbenchRemoteError } from "../workbench-remote";
import { hostTexts } from "./host-texts";
import { hostErrorDetail } from "./host-error-detail";
import { DesktopLaunchPolicy, launchDiagnostics } from "./desktop-launch-policy";
import { NativeGuestTransport, type DesktopBrowserBridge } from "./native-guest-transport";
import { HostShellCore } from "./host-shell-core";

export const NATIVE_SELECTION_DEADLINE_MS = 90_000;

/**
 * The desktop (Electron) host controller.
 *
 * It owns the native guest lifetime. It never touches
 * the DOM of the guest itself: the guest is appended to the container it is
 * given, and the container is positioned by the shell. Nothing here may
 * remount, resize or re-place a native view.
 */
export class NativeHostController extends HostShellCore {
  constructor(guideApi: WorkbenchGuideApi, private readonly bridge: DesktopBrowserBridge, options?: { readOnlyLaunch?: boolean }) {
    const readOnly = options?.readOnlyLaunch === true;
    super(guideApi, {
      transport: (events, wanted) => new NativeGuestTransport(guideApi, bridge, events, wanted),
      launch: sink => new DesktopLaunchPolicy(guideApi, sink, { readOnly }),
    }, { launchStage: readOnly ? "reload-surface" : "launch", selectionDeadlineMs: NATIVE_SELECTION_DEADLINE_MS, surface: "desktop-native" });
  }
  recreate = (): NativeHostController =>
    new NativeHostController(this.guideApi, this.bridge);
  get supportsServiceRestart() { return !!this.guideApi.previewServiceRestart && !!this.guideApi.restartService; }
  previewServiceStop = () => {
    if (!this.guideApi.previewServiceStop || this.state.phase !== "ready" || this.state.operation) throw Error(hostTexts().serviceCannotStop);
    return this.guideApi.previewServiceStop();
  };
  stopService = async (confirmationId: string) => {
    if (!this.guideApi.stopService || this.state.phase !== "ready" || this.state.operation) throw Error(hostTexts().serviceCannotStop);
    // End discovery before submission. Only the exact host-side operation decides
    // success; the guest disappearing during this shutdown cannot declare failure.
    this.patch({ phase: "stopping", guide: true, pending: null, selected: "current", error: null, detail: null, failedAt: null });
    this.stop();
    try {
      const result = await this.guideApi.stopService(confirmationId);
      if (!result.ok || result.connected) throw Error(this.reasonText(result.reasons) ?? hostTexts().serviceStopUnconfirmed);
      this.patch({ phase: "service-stopped", inventory: null });
    } catch (error) {
      this.patch({ phase: "failed", inventory: null, error: hostTexts().serviceStopFailed, detail: hostErrorDetail(error) });
      throw error;
    }
  };
  previewServiceRestart = () => {
    if (!this.supportsServiceRestart || !["failed", "service-stopped"].includes(this.state.phase)) throw Error(hostTexts().restartUnavailable);
    return this.guideApi.previewServiceRestart!();
  };
  get supportsSurfaceReload() { return !!this.guideApi.desktopLaunchState && !!this.guideApi.presentationSnapshot; }
  reloadSurface = async (): Promise<NativeHostController> => {
    if (!this.supportsSurfaceReload || this.state.phase !== "failed") throw Error(hostTexts().surfaceReloadUnavailable);
    try {
      const role = await this.guideApi.role();
      if (role.unavailable || !role.profileId) {
        throw Error(this.reasonText(role.reasons) ?? hostTexts().surfaceReloadFailed);
      }
      const launch = await this.guideApi.desktopLaunchState!();
      if (launch.phase !== "ready") {
        throw Error(launchDiagnostics(launch).detail ?? hostTexts().surfaceReloadServiceNotReady);
      }
      const snapshot = parsePortalSnapshot(await this.guideApi.presentationSnapshot!());
      if (
        !snapshot ||
        !launch.serviceEpoch ||
        snapshot.serviceEpoch !== launch.serviceEpoch ||
        (launch.managerId !== null && snapshot.managerId !== launch.managerId)
      ) {
        throw Error(hostTexts().surfaceReloadFailed);
      }
      const manager = snapshot.managerId ? snapshot.spaces.find(row => row.id === snapshot.managerId) : undefined;
      if (!manager || manager.status !== "running") {
        throw Error(hostTexts().surfaceReloadServiceNotReady);
      }
    } catch (error) {
      const detail = hostErrorDetail(error) ?? hostTexts().surfaceReloadFailed;
      this.reportFailure("reload-surface", detail, new Date().toISOString(), null, error);
      throw error instanceof WorkbenchRemoteError ? new Error(detail) : error;
    }
    const next = new NativeHostController(this.guideApi, this.bridge, { readOnlyLaunch: true });
    next.notify(hostTexts().surfaceReloadedNotice);
    return next;
  };
  restartService = async (confirmationId: string, resumeMode?: ResumeSpacesMode): Promise<NativeHostController> => {
    if (!this.supportsServiceRestart || !["failed", "service-stopped"].includes(this.state.phase)) throw Error(hostTexts().restartUnavailable);
    const result = await this.guideApi.restartService!(confirmationId, resumeMode);
    if (!result.ok || !result.connected) throw Error(this.reasonText(result.reasons) ?? hostTexts().restartFailed);
    // The failed controller stays terminal. A confirmed new service gets a new
    // controller, so old async responses and guest events cannot affect it.
    const next = new NativeHostController(this.guideApi, this.bridge);
    next.notify(hostTexts().serviceStartedNotice);
    return next;
  };
}
