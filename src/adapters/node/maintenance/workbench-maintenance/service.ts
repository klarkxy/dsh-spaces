import { matchesPluginQuery } from "../../../../shared/plugin";
import { isExactRuntimeVersion } from "../../../../shared/runtime";
import type {
  WorkbenchBackup,
  WorkbenchPlan,
  WorkbenchPlanRequest,
  WorkbenchPlugin,
  WorkbenchRuntime,
} from "../../../../shared/workbench";
import { readPluginLibrary } from "../../products/plugin-library";
import { WorkbenchJobAbortError, type WorkbenchJobContext, type WorkbenchJobResult } from "../workbench-jobs";
import type { WorkbenchMaintenancePorts } from "../workbench-maintenance-ports";
import { MaintenanceContext } from "./context";
import { HANDOFF_KINDS } from "./constants";
import { uncertainMaintenance, WorkbenchMaintenanceError } from "./errors";
import { MaintenancePlanBuilder } from "./plans";
import { MaintenancePlanStore } from "./plan-store";
import { MaintenancePluginBatch } from "./plugin-batch";
import { PluginMutationJournalStore } from "./plugin-mutation-journal";
import { MaintenancePluginSource } from "./plugin-source";
import { MaintenanceRuntime } from "./runtime";
import { publicBackup, publicPlugin } from "./projections";
import type { StoredPlan, WorkbenchMaintenanceOptions } from "./types";
import { isGuardedPackage, isNpmPackageId, parsePlanRequest, requestFromCommand } from "./validation";
import { unique } from "./util";

/**
 * Maintenance application service. Supervisor runtime supplies ports; this
 * module does not create a ProcessManager, HomeLease, or job engine.
 */
export class WorkbenchMaintenance {
  private readonly ctx: MaintenanceContext;
  private readonly planStore: MaintenancePlanStore;
  private readonly source: MaintenancePluginSource;
  private readonly journal: PluginMutationJournalStore;
  private readonly batch: MaintenancePluginBatch;
  private readonly runtime: MaintenanceRuntime;
  private readonly builder: MaintenancePlanBuilder;
  private readonly admittedPlans = new Set<string>();

  constructor(ports: WorkbenchMaintenancePorts, options: WorkbenchMaintenanceOptions = {}) {
    this.ctx = new MaintenanceContext(ports, options);
    this.planStore = new MaintenancePlanStore(this.ctx);
    this.source = new MaintenancePluginSource(this.ctx);
    this.journal = new PluginMutationJournalStore(this.ctx);
    this.batch = new MaintenancePluginBatch(this.ctx, this.source, this.journal);
    this.runtime = new MaintenanceRuntime(this.ctx, this.planStore);
    this.builder = new MaintenancePlanBuilder(this.ctx, this.planStore, this.source, this.runtime);
  }

  async preview(request: WorkbenchPlanRequest): Promise<WorkbenchPlan> {
    this.assertWritable();
    try {
      return await this.ctx.ports.lock.run("workbench.preview", async () => {
        const parsed = parsePlanRequest(request);
        if (HANDOFF_KINDS.has(parsed.kind)) {
          throw new WorkbenchMaintenanceError("workbench/runtime-handoff");
        }
        const built = await this.builder.buildPlan(parsed);
        this.planStore.write(built);
        return {
          ...built.public,
          affectedSpaceIds: [...built.public.affectedSpaceIds],
          runningSpaceIds: [...built.public.runningSpaceIds],
          changes: [...built.public.changes],
        };
      });
    } catch (error) {
      throw this.ctx.fail(error, "preview");
    }
  }

  async execute(planId: string, ctx: WorkbenchJobContext): Promise<WorkbenchJobResult | void> {
    this.assertWritable();
    try {
      return await this.ctx.ports.lock.run("workbench.execute", () => this.executeLocked(planId, ctx));
    } catch (error) {
      throw this.ctx.fail(error, "execute");
    }
  }

  admitPlan(planId: string): { scope: WorkbenchPlan["scope"]; affectedSpaceIds: string[] } {
    this.assertWritable();
    try {
      const stored = this.planStore.read(planId);
      if (stored.status !== "previewed") throw new WorkbenchMaintenanceError("workbench/conflict");
      this.planStore.assertIdentity(stored);
      this.planStore.assertFresh(stored);
      this.admittedPlans.add(planId);
      const affectedSpaceIds = stored.public.scope === "space"
        ? [...stored.public.affectedSpaceIds]
        : [];
      return { scope: stored.public.scope, affectedSpaceIds };
    } catch (error) {
      throw this.ctx.fail(error, "admitPlan");
    }
  }

  async plugins(query: string): Promise<WorkbenchPlugin[]> {
    if (typeof query !== "string" || query.length > 80) {
      throw new WorkbenchMaintenanceError("workbench/invalid-input");
    }
    const catalog = this.source.catalogEntries();
    const library = readPluginLibrary(this.ctx.ports.home);
    const installed = this.source.installedBySpace();
    const rows = new Map<string, WorkbenchPlugin>();

    const put = (row: WorkbenchPlugin) => {
      const key = row.packageName.toLowerCase();
      const existing = rows.get(key);
      if (!existing) {
        rows.set(key, row);
        return;
      }
      const installedIn = unique([...existing.installedIn, ...row.installedIn]);
      rows.set(key, {
        ...existing,
        title: existing.title || row.title,
        description: existing.description || row.description,
        version: existing.version ?? row.version,
        installedIn,
        protected: existing.protected || row.protected,
      });
    };

    for (const entry of catalog) {
      put(this.source.pluginFromCatalog(entry, installed));
    }
    for (const entry of library) {
      put(this.source.pluginFromLibrary(entry, installed));
    }
    for (const [spaceId, list] of Object.entries(installed)) {
      for (const item of list) {
        put({
          id: item.name,
          title: item.name,
          packageName: item.name,
          description: "",
          version: item.version ?? null,
          installedIn: [spaceId],
          protected: item.protected || isGuardedPackage(item.name),
        });
      }
    }

    const q = query.trim();
    let list = [...rows.values()];
    if (q) {
      list = list.filter((row) =>
        matchesPluginQuery(
          {
            id: row.id,
            repo: row.packageName,
            owner: row.packageName,
            packageName: row.packageName,
            description: row.description,
            tags: [],
          },
          q,
        ) || row.packageName.toLowerCase() === q.toLowerCase() || row.id.toLowerCase() === q.toLowerCase(),
      );
    }
    if (q && list.length === 0 && isNpmPackageId(q)) {
      const remote = await this.source.lookupNpmPackage(q);
      if (remote) list = [remote];
    }
    list.sort((a, b) => a.title.localeCompare(b.title) || a.packageName.localeCompare(b.packageName));
    return list.map(publicPlugin);
  }

  async runtimes(): Promise<WorkbenchRuntime[]> {
    let installed: Array<{ version: string }> = [];
    try {
      const inventory = this.ctx.ports.runtimes.inventory();
      installed = inventory.installed.filter((row) => isExactRuntimeVersion(row.version));
    } catch (error) {
      throw this.ctx.fail(error, "runtimes.inventory");
    }
    const versions = new Set(installed.map((row) => row.version));
    try {
      const catalog = await this.ctx.ports.runtimes.catalog();
      for (const row of catalog.versions) {
        if (isExactRuntimeVersion(row.version)) versions.add(row.version);
      }
    } catch (error) {
      this.ctx.log("runtimes.catalog", error);
    }
    const installedSet = new Set(installed.map((row) => row.version));
    const host = this.ctx.ports.hostRuntime()?.version;
    const pinned = new Map<string, string[]>();
    for (const row of this.ctx.ports.registry.scan()) {
      if (!row.meta.dshVersion) continue;
      const list = pinned.get(row.meta.dshVersion) ?? [];
      list.push(row.name);
      pinned.set(row.meta.dshVersion, list);
    }
    return [...versions]
      .sort((a, b) => a.localeCompare(b))
      .map((version) => {
        const pinnedBy = (pinned.get(version) ?? []).sort();
        return {
          version,
          installed: installedSet.has(version),
          host: host === version,
          pinnedBy,
          removable: installedSet.has(version) && host !== version && pinnedBy.length === 0,
          compatible: this.ctx.ports.isCompatibleRuntime(version),
        };
      });
  }

  async backups(spaceId: string): Promise<WorkbenchBackup[]> {
    this.ctx.targetSpace(spaceId, true);
    try {
      return this.ctx.ports.diagnostics.get(spaceId).backups.map(publicBackup);
    } catch (error) {
      throw this.ctx.fail(error, "diagnostics.get", "workbench/not-found");
    }
  }

  private async executeLocked(planId: string, ctx: WorkbenchJobContext): Promise<WorkbenchJobResult | void> {
    const wasAdmitted = this.admittedPlans.delete(planId);
    const stored = this.planStore.read(planId);
    if (stored.status !== "previewed") throw new WorkbenchMaintenanceError("workbench/conflict");
    this.planStore.assertIdentity(stored);
    if (!wasAdmitted) this.planStore.assertFresh(stored);
    const rebuilt = await this.builder.buildPlan(requestFromCommand(stored.command));
    if (rebuilt.fingerprint !== stored.fingerprint) {
      throw new WorkbenchMaintenanceError("workbench/stale");
    }
    ctx.phase("prepare");
    ctx.message(stored.public.title);
    ctx.cancellable(true);
    this.ctx.throwIfAborted(ctx);
    this.planStore.mark(stored, "running");
    let irreversible = false;
    try {
      const withIrreversible = async <T>(work: () => Promise<T>): Promise<T> => {
        irreversible = true;
        ctx.cancellable(false);
        return work();
      };
      switch (stored.command.kind) {
        case "plugin.install": {
          const command = stored.command;
          return await this.finishPlan(stored, () => this.batch.runPluginInstall(command, ctx, stored.id, () => {
            irreversible = true;
          }));
        }
        case "plugin.install.spec": {
          const command = stored.command;
          return await this.finishPlan(stored, () => this.batch.runPluginInstallSpec(command, ctx, stored.id, () => {
            irreversible = true;
          }));
        }
        case "plugin.remove": {
          const command = stored.command;
          return await this.finishPlan(stored, () => this.batch.runPluginRemove(command, ctx, stored.id, () => {
            irreversible = true;
          }));
        }
        case "plugin.toggle": {
          const command = stored.command;
          return await this.finishPlan(stored, () => this.batch.runPluginToggle(command, ctx, stored.id, () => {
            irreversible = true;
          }));
        }
        case "plugin.cleanup-manager":
          await this.batch.runCleanupManager(stored.command, ctx, stored.id, () => {
            irreversible = true;
          });
          this.planStore.mark(stored, "succeeded");
          return;
        case "space.runtime.set": {
          const command = stored.command;
          return await this.finishPlan(stored, () =>
            withIrreversible(() => this.runtime.runSpaceRuntimeSet(command, ctx)),
          );
        }
        case "runtime.remove": {
          const version = stored.command.version;
          return await this.finishPlan(stored, () => withIrreversible(() => this.runtime.runRuntimeRemove(version, ctx)));
        }
      }
    } catch (error) {
      if (uncertainMaintenance(error)) {
        this.ctx.ports.setMaintenance(true);
      } else if (error instanceof WorkbenchJobAbortError && !irreversible) {
        this.planStore.mark(stored, "cancelled");
      } else {
        this.planStore.mark(stored, "failed");
      }
      throw this.ctx.fail(error, "execute");
    }
  }

  private async finishPlan<T>(stored: StoredPlan, work: () => Promise<T>): Promise<T> {
    const result = await work();
    this.planStore.mark(stored, "succeeded");
    return result;
  }

  private assertWritable(): void {
    try {
      this.ctx.ports.assertWritable();
    } catch (error) {
      throw this.ctx.fail(error, "assertWritable", "workbench/forbidden");
    }
  }
}
