/**
 * The command dispatch of the workbench client.
 *
 * This part turns a user action into a workbench command: the create, rename,
 * reorder, template, share and import flows. The code moves unchanged from
 * `workbench/store.ts`.
 */

import type { WorkbenchPlanRequest } from "../../../../../../src/shared/workbench";
import { MAX_WORKBENCH_SHARE_BASE64, type WorkbenchHomeSettings } from "../../../../../../src/shared/workbench-product";
import { localizeError } from "../../i18n";
import { validateWorkbenchIcon } from "../../icons";
import { NAME_RE, RESERVED } from "../constants";
import { wrongProduct } from "../errors";
import { workbenchRequestOrigin } from "../origin";
import type { WorkbenchContext, WorkbenchParts } from "../context";

export class Commands {
  constructor(private readonly ctx: WorkbenchContext, private readonly parts: WorkbenchParts) {}

  createSpace = (input: { name: string; displayName?: string; icon?: string; modelSource?: 'main'|'local'; base?: 'web'; baseVersion?: string; startAfterCreate?: boolean }): void => {
    const name = input.name.trim().toLowerCase();
    // The create dialog owns the failure of its own form.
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
        // The dialog closes when the request is accepted. A failed job keeps it
        // open with the reason next to the form.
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
      // Like the create dialog, the rename and icon dialogs close only once the
      // request is accepted; a failure keeps them open with the reason inside.
      // The detail page stays open either way.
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

  refreshCatalog = (): void => {
    const url = this.ctx.ui.settingsDraft?.settings.catalogUrl?.trim();
    void this.parts.requests.submit({ kind: "catalog.refresh", ...(url ? { url } : {}) }, { origin: workbenchRequestOrigin(this.ctx.ui, { kind: "catalog.refresh" }) });
  };

  downloadPlugin = (): void => {
    const catalogId = this.ctx.ui.pluginCatalogId.trim();
    const spec = this.ctx.ui.pluginSpec.trim();
    const version = this.ctx.ui.pluginVersion.trim();
    if (!catalogId && !spec) {
      this.ctx.patch({ commandError: this.ctx.msg("plugins.needDownload") });
      return;
    }
    void this.parts.requests.submit(
      {
        kind: "plugin.download",
        ...(catalogId ? { catalogId } : {}),
        ...(spec ? { spec } : {}),
        ...(version ? { version } : {}),
      },
      { origin: workbenchRequestOrigin(this.ctx.ui, { kind: "plugin.download" }) },
    );
  };

  removeLibraryItem = (libraryId: string): void => {
    void this.parts.requests.submit({ kind: "plugin.library.remove", libraryId }, { origin: workbenchRequestOrigin(this.ctx.ui, { kind: "plugin.library.remove" }) });
  };

  previewInstallSelected = (spaceId?: string): void => {
    const target = spaceId ?? this.ctx.ui.pluginSpaceId;
    const { pluginCatalogId, pluginVersion } = this.ctx.ui;
    const request: WorkbenchPlanRequest = {
      kind: "plugin.install",
      spaceIds: [target ?? ""],
      catalogId: pluginCatalogId,
      version: pluginVersion,
    };
    if (!target || !pluginCatalogId || !pluginVersion) {
      this.ctx.patch({ planError: this.ctx.msg("plugins.needExact"), pendingPlan: null, requestOrigin: workbenchRequestOrigin(this.ctx.ui, request) });
      return;
    }
    this.parts.requests.preview(request);
  };

  /**
   * One-click install of the newest published version of a catalog entry.
   *
   * If published versions have not been read yet, reads them once first. A
   * failed read leaves the entry expanded with its error and never guesses a
   * version.
   */
  installCatalogPlugin = (spaceId: string, catalogId: string): void => {
    const trimmed = catalogId.trim();
    if (!spaceId || !trimmed) return;
    const key = trimmed.toLowerCase();
    const existing = this.ctx.ui.pluginVersions[key];
    if (existing?.status === "ready" && existing.latest) {
      this.ctx.patch({ pluginCatalogId: trimmed, pluginVersion: existing.latest });
      this.parts.requests.preview({ kind: "plugin.install", spaceIds: [spaceId], catalogId: trimmed, version: existing.latest });
      return;
    }
    const cycle = this.ctx.cycle;
    this.ctx.patch({ pluginCatalogId: trimmed, pluginVersion: "" });
    void this.parts.product.loadPluginVersions(trimmed, true).then(() => {
      if (!this.ctx.stillOpen(cycle)) return;
      const loaded = this.ctx.ui.pluginVersions[key];
      if (loaded?.status !== "ready" || !loaded.latest) return;
      if (this.ctx.ui.pluginCatalogId.trim().toLowerCase() !== key) return;
      this.ctx.patch({ pluginVersion: loaded.latest });
      this.parts.requests.preview({ kind: "plugin.install", spaceIds: [spaceId], catalogId: trimmed, version: loaded.latest });
    });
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
    this.ctx.patch({
      settingsDraft: {
        settings,
        saved,
        observation: draft.observation,
        dirty,
      },
    });
  };

  saveHomeSettings = (): void => {
    const draft = this.ctx.ui.settingsDraft;
    if (!draft || !draft.dirty) return;
    this.ctx.submittedSettingsJson = JSON.stringify(draft.settings);
    void this.parts.requests.submit({ kind: "settings.update", settings: draft.settings }, { context: draft.observation });
  };

  saveTemplate = (): void => {
    const spaceId = this.ctx.ui.templateSpaceId;
    const name = this.ctx.ui.templateName.trim();
    const origin = workbenchRequestOrigin(this.ctx.ui, { kind: "template.save" });
    if (!spaceId || !name) {
      this.ctx.patch({ commandError: this.ctx.msg("templates.needName"), requestOrigin: origin });
      return;
    }
    const dialogOpen = this.ctx.ui.overlay?.type === "save-template";
    const restore = this.parts.overlays.restoreOverlay();
    void this.parts.requests.submit(
      {
        kind: "template.save",
        spaceId,
        name,
        includeConfig: this.ctx.ui.templateIncludeConfig,
      },
      {
        origin,
        onJob: (job) => {
          if (job.status === "failed") {
            this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, job.error ?? { code: "workbench/failed" }), requestOrigin: origin });
            return;
          }
          if (dialogOpen && this.ctx.ui.overlay?.type === "save-template") {
            this.ctx.patch({ overlay: restore });
          }
        },
      },
    );
  };

  deleteTemplate = (templateId: string): void => {
    const trimmed = templateId.trim();
    if (!trimmed) return;
    void this.parts.requests.submit(
      { kind: "template.delete", templateId: trimmed },
      { origin: workbenchRequestOrigin(this.ctx.ui, { kind: "template.delete" }) },
    );
  };

  createFromTemplate = (): void => {
    const templateId = this.ctx.ui.templateId;
    const name = this.ctx.ui.templateName.trim().toLowerCase();
    const origin = workbenchRequestOrigin(this.ctx.ui, { kind: "template.create" });
    if (!templateId) {
      this.ctx.patch({ commandError: this.ctx.msg("templates.needSelection"), requestOrigin: origin });
      return;
    }
    if (!NAME_RE.test(name)) {
      this.ctx.patch({ commandError: this.ctx.msg("app.nameInvalid"), requestOrigin: origin });
      return;
    }
    if (RESERVED.has(name)) {
      this.ctx.patch({ commandError: this.ctx.msg("app.nameReserved"), requestOrigin: origin });
      return;
    }
    const restore = this.parts.overlays.restoreOverlay();
    void this.parts.requests.submit(
      {
        kind: "template.create",
        templateId,
        name,
        displayName: this.ctx.ui.templateDisplayName.trim() || undefined,
      },
      {
        origin,
        onJob: (job) => {
          if (job.status === "failed") {
            this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, job.error ?? { code: "workbench/failed" }), requestOrigin: origin });
            return;
          }
          if (this.ctx.ui.overlay?.type === "create") this.ctx.patch({ overlay: restore });
        },
      },
    );
  };

  exportShare = (): void => {
    const spaceId = this.ctx.ui.shareSpaceId;
    const dialogOpen = this.ctx.ui.overlay?.type === "export-share";
    const origin = dialogOpen ? "export-share" : workbenchRequestOrigin(this.ctx.ui, { kind: "space.import" });
    if (!spaceId) {
      this.ctx.patch({ commandError: this.ctx.msg("share.needSpace"), requestOrigin: origin });
      return;
    }
    const restore = this.parts.overlays.restoreOverlay();
    const cycle = this.ctx.cycle;
    this.ctx.patch({ requestOrigin: origin });
    void this.ctx.wrap(async () => {
      const result = await this.ctx.api.product({
        method: "share.export",
        spaceId,
        includeConfig: this.ctx.ui.shareIncludeConfig,
      });
      if (!this.ctx.stillOpen(cycle)) return;
      if (result.method !== "share.export") {
        throw wrongProduct("share.export", result.method);
      }
      this.ctx.env.downloadFile(result.fileName, result.archiveBase64);
      if (dialogOpen && this.ctx.ui.overlay?.type === "export-share") {
        this.ctx.patch({ overlay: restore, commandError: null });
      }
    });
  };

  previewImportArchive = (archiveBase64: string, fileName: string): void => {
    const origin = workbenchRequestOrigin(this.ctx.ui, { kind: "space.import" });
    if (archiveBase64.length > MAX_WORKBENCH_SHARE_BASE64) {
      this.ctx.patch({ commandError: this.ctx.msg("share.tooLarge"), importPreview: null, requestOrigin: origin });
      return;
    }
    const overSettings = this.parts.overlays.hasSettingsUnderlay();
    const cycle = this.ctx.cycle;
    this.ctx.patch({ requestOrigin: origin });
    void this.ctx.wrap(async () => {
      const result = await this.ctx.api.product({ method: "share.previewImport", archiveBase64 });
      if (!this.ctx.stillOpen(cycle)) return;
      if (result.method !== "share.previewImport") {
        throw wrongProduct("share.previewImport", result.method);
      }
      this.ctx.patch({
        overlay: { type: "import", ...(overSettings ? { overSettings: true } : {}) },
        importPreview: {
          importId: result.importId,
          expiresAt: result.expiresAt,
          preview: result.preview,
          observation: result.observation,
          fileName,
        },
        importName: "",
        importDisplayName: "",
        commandError: null,
      });
    });
  };

  confirmImport = (): void => {
    const preview = this.ctx.ui.importPreview;
    if (!preview) {
      this.ctx.patch({ commandError: this.ctx.msg("share.noPreview"), requestOrigin: workbenchRequestOrigin(this.ctx.ui, { kind: "space.import" }) });
      return;
    }
    const name = this.ctx.ui.importName.trim().toLowerCase();
    if (!NAME_RE.test(name)) {
      this.ctx.patch({ commandError: this.ctx.msg("app.nameInvalid"), requestOrigin: workbenchRequestOrigin(this.ctx.ui, { kind: "space.import" }) });
      return;
    }
    if (RESERVED.has(name)) {
      this.ctx.patch({ commandError: this.ctx.msg("app.nameReserved"), requestOrigin: workbenchRequestOrigin(this.ctx.ui, { kind: "space.import" }) });
      return;
    }
    const liveEpoch = this.ctx.ui.state?.serviceEpoch;
    if (!liveEpoch || liveEpoch !== preview.observation.serviceEpoch) {
      this.ctx.patch({ commandError: this.ctx.msg("share.epochChanged"), requestOrigin: workbenchRequestOrigin(this.ctx.ui, { kind: "space.import" }) });
      return;
    }
    const expires = Date.parse(preview.expiresAt);
    if (!Number.isFinite(expires) || this.ctx.env.now() >= expires) {
      this.ctx.patch({ commandError: this.ctx.msg("share.expired"), requestOrigin: workbenchRequestOrigin(this.ctx.ui, { kind: "space.import" }) });
      return;
    }
    const importId = preview.importId;
    const restore = this.ctx.ui.overlay?.type === "import" ? this.parts.overlays.restoreOverlay() : null;
    this.ctx.patch({ overlay: restore, importPreview: null });
    void this.parts.requests.submit(
      {
        kind: "space.import",
        importId,
        name,
        displayName: this.ctx.ui.importDisplayName.trim() || undefined,
      },
      { context: preview.observation, origin: workbenchRequestOrigin(this.ctx.ui, { kind: "space.import" }) },
    );
  };
}
