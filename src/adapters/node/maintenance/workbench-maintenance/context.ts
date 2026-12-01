import { isExactRuntimeVersion } from "../../../../shared/runtime";
import { PROFILE_NAME_RE, type PackageSource } from "../../../../shared/types";
import { assertNotRealHome } from "../../home/home-guard";
import {
  pluginAdd as defaultPluginAdd,
  pluginRemove as defaultPluginRemove,
  setSpacePlugin as defaultSetSpacePlugin,
} from "../../products/plugin-ops";
import { ProcessTerminationError } from "../../runtime/terminate-process";
import { currentPackageSource } from "../../runtime/toolchain";
import { WorkbenchJobAbortError, WorkbenchJobError, sanitizeJobText, type WorkbenchJobContext } from "../workbench-jobs";
import type { WorkbenchMaintenancePorts } from "../workbench-maintenance-ports";
import { WORKBENCH_MAINTENANCE_ERROR, type WorkbenchMaintenanceErrorCode } from "./constants";
import { WorkbenchMaintenanceError } from "./errors";
import type {
  MaintenanceFetcher,
  PluginMutator,
  WorkbenchMaintenanceOptions,
} from "./types";
import { defaultFetcher } from "./npm-catalog";
import { unique } from "./util";

/**
 * Shared ports, clock, injected operations, and target helpers used by the
 * maintenance collaborators.
 */
export class MaintenanceContext {
  readonly now: () => Date;
  readonly fetchImpl: MaintenanceFetcher;
  readonly pluginAddImpl: PluginMutator;
  readonly pluginRemoveImpl: PluginMutator;
  readonly setSpacePluginImpl: typeof defaultSetSpacePlugin;
  readonly source: () => PackageSource;
  private readonly logImpl?: (message: string, error?: unknown) => void;

  constructor(
    readonly ports: WorkbenchMaintenancePorts,
    options: WorkbenchMaintenanceOptions = {},
  ) {
    assertNotRealHome(ports.home);
    this.now = options.now ?? (() => new Date());
    this.fetchImpl = options.fetch ?? defaultFetcher;
    this.pluginAddImpl = options.pluginAdd ?? defaultPluginAdd;
    this.pluginRemoveImpl = options.pluginRemove ?? defaultPluginRemove;
    this.setSpacePluginImpl = options.setSpacePlugin ?? defaultSetSpacePlugin;
    this.source = () => {
      const configured = options.packageSource;
      if (typeof configured === "function") return configured();
      return configured ?? currentPackageSource();
    };
    this.logImpl = options.log;
  }

  log(message: string, error?: unknown): void {
    this.logImpl?.(message, error);
  }

  fail(error: unknown, op: string, code: WorkbenchMaintenanceErrorCode = "workbench/failed"): never {
    if (error instanceof ProcessTerminationError) throw new WorkbenchJobError("workbench/failed");
    if (error instanceof WorkbenchJobError) throw error;
    if (error instanceof WorkbenchMaintenanceError || error instanceof WorkbenchJobAbortError) throw error;
    this.log(op, error);
    const cause = error instanceof Error ? sanitizeJobText(error.message).trim() : "";
    throw new WorkbenchMaintenanceError(code, cause || WORKBENCH_MAINTENANCE_ERROR[code]);
  }

  throwIfAborted(ctx: WorkbenchJobContext): void {
    if (ctx.signal.aborted) throw new WorkbenchJobAbortError();
  }

  async startRequired(spaceIds: string[]): Promise<void> {
    for (const spaceId of spaceIds) {
      await this.ports.startSpace(spaceId);
    }
  }

  owned(): string[] {
    return unique(this.ports.ownedSpaceIds());
  }

  runningOf(spaceIds: string[]): string[] {
    return spaceIds.filter((id) => {
      const status = this.ports.statusOf(id);
      return status === "running" || status === "starting";
    });
  }

  assertPluginTargetsReady(spaceIds: string[]): void {
    for (const id of spaceIds) {
      const status = this.ports.statusOf(id);
      if (status !== "running" && status !== "stopped" && status !== "crashed") {
        throw new WorkbenchMaintenanceError(
          "workbench/conflict",
          `The workspace ${id} is ${status}; wait for the transition to settle before changing plugins.`,
        );
      }
    }
  }

  targetSpace(spaceId: string, allowManager: boolean): string {
    if (typeof spaceId !== "string" || !PROFILE_NAME_RE.test(spaceId)) {
      throw new WorkbenchMaintenanceError("workbench/invalid-input");
    }
    const manager = this.ports.managerId();
    if (!allowManager && manager && spaceId === manager) {
      throw new WorkbenchMaintenanceError("workbench/forbidden");
    }
    try {
      this.ports.validateSpace(spaceId, allowManager);
    } catch (error) {
      this.log("validateSpace", error);
      if (!this.ports.ownedSpaceIds().includes(spaceId)) {
        throw new WorkbenchMaintenanceError("workbench/not-found");
      }
      throw new WorkbenchMaintenanceError("workbench/forbidden");
    }
    return spaceId;
  }

  currentVersionLabel(): string {
    try {
      const version = this.ports.currentRuntime().version;
      return isExactRuntimeVersion(version) ? version : "unknown";
    } catch {
      return "unknown";
    }
  }
}
