/**
 * Facade for the workbench maintenance service.
 *
 * The implementation lives in focused collaborators under
 * `./workbench-maintenance/`: shared context (`context`), plan persistence
 * (`plan-store`), plugin source resolution (`plugin-source`), mutation evidence
 * (`plugin-mutation-journal`), plugin batch operations (`plugin-batch`),
 * runtime switching (`runtime`), plan construction (`plans`), and the public
 * service (`service`).
 */
export {
  FULL_SPACES_PACKAGE,
  WORKBENCH_MAINTENANCE_ERROR,
  WORKBENCH_PLANS_DIR_NAME,
  WORKBENCH_PLUGIN_MUTATION_FILE,
  WORKBENCH_PLUGIN_MUTATION_FILES_DIR,
  WORKBENCH_PLUGIN_REGISTRY_FILE,
  WORKBENCH_PLAN_TTL_MS,
} from "./workbench-maintenance/constants";
export type { WorkbenchMaintenanceErrorCode } from "./workbench-maintenance/constants";
export { WorkbenchMaintenanceError } from "./workbench-maintenance/errors";
export type {
  MaintenanceFetcher,
  PluginMutator,
  WorkbenchMaintenanceOptions,
} from "./workbench-maintenance/types";
export { WorkbenchMaintenance } from "./workbench-maintenance/service";
export type { WorkbenchJob } from "../../../shared/workbench";
export type { WorkbenchJobContext, WorkbenchJobResult } from "./workbench-jobs";
