/**
 * The product reads of the workbench client.
 *
 * This part owns what the client reads from the supervisor: runtimes,
 * settings, logs and the open space detail.
 */

import type { WorkbenchDiagnostics } from "../../../../../../src/shared/workbench-product";
import type { WorkbenchLogEntry } from "../../../../../../src/shared/workbench-log";
import { localizeError } from "../../i18n";
import { errorCode, wrongProduct } from "../errors";
import type { WorkbenchUiState } from "../types";
import type { WorkbenchContext, WorkbenchParts } from "../context";

export class Product {
  private detailRequestSeq = 0;

  constructor(private readonly ctx: WorkbenchContext, private readonly parts: WorkbenchParts) {}

  baseVersions = async (base: 'web') => {
    const result = await this.ctx.api.product({ method: 'base.versions', base });
    if (result.method !== 'base.versions' || result.base !== base) throw new Error('Unexpected base version response.');
    return result;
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
      if (result.method !== "settings") throw wrongProduct("settings", result.method);
      if (this.ctx.ui.settingsDraft?.dirty) return;
      this.parts.persistence.applyClientDefaults(result.clientDefaults);
      this.ctx.patch({
        settingsDraft: { settings: result.settings, saved: result.settings, observation: result.observation, dirty: false },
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
      this.ctx.patch({ logs: result.entries, logsError: result.logError, logsStatus: "ready", readError: this.ctx.readErrors("logs") });
    }, (message) => {
      if (!this.ctx.stillOpen(cycle)) return;
      this.ctx.patch({ logsStatus: "error", readError: this.ctx.readErrors("logs", message) });
    });
  };

  copyWorkbenchLog = (): string => this.ctx.ui.logs
    .map((entry) => [entry.at, entry.level, entry.area, entry.event, entry.code, entry.message].filter(Boolean).join(" "))
    .join("\n");

  private lastLocalLog = "";

  persistLocalLog(message: string): void {
    if (!message || message === this.lastLocalLog) return;
    this.lastLocalLog = message;
    const entry: WorkbenchLogEntry = { at: new Date().toISOString(), level: "error", area: "client", event: "request", message };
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

  copyDiagnostics = (): string => {
    const diag = this.ctx.ui.diagnostics;
    return [diag?.lastError, ...(diag?.logs ?? []).map((entry) => `${entry.at} ${entry.channel} ${entry.text}`), diag?.logError]
      .filter((line): line is string => Boolean(line)).join("\n");
  };

  loadDetail = (spaceId: string): Promise<void> => {
    const cycle = this.ctx.cycle;
    const reqSeq = ++this.detailRequestSeq;
    const cleared = this.ctx.readErrors("detail");
    delete cleared.diagnostics;
    this.ctx.patch({ detailStatus: "loading", diagnosticsStatus: "loading", diagnostics: null, readError: cleared });
    return this.ctx.wrap(async () => {
      const [detailResult, backupsResult, diagResult] = await Promise.allSettled([
        this.ctx.api.detail(spaceId),
        this.ctx.api.backups(spaceId),
        this.ctx.api.product({ method: "diagnostics", spaceId }),
      ]);
      if (!this.ctx.stillOpen(cycle) || this.detailRequestSeq !== reqSeq || this.ctx.ui.detailSpaceId !== spaceId) return;
      const backups = backupsResult.status === "fulfilled" && Array.isArray(backupsResult.value) ? backupsResult.value : [];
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
      if (detailResult.status !== "fulfilled") detailParts.push(localizeError(this.ctx.ui.locale, errorCode(detailResult.reason)));
      if (backupsResult.status === "rejected") detailParts.push(localizeError(this.ctx.ui.locale, errorCode(backupsResult.reason)));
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
      if (!this.ctx.stillOpen(cycle) || this.detailRequestSeq !== reqSeq || this.ctx.ui.detailSpaceId !== spaceId) return;
      this.ctx.patch({ detailStatus: "error", readError: this.ctx.readErrors("detail", message) });
    });
  };
}
