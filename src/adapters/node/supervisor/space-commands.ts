import type { SpaceBaseCreation } from './base-creation';
import type { WorkbenchCommand, WorkbenchJob } from "../../../shared/workbench";
import type { HomeOperationLock } from "../home/home-operation-lock";
import type { ModelSyncSummary } from "../llm/main-model-sync";
import type { WorkbenchJobContext } from "../maintenance/workbench-jobs";
import type { ProfileRegistry } from "../profile/profile-registry";
import type { NodeSpacesService } from "../products/spaces-service";
import { WorkbenchPublicError } from "./errors";
import { parseIcon, parseSpaceUserName } from "./input";
import { provisionSpace } from "./space-provisioner";
import type { SpacesComponent } from "../payload/dev-checkout";
import type { BoundCli, WorkbenchSupervisorOptions } from "./types";

export interface SupervisorSpaceCommandsHost {
  home: string;
  bases: SpaceBaseCreation;
  lock: HomeOperationLock;
  registry: ProfileRegistry;
  options: WorkbenchSupervisorOptions;
  cli: () => BoundCli | null;
  spaces: () => NodeSpacesService | undefined;
  requireSpace: (spaceId: string) => string;
  protectSpecial: (id: string, options: { allowManager: boolean }) => void;
  ensureViewBridge: (profileId: string) => Promise<void>;
  /** Verified main profile of this epoch; throws when the main space is not connected. */
  mainProfile: () => string;
  /** One copy of the main space's models into the (not yet started) space. */
  syncMainModels: (spaceId: string) => Promise<ModelSyncSummary>;
  hasComponent: (component: SpacesComponent) => boolean;
}

/**
 * Space create/update/reorder commands. The registry is the single writer for
 * space metadata; every mutation runs inside the Home operation lock.
 */
export class SupervisorSpaceCommands {
  constructor(private readonly host: SupervisorSpaceCommandsHost) {}

  async createSpace(
    input: { name: string; displayName?: string; icon?: string; modelSource?: 'main'|'local'; baseVersion?: string },
    ctx: WorkbenchJobContext,
  ): Promise<WorkbenchJob["result"]> {
    const name = parseSpaceUserName(input.name);
    const modelSource = input.modelSource ?? 'main';
    const icon = input.icon === undefined ? undefined : parseIcon(input.icon);
    ctx.phase("prepare");
    ctx.cancellable(false);
    const base = 'web' as const;
    // Component availability is checked before any space exists so a missing
    // component source fails during prepare instead of leaving a registered,
    // partially built profile. In a linked checkout an unusable component
    // directory is a named failure, not "component absent".
    this.host.hasComponent('view-bridge');
    // Following the main space needs its verified identity; refuse before any space exists.
    if (modelSource === 'main') this.host.mainProfile();
    return this.host.lock.run("space.create", async () => {
      let installing = false;
      const spaces = this.host.spaces();
      if (!spaces) throw new WorkbenchPublicError("workbench/unavailable");
      return provisionSpace(
        { name, displayName: input.displayName, icon, base, baseVersion: input.baseVersion, modelSource },
        {
          prepare: (selectedBase, baseVersion, onInstall) => this.host.bases.prepare(selectedBase, baseVersion, (version) => {
            installing = true;
            ctx.phase("install");
            ctx.message(`DSH ${version}`);
            onInstall?.(version);
          }),
          create: (createInput, recipe) => spaces.create(createInput, recipe),
          updateIcon: (spaceId, value) => { this.host.registry.updateMeta(spaceId, { icon: value }); },
          ensureViewBridge: (spaceId) => this.host.ensureViewBridge(spaceId),
          syncMainModels: (spaceId) => this.host.syncMainModels(spaceId),
          onPhase: (phase) => {
            if (phase !== "view-bridge") ctx.phase(phase);
            if (phase === "create" && installing) ctx.message("");
          },
        },
      );
    });
  }

  async updateSpace(
    command: Extract<WorkbenchCommand, { kind: "space.update" }>,
    ctx: WorkbenchJobContext,
  ): Promise<void> {
    ctx.phase("update");
    const id = this.host.requireSpace(command.spaceId);
    this.host.protectSpecial(id, { allowManager: true });
    await this.host.lock.run("space.update", async () => {
      const patch: { displayName?: string; icon?: string; startWithDesktop?: boolean } = {};
      if (command.displayName !== undefined) patch.displayName = command.displayName;
      if (command.icon !== undefined) patch.icon = parseIcon(command.icon);
      if (command.startWithDesktop !== undefined) patch.startWithDesktop = command.startWithDesktop;
      this.host.registry.updateMeta(id, patch);
    });
  }

  async reorderSpaces(spaceIds: string[], ctx: WorkbenchJobContext): Promise<void> {
    ctx.phase("reorder");
    for (const id of spaceIds) this.host.requireSpace(id);
    await this.host.lock.run("space.reorder", async () => {
      this.host.registry.reorder(spaceIds);
    });
  }
}
