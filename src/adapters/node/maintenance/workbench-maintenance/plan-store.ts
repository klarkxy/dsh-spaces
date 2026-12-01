import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkbenchPlan } from "../../../../shared/workbench";
import { atomicWrite } from "../../atomic";
import { WORKBENCH_CONTROL_DIR_NAME, WorkbenchJobError } from "../workbench-jobs";
import {
  ISO_DATE_RE,
  PLAN_ID_RE,
  PLAN_SCHEMA,
  REMOVED_DISK_COMMANDS,
  WORKBENCH_PLANS_DIR_NAME,
} from "./constants";
import { WorkbenchMaintenanceError } from "./errors";
import { listProfilePluginsSafe } from "./projections";
import type { PlanStatus, ResolvedCommand, StoredPlan } from "./types";
import { affectedFromCommand, isPlanStatus } from "./validation";
import { sortKeys } from "./util";
import type { MaintenanceContext } from "./context";

/**
 * Persistent preview-plan records and their freshness/fingerprint checks.
 */
export class MaintenancePlanStore {
  constructor(private readonly ctx: MaintenanceContext) {}

  storeable(
    id: string,
    createdAt: string,
    expiresAt: string,
    command: ResolvedCommand,
    plan: Omit<WorkbenchPlan, "id" | "serviceEpoch" | "stateRevision">,
  ): StoredPlan {
    const observed = this.ctx.ports.observation();
    const publicPlan: WorkbenchPlan = {
      id,
      ...plan,
      serviceEpoch: observed.serviceEpoch,
      stateRevision: observed.expectedRevision,
    };
    return {
      schemaVersion: PLAN_SCHEMA,
      id,
      public: publicPlan,
      command,
      fingerprint: this.fingerprintFor(command),
      createdAt,
      expiresAt,
      status: "previewed",
    };
  }

  private fingerprintFor(command: ResolvedCommand): string {
    const spaces = this.spaceFingerprint(affectedFromCommand(command));
    const payload = {
      command,
      managerId: this.ctx.ports.managerId(),
      spaces,
      runtime: this.ctx.currentVersionLabel(),
    };
    return createHash("sha256").update(JSON.stringify(sortKeys(payload))).digest("hex");
  }

  private spaceFingerprint(spaceIds: string[]): unknown {
    const ids = spaceIds.length ? spaceIds : this.ctx.owned();
    const metas = new Map(this.ctx.ports.registry.scan().map((row) => [row.name, row.meta]));
    return ids.map((id) => ({
      id,
      status: this.ctx.ports.statusOf(id),
      generation: this.ctx.ports.generationOf?.(id) ?? 0,
      dshVersion: metas.get(id)?.dshVersion ?? null,
      plugins: listProfilePluginsSafe(this.ctx.ports.home, id).map((item) => ({ name: item.name, version: item.version ?? null })),
    }));
  }

  write(plan: StoredPlan): void {
    atomicWrite(this.planPath(plan.id), `${JSON.stringify(plan)}\n`);
  }

  read(id: string): StoredPlan {
    if (typeof id !== "string" || !PLAN_ID_RE.test(id)) throw new WorkbenchMaintenanceError("workbench/invalid-input");
    const path = this.planPath(id);
    if (!existsSync(path)) throw new WorkbenchMaintenanceError("workbench/not-found");
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as StoredPlan;
      if (parsed.schemaVersion !== PLAN_SCHEMA || parsed.id !== id || !parsed.public || !parsed.command) {
        throw new WorkbenchMaintenanceError("workbench/invalid-input");
      }
      const commandKind = (parsed.command as { kind?: unknown }).kind;
      if (typeof commandKind === "string" && REMOVED_DISK_COMMANDS.has(commandKind)) {
        throw new WorkbenchMaintenanceError("workbench/unsupported");
      }
      if (!isPlanStatus(parsed.status)) throw new WorkbenchMaintenanceError("workbench/invalid-input");
      if (typeof parsed.createdAt !== "string" || !ISO_DATE_RE.test(parsed.createdAt)) {
        throw new WorkbenchMaintenanceError("workbench/invalid-input");
      }
      if (typeof parsed.expiresAt !== "string" || !ISO_DATE_RE.test(parsed.expiresAt)) {
        throw new WorkbenchMaintenanceError("workbench/invalid-input");
      }
      return parsed;
    } catch (error) {
      if (error instanceof WorkbenchMaintenanceError) throw error;
      throw this.ctx.fail(error, "readPlan", "workbench/invalid-input");
    }
  }

  assertIdentity(plan: StoredPlan): void {
    const observed = this.ctx.ports.observation();
    if (!plan.public.serviceEpoch || !plan.public.stateRevision) {
      throw new WorkbenchMaintenanceError("workbench/unsupported");
    }
    if (plan.public.serviceEpoch !== observed.serviceEpoch) {
      throw new WorkbenchMaintenanceError("workbench/stale");
    }
    if (plan.public.scope !== "space" && plan.public.stateRevision !== observed.expectedRevision) {
      throw new WorkbenchMaintenanceError("workbench/stale");
    }
  }

  assertFresh(plan: StoredPlan): void {
    if (typeof plan.expiresAt !== "string" || !ISO_DATE_RE.test(plan.expiresAt)) {
      throw new WorkbenchMaintenanceError("workbench/invalid-input");
    }
    const expires = Date.parse(plan.expiresAt);
    if (!Number.isFinite(expires)) throw new WorkbenchMaintenanceError("workbench/invalid-input");
    if (expires <= this.ctx.now().getTime()) throw new WorkbenchMaintenanceError("workbench/expired");
  }

  mark(plan: StoredPlan, status: PlanStatus): void {
    plan.status = status;
    const ts = this.ctx.now().toISOString();
    if (status === "running") plan.startedAt = ts;
    if (status === "succeeded" || status === "failed" || status === "cancelled") plan.finishedAt = ts;
    try { this.write(plan); }
    catch (error) {
      this.ctx.log("plan settlement persistence", error);
      throw new WorkbenchJobError("workbench/persist-failed");
    }
  }

  private planPath(id: string): string {
    return join(this.ctx.ports.home, WORKBENCH_CONTROL_DIR_NAME, WORKBENCH_PLANS_DIR_NAME, `${id}.json`);
  }
}
