export { default, SpacesPlugin } from "./host/plugin";
export { DEFAULT_DIAGNOSTIC_LOG_LEVEL } from "../../../src/shared/diagnostic-log";
export {
  computeHostActivity,
  computeHostAttention,
  computeHostWorking,
  parseHostActivity,
  readHostActivity,
  type HostActivityProjection,
  type HostActivitySources,
} from "./host/host-activity";
export { WorkbenchGuideHost } from "./host/workbench-guide";
export { WorkbenchHostRuntime } from "./host/runtime";
export { MainSpaceCreatorService } from "./host/main-space-creator";
export { MainSpaceControlService, type SpacesMainChannel } from "./host/main-space-control";
export { installMainSpaceGuidance, CREATOR_GUIDANCE } from "./host/main-space-guidance";
export { installMainSpaceTools } from "./host/main-space-tools";
export { LLM_REMOTE_CODES, SPACES_REMOTE_CODES, WORKBENCH_REMOTE_CODES } from "./host/remote-errors";
export {
  SUPERVISOR_CLI_FLAGS,
  SUPERVISOR_ENDPOINT_FILE,
  SUPERVISOR_PAYLOAD_DIRNAME,
  bootstrapSupervisor,
} from "./host/supervisor-bootstrap";
export { attachExistingSupervisor } from "./host/supervisor-attach";
export { mintSupervisorHandoff } from "./host/workbench-http";
