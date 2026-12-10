/**
 * The command dispatch of the workbench client.
 *
 * This part turns a user action into a workbench command: create, rename,
 * reorder and settings flows.
 */

import type { WorkbenchHomeSettings } from "../../../../../../src/shared/workbench-product";
import { localizeError } from "../../i18n";
import { validateWorkbenchIcon } from "../../icons";
import { NAME_RE, RESERVED } from "../constants";
import { workbenchRequestOrigin } from "../origin";
import type { WorkbenchContext, WorkbenchParts } from "../context";

export class Commands {
  constructor(private readonly ctx: WorkbenchContext, private readonly parts: WorkbenchParts) {}

  createSpace = (input: { name: string; displayName?: string; icon?: string; modelSource?: 'main'|'local'; base?: 'web'; baseVersion?: string; startAfterCreate?: boolean }): void => {
    const name = input.name.trim().toLowerCase();
    const origin = this.ctx.ui.overlay?.type === "create" ? "create" : null;
    if (!NAME_RE.test(name)) {
      this.ctx.patch({ commandError: this.ctx.msg("app.nameInvalid"), requestOrigin: origin });
      return;
    }
    if (RESERVED.has(name)) {
      this.ctx.patch({ commandError: this.ctx.msg("app.nameReserved"), requestOrigin: origin });
      return;
    }
    const icon = validateWorkbenchIcon(input.icon);
    if (!icon.ok) {
      this.ctx.patch({ commandError: this.ctx.msg(icon.reason === "too-large" ? "app.iconTooLarge" : "app.iconInvalid"), requestOrigin: origin });
      return;
    }
    const restore = this.parts.overlays.restoreOverlay();
    void this.parts.requests.submit(
      {
        kind: "space.create",
        input: {
          name,
          ...(input.baseVersion === undefined ? {} : { base: input.base ?? "web", baseVersion: input.baseVersion }),
          displayName: input.displayName?.trim() || undefined,
          icon: icon.icon || undefined,
          ...(input.modelSource === undefined ? {} : { modelSource: input.modelSource }),
        },
      },
      {
        origin,
        autoEnter: input.startAfterCreate !== false,
        onJob: (job) => {
          if (job.status === "failed") {
            this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, job.error ?? { code: "workbench/failed" }) });
            return;
          }
          this.ctx.patch({ overlay: this.ctx.ui.overlay?.type === "create" ? restore : this.ctx.ui.overlay });
        },
      },
    );
  };

  updateSpace = (spaceId: string, patch: { displayName?: string; icon?: string; startWithDesktop?: boolean }): void => {
    if (patch.icon !== undefined) {
      const icon = validateWorkbenchIcon(patch.icon);
      if (!icon.ok) {
        this.ctx.patch({ commandError: this.ctx.msg(icon.reason === "too-large" ? "app.iconTooLarge" : "app.iconInvalid"), requestOrigin: this.parts.requests.updateOrigin(spaceId) });
        return;
      }
      patch = { ...patch, icon: icon.icon };
    }
    const dialog = this.ctx.ui.overlay?.type === "rename" || this.ctx.ui.overlay?.type === "icon" ? this.ctx.ui.overlay.type : null;
    const restore = this.parts.overlays.restoreOverlay();
    void this.parts.requests.submit({ kind: "space.update", spaceId, ...patch }, {
      origin: this.parts.requests.updateOrigin(spaceId),
      onJob: (job) => {
        if (job.status === "failed") {
          this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, job.error ?? { code: "workbench/failed" }) });
          return;
        }
        if (dialog && this.ctx.ui.overlay?.type === dialog) this.ctx.patch({ overlay: restore });
      },
    });
  };

  moveSpace = (spaceId: string, direction: -1 | 1): void => {
    const ids = this.parts.navigation.workspaceIds();
    const index = ids.indexOf(spaceId);
    const next = index + direction;
    if (index < 0 || next < 0 || next >= ids.length) return;
    const copy = [...ids];
    const [item] = copy.splice(index, 1);
    copy.splice(next, 0, item);
    const managerId = this.ctx.ui.state?.managerId;
    const spaceIds = managerId && !copy.includes(managerId) ? [managerId, ...copy] : copy;
    void this.parts.requests.submit({ kind: "space.reorder", spaceIds }, { origin: workbenchRequestOrigin(this.ctx.ui, { kind: "space.reorder" }) });
  };

  setHomeSettings = (patch: Partial<WorkbenchHomeSettings>): void => {
    const draft = this.ctx.ui.settingsDraft;
    if (!draft) return;
    const saved = draft.saved ?? draft.settings;
    const settings = { ...draft.settings, ...patch };
    const dirty =
      settings.portStart !== saved.portStart ||
      settings.portEnd !== saved.portEnd ||
      settings.packageSource !== saved.packageSource ||
      settings.catalogUrl !== saved.catalogUrl ||
      settings.restoreRunningSpacesOnLaunch !== saved.restoreRunningSpacesOnLaunch;
    this.ctx.patch({ settingsDraft: { settings, saved, observation: draft.observation, dirty } });
  };

  saveHomeSettings = (): void => {
    const draft = this.ctx.ui.settingsDraft;
    if (!draft || !draft.dirty) return;
    this.ctx.submittedSettingsJson = JSON.stringify(draft.settings);
    void this.parts.requests.submit({ kind: "settings.update", settings: draft.settings }, { context: draft.observation });
  };
}
