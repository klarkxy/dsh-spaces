import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "../../atomic";
import { archivePluginMutationEvidence, inspectPluginMutationEvidence } from "../../home/control-residue";
import { WORKBENCH_CONTROL_DIR_NAME } from "../workbench-jobs";
import {
  PROFILE_FILE_NAMES,
  WORKBENCH_PLUGIN_MUTATION_FILE,
  WORKBENCH_PLUGIN_MUTATION_FILES_DIR,
} from "./constants";
import { WorkbenchMaintenanceError } from "./errors";
import type { PluginMutationExpected, PluginMutationJournal } from "./types";
import type { MaintenanceContext } from "./context";

/**
 * Offline plugin-mutation evidence: preparation copies, open journal, and
 * space-scoped archival after a failure.
 */
export class PluginMutationJournalStore {
  constructor(private readonly ctx: MaintenanceContext) {}

  write(planId: string, spaceIds: string[], expected: PluginMutationExpected[]): void {
    if (this.read().status !== "none") {
      throw new WorkbenchMaintenanceError("workbench/conflict");
    }
    const filesRoot = this.pluginMutationFilesDir();
    for (const spaceId of spaceIds) this.copyProfileEvidence(spaceId, join(filesRoot, spaceId));
    const journal: PluginMutationJournal = {
      schemaVersion: 1,
      phase: "prepared",
      planId,
      spaceIds,
      expected,
      startedAt: this.ctx.now().toISOString(),
    };
    atomicWrite(this.pluginMutationPath(), `${JSON.stringify(journal, null, 2)}\n`);
  }

  /** True only when the evidence moved into failures/ and the fault can stay space-scoped. */
  archive(reason: string): boolean {
    const inspected = inspectPluginMutationEvidence(this.ctx.ports.home);
    if (inspected.kind !== "record") return false;
    try {
      archivePluginMutationEvidence(this.ctx.ports.home, inspected.record, reason, this.ctx.now);
      return true;
    } catch (error) {
      this.ctx.log("archivePluginMutation", error);
      return false;
    }
  }

  clear(): void {
    const path = this.pluginMutationPath();
    if (existsSync(path)) rmSync(path, { force: true });
    const files = this.pluginMutationFilesDir();
    if (existsSync(files)) rmSync(files, { recursive: true, force: true });
  }

  private read(): { status: "none" | "open" | "unreadable"; planId?: string } {
    const path = this.pluginMutationPath();
    if (!existsSync(path)) return { status: "none" };
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as PluginMutationJournal;
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.spaceIds)) return { status: "unreadable" };
      if (parsed.phase === "prepared" || parsed.phase === "mutating" || parsed.phase === "failed") {
        return {
          status: "open",
          planId: typeof parsed.planId === "string" && parsed.planId.trim() ? parsed.planId : undefined,
        };
      }
      return { status: "unreadable" };
    } catch {
      return { status: "unreadable" };
    }
  }

  targetsUnchanged(spaceIds: string[]): boolean {
    const root = this.pluginMutationFilesDir();
    for (const spaceId of spaceIds) {
      const liveDir = join(this.ctx.ports.home, "profiles", spaceId);
      const evidenceDir = join(root, spaceId);
      for (const name of PROFILE_FILE_NAMES) {
        const live = join(liveDir, name);
        const evidence = join(evidenceDir, name);
        const liveExists = existsSync(live);
        const evidenceExists = existsSync(evidence);
        if (liveExists !== evidenceExists) return false;
        if (liveExists && readFileSync(live, "utf8") !== readFileSync(evidence, "utf8")) return false;
      }
    }
    return true;
  }

  private copyProfileEvidence(spaceId: string, destDir: string): void {
    const srcDir = join(this.ctx.ports.home, "profiles", spaceId);
    mkdirSync(destDir, { recursive: true });
    for (const name of PROFILE_FILE_NAMES) {
      const src = join(srcDir, name);
      if (!existsSync(src)) continue;
      copyFileSync(src, join(destDir, name));
    }
  }

  private pluginMutationPath(): string {
    return join(this.ctx.ports.home, WORKBENCH_CONTROL_DIR_NAME, WORKBENCH_PLUGIN_MUTATION_FILE);
  }

  private pluginMutationFilesDir(): string {
    return join(this.ctx.ports.home, WORKBENCH_CONTROL_DIR_NAME, WORKBENCH_PLUGIN_MUTATION_FILES_DIR);
  }
}
