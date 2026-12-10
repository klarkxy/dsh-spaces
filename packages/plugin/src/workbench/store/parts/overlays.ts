/**
 * The overlays and navigation surfaces of the workbench client.
 *
 * This part owns the dialogs, the settings tabs and the space detail page.
 * The code moves unchanged from `workbench/store.ts`.
 */

import { localizeError } from "../../i18n";
import { errorCode } from "../errors";
import { isSettingsOverlay, type HomeTab, type OverlayKind, type WorkbenchUiState } from "../types";
import type { WorkbenchContext, WorkbenchParts } from "../context";

export class Overlays {
  constructor(private readonly ctx: WorkbenchContext, private readonly parts: WorkbenchParts) {}

  hasSettingsUnderlay(): boolean {
    return isSettingsOverlay(this.ctx.ui.overlay);
  }

  restoreOverlay(): OverlayKind {
    return this.hasSettingsUnderlay() ? { type: "settings" } : null;
  }

  openCreate = (): void => {
    if (!this.parts.state.canMutate()) {
      this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, "workbench/read-only"), requestOrigin: null });
      return;
    }
    const overSettings = this.hasSettingsUnderlay();
    this.ctx.clearRequestError();
    this.ctx.patch({ overlay: { type: "create", ...(overSettings ? { overSettings: true } : {}) } });
  };

  openRename = (spaceId: string): void => {
    if (!this.parts.state.canMutate()) return this.ctx.rejectReadonly();
    const overSettings = this.hasSettingsUnderlay();
    this.ctx.clearRequestError();
    this.ctx.patch({ overlay: { type: "rename", spaceId, ...(overSettings ? { overSettings: true } : {}) } });
  };

  openIcon = (spaceId: string): void => {
    if (!this.parts.state.canMutate()) return this.ctx.rejectReadonly();
    const overSettings = this.hasSettingsUnderlay();
    this.ctx.clearRequestError();
    this.ctx.patch({ overlay: { type: "icon", spaceId, ...(overSettings ? { overSettings: true } : {}) } });
  };

  openSettings = (): void => {
    this.ctx.clearRequestError();
    this.ctx.patch({ overlay: { type: "settings" }, settingsTab: "general", detailSpaceId: null });
    void this.parts.product.loadSettings();
  };

  setSettingsTab = (settingsTab: WorkbenchUiState["settingsTab"]): void => {
    if (settingsTab === "advanced") {
      this.ctx.clearRequestError();
      this.ctx.patch({
        homeTab: "overview",
        settingsTab: "advanced",
        overlay: { type: "settings" },
      });
      void this.parts.product.loadLogs();
      if (this.ctx.ui.runtimesStatus === "idle") void this.parts.product.loadRuntimes();
      return;
    }
    if (settingsTab !== "general") {
      this.setHomeTab(settingsTab);
      return;
    }
    this.ctx.clearRequestError();
    this.ctx.patch({ settingsTab: "general", detailSpaceId: null });
    if (this.ctx.ui.settingsStatus === "idle") void this.parts.product.loadSettings();
  };

  setHomeTab = (homeTab: HomeTab): void => {
    this.ctx.clearRequestError();
    const canonical: HomeTab = homeTab === "runtime" ? "overview" : homeTab;
    this.ctx.patch({
      homeTab: canonical,
      settingsTab: homeTab,
      detailSpaceId: canonical === "spaces" ? null : this.ctx.ui.detailSpaceId,
      overlay: { type: "settings" },
    });
    if (canonical === "overview") {
      void this.parts.product.loadLogs();
      if (this.ctx.ui.runtimesStatus === "idle") void this.parts.product.loadRuntimes();
    }
  };

  /** The maintenance group of the settings navigation. It stays expanded while one of its tabs is open. */
  toggleMaintenance = (): void => {
    this.ctx.patch({ maintenanceExpanded: !this.ctx.ui.maintenanceExpanded });
  };

  /**
   * Open the detail page of one space.
   *
   * The detail page lives inside the settings surface (the spaces tab), so it
   * replaces the old detail dialog: the space id, its status, its appearance,
   * its plugins, its model binding, its DSH version, its diagnostics and its
   * destructive actions have exactly one authoritative place.
   */
  openDetail = (spaceId: string): void => {
    this.ctx.clearRequestError();
    this.ctx.patch({ overlay: { type: "settings" }, settingsTab: "spaces", homeTab: "spaces", detailSpaceId: spaceId });
    void this.parts.product.loadDetail(spaceId);
    if (this.ctx.ui.runtimesStatus === "idle") void this.parts.product.loadRuntimes();
  };

  /** Re-read the open space's detail, diagnostics and installed plugins on demand. */
  refreshSpaceDetail = (spaceId: string): void => {
    this.ctx.clearRequestError();
    void this.parts.product.loadDetail(spaceId);
  };

  /** Leave the space detail page and show the space list again. */
  closeDetail = (): void => {
    this.ctx.patch({ detailSpaceId: null });
  };

  openMenu = (spaceId: string, x: number, y: number): void => {
    const overSettings = this.hasSettingsUnderlay();
    this.ctx.patch({ overlay: { type: "menu", spaceId, x, y, ...(overSettings ? { overSettings: true } : {}) } });
  };

  closeOverlay = (): void => {
    const next =
      this.ctx.ui.overlay &&
      this.ctx.ui.overlay.type !== "settings" &&
      "overSettings" in this.ctx.ui.overlay &&
      this.ctx.ui.overlay.overSettings
        ? ({ type: "settings" } as const)
        : null;
    this.ctx.clearRequestError();
    this.ctx.patch({ overlay: next, planError: null });
  };

  closePlan = (): void => this.ctx.patch({ pendingPlan: null, planError: null, requestOrigin: null });

  reportFailure = (error: unknown): void => {
    this.ctx.patch({ commandError: localizeError(this.ctx.ui.locale, errorCode(error)) });
  };
}
