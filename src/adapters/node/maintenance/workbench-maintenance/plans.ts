import { randomUUID } from "node:crypto";
import type { WorkbenchPlanRequest } from "../../../../shared/workbench";
import type { MaintenanceContext } from "./context";
import type { MaintenanceRuntime } from "./runtime";
import { WORKBENCH_PLAN_TTL_MS } from "./constants";
import { WorkbenchMaintenanceError } from "./errors";
import type { StoredPlan } from "./types";

/**
 * Preview and plan construction. Every plan records the exact command and a
 * fingerprint of the observed state so execution can refuse a stale plan.
 */
export class MaintenancePlanBuilder {
  constructor(
    private readonly ctx: MaintenanceContext,
    private readonly runtime: MaintenanceRuntime,
  ) {}

  async buildPlan(request: WorkbenchPlanRequest): Promise<StoredPlan> {
    const createdAt = this.ctx.now().toISOString();
    const expiresAt = new Date(this.ctx.now().getTime() + WORKBENCH_PLAN_TTL_MS).toISOString();
    const id = randomUUID();
    switch (request.kind) {
      case "plugin.install":
      case "plugin.install.spec":
      case "plugin.remove":
      case "plugin.toggle":
      case "plugin.cleanup-manager":
        throw new WorkbenchMaintenanceError("workbench/unsupported");
      case "space.runtime.set":
        return this.runtime.planSpaceRuntimeSet(id, createdAt, expiresAt, request);
      case "runtime.remove":
        return this.runtime.planRuntimeRemove(id, createdAt, expiresAt, request.version);
      default:
        throw new WorkbenchMaintenanceError("workbench/runtime-handoff");
    }
  }
}
