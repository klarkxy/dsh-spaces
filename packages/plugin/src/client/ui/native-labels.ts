import type { HostTexts } from "./host-texts";

/** Status text for a space row in the native rail and menu. */
export function nativeStatusText(status: string, texts: HostTexts): string {
  switch (status) {
    case "running": return texts.statusRunning;
    case "stopped": return texts.statusStopped;
    case "starting": return texts.statusStarting;
    case "stopping": return texts.statusStopping;
    case "crashed": return texts.statusCrashed;
    case "unopened": return texts.statusUnopened;
    case "opening": return texts.statusOpening;
    case "failed": return texts.statusFailed;
    default: return texts.statusUnknown;
  }
}

/** Short rail copy for an in-progress startup phase. Terminal phases stay unlabeled. */
export function nativeStartupLabel(phase: string, texts: HostTexts): string | null {
  switch (phase) {
    case "loading": return texts.startupLoading;
    case "discovering": return texts.startupDiscovering;
    case "preparing": return texts.startupPreparing;
    case "launching": return texts.startupLaunching;
    case "starting": return texts.startupStarting;
    case "connecting": return texts.startupConnecting;
    case "idle": return texts.startupIdle;
    default: return null;
  }
}
