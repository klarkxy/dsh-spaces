/**
 * The product reads of the workbench client.
 *
 * This part owns what the client reads from the supervisor: the plugin
 * catalog, the library, the runtimes, the settings, the logs,
 * the templates and the space detail. The code moves unchanged from
 * `workbench/store.ts`.
 */

import { SPACES_COMPONENT_PACKAGES } from "../../../../../../src/shared/plugin-spec";
import type { WorkbenchPlugin } from "../../../../../../src/shared/workbench";
import type { WorkbenchDiagnostics } from "../../../../../../src/shared/workbench-product";
import type { WorkbenchLogEntry } from "../../../../../../src/shared/workbench-log";
import { localizeError } from "../../i18n";
import { errorCode, wrongProduct } from "../errors";
import type { WorkbenchUiState } from "../types";
import type { WorkbenchContext, WorkbenchParts } from "../context";

export class Product {
  constructor(private readonly ctx: WorkbenchContext, private readonly parts: WorkbenchParts) {}

  baseVersions = async (base: 'web') => {
    const result = await this.ctx.api.product({ method: 'base.versions', base });
    if (result.method !== 'base.versions' || result.base !== base) throw new Error('Unexpected base version response.');
    return result;
  };

  setPluginQuery = (pluginQuery: string): void => this.ctx.patch({ pluginQuery });

  setPluginSpace = (pluginSpaceId: string): void => this.ctx.patch({ pluginSpaceId });

  setPluginCatalog = (pluginCatalogId: string, pluginVersion?: string): void => {
    this.ctx.patch({
      pluginCatalogId,
      pluginVersion: pluginVersion ?? "",
    });
    // Picking an entry reads its published versions again: the previous read
    // belongs to another entry and a failed read may be retried by picking
    // the entry once more.
    void this.loadPluginVersions(pluginCatalogId, true);
  };

  clearPluginCatalog = (): void => {
    this.ctx.patch({ pluginCatalogId: "", pluginVersion: "" });
  };

  setPluginVersion = (pluginVersion: string): void => this.ctx.patch({ pluginVersion });

  setPluginSpec = (pluginSpec: string): void => this.ctx.patch({ pluginSpec });

  /**
   * Read the published versions of one catalog entry.
   *
   * One request per entry, no retry. A failed read keeps its reason next to
   * the version list instead of offering a guessed version.
   */
  loadPluginVersions = (catalogId: string, force = false): Promise<void> => {
    const key = catalogId.trim().toLowerCase();
    if (!key) return Promise.resolve();
    const known = this.ctx.ui.pluginVersions[key];
    if (!force && known && known.status !== "error") return Promise.resolve();
    const cycle = this.ctx.cycle;
    this.ctx.patch({
      pluginVersions: {
        ...this.ctx.ui.pluginVersions,
        [key]: { catalogId: key, packageName: "", versions: [], latest: null, status: "loading", error: null },
      },
    });
    return this.ctx.wrap(async () => {
      const result = await this.ctx.api.product({ method: "plugin.versions", catalogId: key });
      if (!this.ctx.stillOpen(cycle)) return;
      if (result.method !== "plugin.versions") {
        throw wrongProduct("plugin.versions", result.method);
      }
      const selected = this.ctx.ui.pluginCatalogId.trim().toLowerCase();
      this.ctx.patch({
        pluginVersions: {
          ...this.ctx.ui.pluginVersions,
          [key]: {
            catalogId: key,
            packageName: result.packageName,
            versions: result.versions,
            latest: result.latest,
            status: "ready",
            error: null,
          },
        },
        // The selected entry starts at its newest version. Another entry keeps
        // the version the user chose for the selected one.
        pluginVersion: selected === key && !this.ctx.ui.pluginVersion ? (result.latest ?? "") : this.ctx.ui.pluginVersion,
      });
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({
        pluginVersions: {
          ...this.ctx.ui.pluginVersions,
          [key]: { catalogId: key, packageName: "", versions: [], latest: null, status: "error", error: message },
        },
      });
    });
  };

  searchPlugins = (query: string): Promise<void> => {
    const cycle = this.ctx.cycle;
    this.ctx.patch({ pluginQuery: query, pluginsStatus: "loading", readError: this.ctx.readErrors("plugins") });
    return this.ctx.wrap(async () => {
      const plugins = await this.ctx.api.plugins(query);
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ plugins: Array.isArray(plugins) ? plugins : [], pluginsStatus: "ready", readError: this.ctx.readErrors("plugins") });
      this.loadSpacePluginVersions(this.ctx.ui.plugins);
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ pluginsStatus: "error", readError: this.ctx.readErrors("plugins", message) });
    });
  };

  /**
   * Read the published versions of the plugins this space has.
   *
   * The upgrade row needs them, and the read belongs to the store: the space
   * detail page renders whatever the store knows. Spaces component packages
   * ship inside the component payload and are never upgraded from npm, so
   * their version read would only 404.
   */
  loadSpacePluginVersions(plugins: WorkbenchPlugin[]): void {
    const spaceId = this.ctx.ui.pluginSpaceId;
    if (!spaceId) return;
    const payload = new Set<string>(Object.values(SPACES_COMPONENT_PACKAGES));
    for (const plugin of plugins) {
      if (!plugin.installedIn.includes(spaceId)) continue;
      if (payload.has(plugin.packageName)) continue;
      void this.loadPluginVersions(plugin.packageName);
    }
  }

  loadCatalog = (query?: string): Promise<void> => {
    const cycle = this.ctx.cycle;
    this.ctx.patch({ catalogStatus: "loading", readError: this.ctx.readErrors("catalog") });
    return this.ctx.wrap(async () => {
      const result = await this.ctx.api.product({ method: "catalog", query: query ?? this.ctx.ui.pluginQuery });
      if (!this.ctx.stillOpen(cycle)) return;
      if (result.method !== "catalog") {
        throw wrongProduct("catalog", result.method);
      }
      this.ctx.patch({ catalog: result.catalog, catalogStatus: "ready", readError: this.ctx.readErrors("catalog") });
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ catalogStatus: "error", catalog: this.ctx.ui.catalog, readError: this.ctx.readErrors("catalog", message) });
    });
  };

  loadLibrary = (): Promise<void> => {
    const cycle = this.ctx.cycle;
    this.ctx.patch({ libraryStatus: "loading", readError: this.ctx.readErrors("library") });
    return this.ctx.wrap(async () => {
      const result = await this.ctx.api.product({ method: "library" });
      if (!this.ctx.stillOpen(cycle)) return;
      if (result.method !== "library") {
        throw wrongProduct("library", result.method);
      }
      this.ctx.patch({ library: result.items, libraryStatus: "ready", readError: this.ctx.readErrors("library") });
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ libraryStatus: "error", readError: this.ctx.readErrors("library", message) });
    });
  };

  loadRuntimes = (): Promise<void> => {
    const cycle = this.ctx.cycle;
    this.ctx.patch({ runtimesStatus: "loading", readError: this.ctx.readErrors("runtimes") });
    return this.ctx.wrap(async () => {
      const runtimes = await this.ctx.api.runtimes();
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ runtimes: Array.isArray(runtimes) ? runtimes : [], runtimesStatus: "ready", readError: this.ctx.readErrors("runtimes") });
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ runtimesStatus: "error", readError: this.ctx.readErrors("runtimes", message) });
    });
  };

  loadSettings = (): Promise<void> => {
    if (this.ctx.ui.settingsDraft?.dirty) return Promise.resolve();
    const cycle = this.ctx.cycle;
    this.ctx.patch({ settingsStatus: "loading", readError: this.ctx.readErrors("settings") });
    return this.ctx.wrap(async () => {
      const result = await this.ctx.api.product({ method: "settings" });
      if (!this.ctx.stillOpen(cycle)) return;
      if (result.method !== "settings") {
        throw wrongProduct("settings", result.method);
      }
      if (this.ctx.ui.settingsDraft?.dirty) return;
      this.parts.persistence.applyClientDefaults(result.clientDefaults);
      this.ctx.patch({
        settingsDraft: {
          settings: result.settings,
          saved: result.settings,
          observation: result.observation,
          dirty: false,
        },
        settingsStatus: "ready",
        readError: this.ctx.readErrors("settings"),
      });
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ settingsStatus: "error", readError: this.ctx.readErrors("settings", message) });
    });
  };

  loadLogs = (): Promise<void> => {
    const cycle = this.ctx.cycle;
    this.ctx.patch({ logsStatus: "loading", readError: this.ctx.readErrors("logs") });
    return this.ctx.wrap(async () => {
      const result = await this.ctx.api.product({ method: "logs" });
      if (!this.ctx.stillOpen(cycle)) return;
      if (result.method !== "logs") throw wrongProduct("logs", result.method);
      this.ctx.patch({
        logs: result.entries,
        logsError: result.logError,
        logsStatus: "ready",
        readError: this.ctx.readErrors("logs"),
      });
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ logsStatus: "error", readError: this.ctx.readErrors("logs", message) });
    });
  };

  copyWorkbenchLog = (): string => {
    return this.ctx.ui.logs
      .map((entry) => [entry.at, entry.level, entry.area, entry.event, entry.code, entry.message].filter(Boolean).join(" "))
      .join("\n");
  };

  private lastLocalLog = "";

  persistLocalLog(message: string): void {
    if (!message || message === this.lastLocalLog) return;
    this.lastLocalLog = message;
    const entry: WorkbenchLogEntry = {
      at: new Date().toISOString(),
      level: "error",
      area: "client",
      event: "request",
      message,
    };
    void this.ctx.api.product({ method: "log.record", level: "error", area: "client", event: "request", message }).then(
      (result) => {
        if (!this.ctx.running || result.method !== "logs") return;
        this.ctx.patch({ logs: result.entries, logsError: result.logError, logsStatus: "ready" });
      },
      () => {
        if (!this.ctx.running) return;
        this.ctx.patch({ logs: [...this.ctx.ui.logs, entry].slice(-400) });
      },
    );
  };

  loadTemplates = (): Promise<void> => {
    const cycle = this.ctx.cycle;
    this.ctx.patch({ templatesStatus: "loading", readError: this.ctx.readErrors("templates") });
    return this.ctx.wrap(async () => {
      const result = await this.ctx.api.product({ method: "templates" });
      if (!this.ctx.stillOpen(cycle)) return;
      if (result.method !== "templates") {
        throw wrongProduct("templates", result.method);
      }
      const templates = result.templates;
      const templateId = this.ctx.ui.templateId && templates.some((row) => row.id === this.ctx.ui.templateId)
        ? this.ctx.ui.templateId
        : templates[0]?.id ?? "";
      const workspaces = this.parts.navigation.workspaceSpaces();
      const templateSpaceId =
        this.ctx.ui.templateSpaceId && workspaces.some((space) => space.id === this.ctx.ui.templateSpaceId)
          ? this.ctx.ui.templateSpaceId
          : workspaces[0]?.id ?? "";
      const shareSpaceId =
        this.ctx.ui.shareSpaceId && workspaces.some((space) => space.id === this.ctx.ui.shareSpaceId)
          ? this.ctx.ui.shareSpaceId
          : workspaces[0]?.id ?? "";
      this.ctx.patch({
        templates,
        templatesStatus: "ready",
        templateId,
        templateSpaceId,
        shareSpaceId,
        readError: this.ctx.readErrors("templates"),
      });
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ templatesStatus: "error", readError: this.ctx.readErrors("templates", message) });
    });
  };

  setTemplateId = (templateId: string): void => this.ctx.patch({ templateId });

  setTemplateName = (templateName: string): void => this.ctx.patch({ templateName });

  setTemplateDisplayName = (templateDisplayName: string): void => this.ctx.patch({ templateDisplayName });

  setTemplateSpaceId = (templateSpaceId: string): void => this.ctx.patch({ templateSpaceId });

  setTemplateIncludeConfig = (templateIncludeConfig: boolean): void => this.ctx.patch({ templateIncludeConfig });

  setShareSpaceId = (shareSpaceId: string): void => this.ctx.patch({ shareSpaceId });

  setShareIncludeConfig = (shareIncludeConfig: boolean): void => this.ctx.patch({ shareIncludeConfig });

  setImportName = (importName: string): void => this.ctx.patch({ importName });

  setImportDisplayName = (importDisplayName: string): void => this.ctx.patch({ importDisplayName });

  copyDiagnostics = (): string => {
    const diag = this.ctx.ui.diagnostics;
    const lines = [
      diag?.lastError,
      ...(diag?.logs ?? []).map((entry) => `${entry.at} ${entry.channel} ${entry.text}`),
      diag?.logError,
    ].filter((line): line is string => Boolean(line));
    return lines.join("\n");
  };

  loadDetail = (spaceId: string): Promise<void> => {
    const cycle = this.ctx.cycle;
    const cleared = this.ctx.readErrors("detail");
    delete cleared.diagnostics;
    this.ctx.patch({ detailStatus: "loading", diagnosticsStatus: "loading", diagnostics: null, readError: cleared });
    return this.ctx.wrap(async () => {
      const [detailResult, backupsResult, diagResult] = await Promise.allSettled([
        this.ctx.api.detail(spaceId),
        this.ctx.api.backups(spaceId),
        this.ctx.api.product({ method: "diagnostics", spaceId }),
      ]);
      if (!this.ctx.stillOpen(cycle)) return;
      const backups = backupsResult.status === "fulfilled" && Array.isArray(backupsResult.value)
        ? backupsResult.value
        : [];
      let diagnostics: WorkbenchDiagnostics | null = null;
      let diagnosticsStatus: WorkbenchUiState["diagnosticsStatus"] = "error";
      let diagnosticsMessage: string | undefined;
      if (diagResult.status === "fulfilled" && diagResult.value.method === "diagnostics") {
        diagnostics = diagResult.value.diagnostics;
        diagnosticsStatus = "ready";
      } else if (diagResult.status === "rejected") {
        diagnosticsMessage = localizeError(this.ctx.ui.locale, errorCode(diagResult.reason));
      } else if (diagResult.status === "fulfilled") {
        diagnosticsMessage = localizeError(this.ctx.ui.locale, errorCode(wrongProduct("diagnostics", diagResult.value.method)));
      }
      const detailParts: string[] = [];
      if (detailResult.status !== "fulfilled") {
        detailParts.push(localizeError(this.ctx.ui.locale, errorCode(detailResult.reason)));
      }
      if (backupsResult.status === "rejected") {
        detailParts.push(localizeError(this.ctx.ui.locale, errorCode(backupsResult.reason)));
      }
      const readError = { ...this.ctx.ui.readError };
      delete readError.detail;
      delete readError.diagnostics;
      if (diagnosticsMessage) readError.diagnostics = diagnosticsMessage;
      if (detailParts.length > 0) readError.detail = detailParts.join("\n");
      this.ctx.patch({
        detail: detailResult.status === "fulfilled" ? detailResult.value : null,
        backups,
        diagnostics,
        diagnosticsStatus,
        detailStatus: detailResult.status === "fulfilled" ? "ready" : "error",
        readError,
      });
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ detailStatus: "error", readError: this.ctx.readErrors("detail", message) });
    });
  };
}
