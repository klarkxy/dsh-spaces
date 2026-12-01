import { publicGuideDetail } from "../guide-detail";
import { WorkbenchRemoteError } from "../workbench-remote";
import { hostTexts } from "./host-texts";

export function hostErrorDetail(error: unknown): string | null {
  if (error instanceof WorkbenchRemoteError && error.code === null && error.failureKind === "rpc-transport" && error.endpoint) {
    const stateSuffix = error.connectionState
      ? hostTexts().hostRpcConnectionSuffix.replace("{state}", error.connectionState)
      : "";
    return hostTexts().hostRpcFailed.replace("{endpoint}", error.endpoint).replace("{state}", stateSuffix);
  }
  const detail = publicGuideDetail(error instanceof Error ? error.message : String(error ?? ""));
  return detail || null;
}
