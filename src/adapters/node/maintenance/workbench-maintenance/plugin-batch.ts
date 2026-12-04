import { join } from "node:path";
import { runBatch } from "../../../../shared/batch";
import { ControlPublicError, type ControlErrorCode } from "../../../../shared/control";
import { publicPendingBuildKeys } from "../../../../shared/plugin-source";
import { formatWorkbenchFailure, type WorkbenchJobResult, type WorkbenchJobStep } from "../../../../shared/workbench";
import { applyXpEmbedCompatibility, XP_PACKAGE_NAME, XP_SUPPORTED_VERSION } from "../../diagnostics/xp-compatibility";
import { installSpecFor, pendingBuildKeys, writeBuildPolicy } from "../../products/plugin-exact-source";
import { sanitizeJobText, WorkbenchJobAbortError, WorkbenchJobError, type WorkbenchJobContext, type WorkbenchJobErrorCode } from "../workbench-jobs";
import type { MaintenanceLivePluginInput } from "../workbench-maintenance-ports";
import type { MaintenanceContext } from "./context";
import type { PluginMutationJournalStore } from "./plugin-mutation-journal";
import type { MaintenancePluginSource } from "./plugin-source";
import { PendingPluginBuildsError, PluginBatchItemError, WorkbenchMaintenanceError } from "./errors";
import { verifyPluginReadback } from "./plugin-readback";
import type { PluginMutationExpected, ResolvedCommand } from "./types";

/**
 * Live-path refusals that are raised before any change can reach the child
 * (protected package, invalid input, missing entry, identity conflict) are
 * deterministic: the child never saw a mutation, so they map to ordinary job
 * error codes instead of `workbench/failed`, which would latch the Home
 * maintenance flag as an uncertain mutation. `control/unavailable` and
 * `control/failed` can hide an applied remote change and stay uncertain.
 */
const LIVE_REFUSAL_JOB_CODES: Partial<Record<ControlErrorCode, WorkbenchJobErrorCode>> = {
  "control/protected": "workbench/unsupported",
  "control/unsupported": "workbench/unsupported",
  "control/invalid-input": "workbench/invalid-input",
  "control/not-found": "workbench/not-found",
  "control/not-running": "workbench/conflict",
  "control/conflict": "workbench/conflict",
  "control/request-conflict": "workbench/conflict",
  "control/unregistered": "workbench/conflict",
  "control/plan-expired": "workbench/conflict",
  "control/plan-consumed": "workbench/conflict",
  "control/busy": "workbench/conflict",
  "control/read-only": "workbench/unavailable",
};

/**
 * Plugin batch operations: running workspaces apply live through their own
 * `pluginManager` without stopping; stopped/crashed workspaces mutate offline
 * with the mutation journal and read-back verification. `cleanup-manager`
 * remains stop-mutate-restart because the manager package is guarded.
 */
export class MaintenancePluginBatch {
  constructor(
    private readonly ctx: MaintenanceContext,
    private readonly source: MaintenancePluginSource,
    private readonly journal: PluginMutationJournalStore,
  ) {}

  async runPluginInstall(
    command: Extract<ResolvedCommand, { kind: "plugin.install" }>,
    ctx: WorkbenchJobContext,
    planId: string,
    markIrreversible: () => void,
  ): Promise<WorkbenchJobResult | void> {
    const { runningIds, offlineIds } = this.partitionPluginTargets(command.spaceIds);
    this.assertLiveCapable(runningIds);
    if (offlineIds.length > 0) {
      await this.mutateOfflinePlugins(
        offlineIds,
        ctx,
        planId,
        offlineIds.map((spaceId) => ({
          spaceId,
          action: "install",
          packageName: command.packageName,
          version: command.version,
        })),
        async () => {
          ctx.phase("download");
          ctx.message(`Downloading ${command.packageName}@${command.version}.`);
          const spec = await this.source.ensureExactNpmLibrary(command.catalogId, command.packageName, command.version);
          this.ctx.throwIfAborted(ctx);
          markIrreversible();
          ctx.cancellable(false);
          ctx.phase("install");
          ctx.message(`Installing ${command.packageName}@${command.version}.`);
          const batch = await runBatch(offlineIds, async (spaceId) => {
            await this.ctx.pluginAddImpl(this.ctx.ports.home, spaceId, spec);
            if (command.packageName === XP_PACKAGE_NAME && command.version === XP_SUPPORTED_VERSION) {
              applyXpEmbedCompatibility(this.ctx.ports.home, spaceId);
            }
          });
          if (batch.failed) {
            throw new PluginBatchItemError(
              batch.failed.error,
              batch.failed.item,
              command.packageName,
              "install",
            );
          }
        },
      );
    }
    if (runningIds.length === 0) return;
    return this.executeLivePlugins(
      command.spaceIds,
      runningIds,
      ctx,
      markIrreversible,
      command.packageName,
      "install",
      (spaceId) => ({
        kind: "install",
        spaceId,
        packageName: command.packageName,
        version: command.version,
      }),
    );
  }

  /**
   * Exact-source install: write the caller's allowBuilds verbatim (with the
   * deny-by-default stance), install the verbatim spec, then verify the
   * read-back against the pinned source. No catalog resolution or download
   * step happens for this kind.
   */
  async runPluginInstallSpec(
    command: Extract<ResolvedCommand, { kind: "plugin.install.spec" }>,
    ctx: WorkbenchJobContext,
    planId: string,
    markIrreversible: () => void,
  ): Promise<WorkbenchJobResult | void> {
    const plugin = command.plugin;
    const { runningIds, offlineIds } = this.partitionPluginTargets([command.spaceId]);
    this.assertLiveCapable(runningIds);
    if (offlineIds.length > 0) {
      await this.mutateOfflinePlugins(
        offlineIds,
        ctx,
        planId,
        [{
          spaceId: command.spaceId,
          action: "install",
          packageName: plugin.packageName,
          ...(plugin.kind === "npm" ? { version: plugin.version } : {}),
          plugin,
        }],
        async () => {
          markIrreversible();
          ctx.cancellable(false);
          ctx.phase("install");
          ctx.message(`Installing ${plugin.packageName}.`);
          writeBuildPolicy(join(this.ctx.ports.home, "profiles", command.spaceId), plugin.approvedBuilds);
          try {
            await this.ctx.pluginAddImpl(this.ctx.ports.home, command.spaceId, installSpecFor(plugin));
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            const pending = pendingBuildKeys(reason);
            if (pending.length) {
              const keys = publicPendingBuildKeys(pending);
              const summary = keys.length ? "Build scripts are awaiting approval." : "No approvable keys were reported.";
              throw new PendingPluginBuildsError(summary, keys, reason);
            }
            throw error;
          }
          if (plugin.kind === "npm" && plugin.packageName === XP_PACKAGE_NAME && plugin.version === XP_SUPPORTED_VERSION) {
            applyXpEmbedCompatibility(this.ctx.ports.home, command.spaceId);
          }
        },
      );
      return;
    }
    return this.executeLivePlugins(
      [command.spaceId],
      runningIds,
      ctx,
      markIrreversible,
      plugin.packageName,
      "install",
      (spaceId) => ({
        kind: "install.spec",
        spaceId,
        plugin,
      }),
    );
  }

  async runPluginRemove(
    command: Extract<ResolvedCommand, { kind: "plugin.remove" }>,
    ctx: WorkbenchJobContext,
    planId: string,
    markIrreversible: () => void,
  ): Promise<WorkbenchJobResult | void> {
    const { runningIds, offlineIds } = this.partitionPluginTargets([command.spaceId]);
    this.assertLiveCapable(runningIds);
    if (offlineIds.length > 0) {
      await this.mutateOfflinePlugins(
        offlineIds,
        ctx,
        planId,
        [{ spaceId: command.spaceId, action: "remove", packageName: command.packageName }],
        async () => {
          markIrreversible();
          ctx.cancellable(false);
          ctx.phase("remove");
          ctx.message(`Removing ${command.packageName}.`);
          await this.ctx.pluginRemoveImpl(this.ctx.ports.home, command.spaceId, command.packageName);
        },
      );
      return;
    }
    return this.executeLivePlugins(
      [command.spaceId],
      runningIds,
      ctx,
      markIrreversible,
      command.packageName,
      "remove",
      (spaceId) => ({
        kind: "remove",
        spaceId,
        packageName: command.packageName,
      }),
    );
  }

  async runPluginToggle(
    command: Extract<ResolvedCommand, { kind: "plugin.toggle" }>,
    ctx: WorkbenchJobContext,
    planId: string,
    markIrreversible: () => void,
  ): Promise<WorkbenchJobResult | void> {
    const { runningIds, offlineIds } = this.partitionPluginTargets([command.spaceId]);
    this.assertLiveCapable(runningIds);
    if (offlineIds.length > 0) {
      await this.mutateOfflinePlugins(
        offlineIds,
        ctx,
        planId,
        [
          {
            spaceId: command.spaceId,
            action: command.enabled ? "install" : "remove",
            packageName: command.packageName,
          },
        ],
        async () => {
          markIrreversible();
          ctx.cancellable(false);
          ctx.phase("toggle");
          ctx.message(`${command.enabled ? "Installing" : "Removing"} ${command.packageName}.`);
          await this.ctx.setSpacePluginImpl(
            this.ctx.ports.home,
            command.spaceId,
            command.pluginId,
            command.enabled,
            (name) => this.ctx.ports.statusOf(name) === "running",
          );
        },
      );
      return;
    }
    const installSpec = command.enabled
      ? this.source.resolveToggleLiveSpec(command.pluginId, command.packageName)
      : undefined;
    return this.executeLivePlugins(
      [command.spaceId],
      runningIds,
      ctx,
      markIrreversible,
      command.packageName,
      command.enabled ? "install" : "remove",
      (spaceId) => ({
        kind: "toggle",
        spaceId,
        pluginId: command.pluginId,
        packageName: command.packageName,
        enabled: command.enabled,
        ...(installSpec ? { installSpec } : {}),
      }),
    );
  }

  async runCleanupManager(
    command: Extract<ResolvedCommand, { kind: "plugin.cleanup-manager" }>,
    ctx: WorkbenchJobContext,
    planId: string,
    markIrreversible: () => void,
  ) {
    await this.mutatePlugins(
      [command.spaceId],
      ctx,
      planId,
      [{ spaceId: command.spaceId, action: "remove", packageName: command.packageName }],
      async () => {
        markIrreversible();
        ctx.cancellable(false);
        ctx.phase("cleanup");
        ctx.message(`Removing ${command.packageName}.`);
        await this.ctx.pluginRemoveImpl(this.ctx.ports.home, command.spaceId, command.packageName);
      },
    );
  }

  private async mutatePlugins(
    spaceIds: string[],
    ctx: WorkbenchJobContext,
    planId: string,
    expected: PluginMutationExpected[],
    mutate: () => Promise<void>,
  ) {
    const running = this.ctx.runningOf(spaceIds);
    ctx.phase("stop");
    ctx.cancellable(true);
    for (const spaceId of running) {
      this.ctx.throwIfAborted(ctx);
      await this.ctx.ports.stopSpace(spaceId);
    }
    if (ctx.signal.aborted) {
      await this.ctx.startRequired(running);
      throw new WorkbenchJobAbortError();
    }
    this.journal.write(planId, spaceIds, expected);
    try {
      await mutate();
      ctx.phase("verify");
      for (const row of expected) verifyPluginReadback(this.ctx.ports.home, row);
      this.journal.clear();
    } catch (error) {
      if (error instanceof WorkbenchJobAbortError && this.journal.targetsUnchanged(spaceIds)) {
        this.journal.clear();
        await this.ctx.startRequired(running);
        throw error;
      }
      const failedItem = error instanceof PluginBatchItemError ? error : undefined;
      const row = failedItem
        ? expected.find((item) => item.spaceId === failedItem.spaceId) ?? {
            spaceId: failedItem.spaceId,
            action: "install" as const,
            packageName: failedItem.packageName,
          }
        : expected[0];
      const reason = error instanceof Error ? error.message : String(error);
      const spaceScoped = this.journal.archive(reason);
      const stage = failedItem?.stage
        ?? (row?.action === "remove" ? "remove" : row?.action === "install" ? "install" : "plugin");
      const packageName = failedItem?.packageName ?? row?.packageName;
      const spaceId = failedItem?.spaceId ?? row?.spaceId;
      const message = formatWorkbenchFailure({
        spaceId,
        stage,
        packageName,
        pluginAttribution: packageName ? "known" : "unknown",
        reason,
        verb: "插件操作失败",
      });
      ctx.message(message);
      throw new WorkbenchJobError("workbench/failed", message, {
        spaceId,
        stage,
        packageName,
        pluginAttribution: packageName ? "known" : "unknown",
      }, { spaceScoped });
    }
    await this.ctx.startRequired(running);
  }

  private partitionPluginTargets(spaceIds: string[]): { runningIds: string[]; offlineIds: string[] } {
    this.ctx.assertPluginTargetsReady(spaceIds);
    const runningIds: string[] = [];
    const offlineIds: string[] = [];
    for (const id of spaceIds) {
      const status = this.ctx.ports.statusOf(id);
      if (status === "running") runningIds.push(id);
      else offlineIds.push(id);
    }
    return { runningIds, offlineIds };
  }

  private assertLiveCapable(runningIds: string[]): void {
    if (runningIds.length > 0 && !this.ctx.ports.pluginLive) {
      throw new WorkbenchJobError(
        "workbench/unavailable",
        "The running workspace plugin manager surface is unavailable; running workspaces were not stopped.",
      );
    }
  }

  private async executeLivePlugins(
    allSpaceIds: string[],
    runningIds: string[],
    ctx: WorkbenchJobContext,
    markIrreversible: () => void,
    packageName: string,
    stage: "install" | "remove",
    buildInput: (spaceId: string) => MaintenanceLivePluginInput,
  ): Promise<WorkbenchJobResult> {
    this.ctx.throwIfAborted(ctx);
    markIrreversible();
    ctx.cancellable(false);
    const restartRequiredSpaceIds: string[] = [];
    const steps: WorkbenchJobStep[] = allSpaceIds.map(spaceId => ({
      step: stage,
      status: runningIds.includes(spaceId) ? "not-run" : "done",
      packageName,
      detail: spaceId,
    }));
    const publish = () => ctx.result({
      ...(allSpaceIds.length === 1 ? { spaceId: allSpaceIds[0] } : {}),
      steps: steps.map(step => ({ ...step })),
      ...(restartRequiredSpaceIds.length ? { restartRequiredSpaceIds: [...restartRequiredSpaceIds] } : {}),
    });
    publish();
    for (const spaceId of runningIds) {
      const step = steps[allSpaceIds.indexOf(spaceId)]!;
      let writeDispatched = false;
      try {
        if (this.ctx.ports.statusOf(spaceId) !== "running") {
          throw new WorkbenchMaintenanceError(
            "workbench/conflict",
            `The workspace ${spaceId} changed state before the live plugin operation ran.`,
          );
        }
        const res = await this.ctx.ports.pluginLive!(buildInput(spaceId), ctx, {
          onWriteDispatched: () => {
            writeDispatched = true;
          },
        });
        step.status = "done";
        step.detail = `${spaceId}; application=${res.application}`;
        if (res.application === "restart-required") {
          restartRequiredSpaceIds.push(spaceId);
        }
        publish();
      } catch (error) {
        step.status = "failed";
        publish();
        if (error instanceof WorkbenchJobAbortError || error instanceof WorkbenchJobError || error instanceof WorkbenchMaintenanceError) {
          throw error;
        }
        const reason = error instanceof Error ? error.message : String(error);
        const message = formatWorkbenchFailure({
          spaceId,
          stage,
          packageName,
          pluginAttribution: "known",
          reason,
          verb: "插件操作失败",
        });
        ctx.message(message);
        // Unconfirmed settlement or readback after dispatch still latches Home maintenance.
        const pendingBuilds = error instanceof PendingPluginBuildsError ? error.pendingBuilds : undefined;
        const errorCode = !writeDispatched && error instanceof ControlPublicError
          ? LIVE_REFUSAL_JOB_CODES[error.code] ?? "workbench/failed"
          : "workbench/failed";
        throw new WorkbenchJobError(
          errorCode,
          message,
          {
            spaceId,
            stage,
            packageName,
            pluginAttribution: "known",
            ...(pendingBuilds ? { pendingBuilds } : {}),
          },
          { spaceScoped: pendingBuilds !== undefined },
        );
      }
    }
    const pluginApplication = restartRequiredSpaceIds.length > 0 ? "restart-required" : "applied";
    return {
      ...(allSpaceIds.length === 1 ? { spaceId: allSpaceIds[0] } : {}),
      pluginApplication,
      ...(restartRequiredSpaceIds.length > 0 ? { restartRequiredSpaceIds } : {}),
      ...(steps.length > 0 ? { steps } : {}),
    };
  }

  private async mutateOfflinePlugins(
    offlineIds: string[],
    ctx: WorkbenchJobContext,
    planId: string,
    expected: PluginMutationExpected[],
    mutate: () => Promise<void>,
  ): Promise<void> {
    this.ctx.throwIfAborted(ctx);
    this.journal.write(planId, offlineIds, expected);
    try {
      await mutate();
      ctx.phase("verify");
      for (const row of expected) verifyPluginReadback(this.ctx.ports.home, row);
      this.journal.clear();
    } catch (error) {
      if (error instanceof WorkbenchJobAbortError && this.journal.targetsUnchanged(offlineIds)) {
        this.journal.clear();
        throw error;
      }
      const failedItem = error instanceof PluginBatchItemError ? error : undefined;
      const row = failedItem
        ? expected.find((item) => item.spaceId === failedItem.spaceId) ?? {
            spaceId: failedItem.spaceId,
            action: "install" as const,
            packageName: failedItem.packageName,
          }
        : expected[0];
      const reason = error instanceof Error ? error.message : String(error);
      const pending = error instanceof PendingPluginBuildsError ? error : undefined;
      const stage = failedItem?.stage
        ?? (row?.action === "remove" ? "remove" : row?.action === "install" ? "install" : "plugin");
      const packageName = failedItem?.packageName ?? row?.packageName;
      const spaceId = failedItem?.spaceId ?? row?.spaceId;
      const formatFailure = (reason: string) => formatWorkbenchFailure({
        spaceId,
        stage,
        packageName,
        pluginAttribution: packageName ? "known" : "unknown",
        reason,
        verb: "插件操作失败",
      });
      let failureReason = reason;
      let message = formatFailure(reason);
      if (pending?.detail) {
        const detail = sanitizeJobText(pending.detail, Infinity);
        const remaining = 500 - message.length - 1;
        if (detail && remaining > 0) {
          const tail = detail.length <= remaining ? detail : `…${detail.slice(detail.length - remaining + 1)}`;
          failureReason = `${reason}\n${tail}`;
          message = formatFailure(failureReason);
        }
      }
      const spaceScoped = this.journal.archive(failureReason);
      ctx.message(message);
      throw new WorkbenchJobError("workbench/failed", message, {
        spaceId,
        stage,
        packageName,
        pluginAttribution: "known",
        ...(pending ? { pendingBuilds: pending.pendingBuilds } : {}),
      }, { spaceScoped });
    }
  }
}
