import type { SpaceBase, SpaceBaseVersions, SpaceBaseSelection } from '../../../shared/space-base';
import { existsSync, readFileSync, statSync } from "node:fs";
import type { WorkbenchJobContext } from "../maintenance/workbench-jobs";
import { atomicWrite } from "../atomic";
import { assertNotRealHome } from "../home/home-guard";
import { WorkbenchLog } from "../maintenance/workbench-log";
import { settingsPath } from "../home/hub-settings";
import type { GitPacker, PluginFetcher } from "./plugin-ops";
import { t } from "../../../shared/i18n";
import {
  DEFAULT_HUB_SETTINGS,
  type LocalePreference,
  type PackageSource,
  type ThemePreference,
} from "../../../shared/types";
import type { WorkbenchSpace } from "../../../shared/workbench";
import {
  type WorkbenchHomeSettings,
  type WorkbenchProductCommand,
  type WorkbenchProductObservation,
  type WorkbenchProductOutcome,
  type WorkbenchProductRequest,
  type WorkbenchProductResult,
  type WorkbenchDiagnostics,
} from "../../../shared/workbench-product";
import type { SpaceProvisionInput } from "../supervisor/space-provisioner";
import { WorkbenchPublicError } from "../supervisor/errors";

const PACKAGE_SOURCES = new Set<PackageSource>(["china", "official"]);
const LOCALES = new Set<LocalePreference>(["system", "en", "zh"]);
const THEMES = new Set<ThemePreference>(["system", "light", "dark"]);

const settingsRecordCache = new Map<
  string,
  { mtimeMs: number; ctimeMs: number; size: number; ino: number; raw: Record<string, unknown> }
>();

export type WorkbenchProductFetcher = PluginFetcher;

export type WorkbenchProductCreateInput = Omit<SpaceProvisionInput, 'base'> & {
  base?: SpaceBaseSelection['base'];
};

export interface WorkbenchProductPorts {
  baseVersions?(base: SpaceBase): Promise<SpaceBaseVersions>;
  home: string;
  observation(): WorkbenchProductObservation;
  /** Settings drafts bind to the Home settings digest, not the global revision. */
  settingsObservation?(): WorkbenchProductObservation;
  managerId(): string | null;
  listSpaces(): WorkbenchSpace[];
  createSpace(input: WorkbenchProductCreateInput, ctx: WorkbenchJobContext): Promise<unknown>;
  installPlugin(spaceId: string, spec: string): Promise<void>;
  diagnostics(spaceId: string): WorkbenchDiagnostics;
  workbenchLog?(): WorkbenchLog;
  withWrite<T>(label: string, action: () => Promise<T>): Promise<T>;
  settingsChanged?(settings: WorkbenchHomeSettings): void;
  now?(): Date;
  fetchImpl?: WorkbenchProductFetcher;
  packGit?: GitPacker;
  writePatch?(spaceId: string, patch: string): void;
  dshVersion?(): string | null;
  spacesVersion?(): string | null;
}

export class WorkbenchProductService {
  private readonly ports: WorkbenchProductPorts;

  constructor(ports: WorkbenchProductPorts) {
    assertNotRealHome(ports.home);
    this.ports = ports;
  }

  async read(request: WorkbenchProductRequest): Promise<WorkbenchProductResult> {
    const observation = this.ports.observation();
    switch (request.method) {
      case 'base.versions': {
        if (request.base === 'browser') throw new WorkbenchPublicError('workbench/unsupported');
        if (!this.ports.baseVersions) throw new WorkbenchPublicError('workbench/unavailable');
        return { method: 'base.versions', ...await this.ports.baseVersions(request.base), observation };
      }
      case "settings":
        return {
          method: "settings",
          ...this.readSettings(),
          observation: this.ports.settingsObservation?.() ?? observation,
        };
      case "catalog":
        return {
          method: "catalog",
          catalog: {
            source: "seed",
            url: "",
            entries: [],
            meta: { schemaVersion: 1, generatedAt: new Date(0).toISOString(), count: 0, contentHash: "" },
          },
          observation,
        };
      case "library":
        return { method: "library", items: [], observation };
      case "diagnostics":
        return {
          method: "diagnostics",
          diagnostics: this.ports.diagnostics(request.spaceId),
          observation,
        };
      case "logs":
        return { method: "logs", ...this.readLogs(), observation };
      case "log.record":
        this.requireLog().append({
          level: request.level,
          area: request.area,
          event: request.event,
          message: request.message,
        });
        return { method: "logs", ...this.readLogs(), observation };
      case "templates":
        return { method: "templates", templates: [], observation };
      case "plugin.versions":
      case "share.export":
      case "share.previewImport":
        throw new WorkbenchPublicError("workbench/unsupported");
      default: {
        const method = (request as { method: string }).method;
        throw new Error(`Unsupported product request ${method}.`);
      }
    }
  }

  async execute(command: WorkbenchProductCommand, ctx: WorkbenchJobContext): Promise<WorkbenchProductOutcome> {
    return this.ports.withWrite(`product.${command.kind}`, () => this.executeLocked(command, ctx));
  }

  private async executeLocked(
    command: WorkbenchProductCommand,
    ctx: WorkbenchJobContext,
  ): Promise<WorkbenchProductOutcome> {
    switch (command.kind) {
      case "settings.update":
        return this.updateSettings(command.settings, ctx);
      case "catalog.refresh":
      case "plugin.download":
      case "plugin.library.remove":
      case "template.save":
      case "template.create":
      case "template.delete":
      case "space.import":
        throw new WorkbenchPublicError("workbench/unsupported");
      default: {
        const kind = (command as { kind: string }).kind;
        throw new Error(`Unsupported product command ${kind}.`);
      }
    }
  }

  private readSettings(): {
    settings: WorkbenchHomeSettings;
    clientDefaults: { locale: LocalePreference; theme: ThemePreference };
  } {
    const { raw, missing } = readSettingsRecord(this.ports.home);
    if (missing) {
      return {
        settings: {
          portStart: DEFAULT_HUB_SETTINGS.portStart,
          portEnd: DEFAULT_HUB_SETTINGS.portEnd,
          packageSource: DEFAULT_HUB_SETTINGS.packageSource,
          catalogUrl: DEFAULT_HUB_SETTINGS.catalogUrl,
          restoreRunningSpacesOnLaunch: DEFAULT_HUB_SETTINGS.restoreRunningSpacesOnLaunch,
        },
        clientDefaults: { locale: DEFAULT_HUB_SETTINGS.locale, theme: DEFAULT_HUB_SETTINGS.theme },
      };
    }
    return parseHomeSettingsFile(raw);
  }

  private requireLog(): WorkbenchLog {
    const log = this.ports.workbenchLog?.();
    if (!log) throw new Error("The workbench log is not available.");
    return log;
  }

  private readLogs() {
    return this.requireLog().read();
  }

  private async updateSettings(
    settings: WorkbenchHomeSettings,
    ctx: WorkbenchJobContext,
  ): Promise<WorkbenchProductOutcome> {
    const { raw, missing } = readSettingsRecord(this.ports.home);
    if (!missing) parseHomeSettingsFile(raw);
    const next = validateHomeSettings(settings);
    const merged: Record<string, unknown> = missing ? { ...DEFAULT_HUB_SETTINGS } : { ...raw };
    merged.portStart = next.portStart;
    merged.portEnd = next.portEnd;
    merged.packageSource = next.packageSource;
    merged.catalogUrl = next.catalogUrl;
    merged.restoreRunningSpacesOnLaunch = next.restoreRunningSpacesOnLaunch;
    const targetPath = settingsPath(this.ports.home);
    atomicWrite(targetPath, `${JSON.stringify(merged, null, 2)}\n`);
    settingsRecordCache.delete(targetPath);
    this.ports.settingsChanged?.(next);
    const outcome: WorkbenchProductOutcome = { kind: "settings.update", settings: next };
    recordProductResult(ctx, outcome);
    return outcome;
  }
}

function recordProductResult(
  ctx: WorkbenchJobContext,
  outcome: WorkbenchProductOutcome,
  spaceId?: string,
): void {
  ctx.result(spaceId ? { spaceId, product: outcome } : { product: outcome });
}

export function readSettingsRecord(home: string): { raw: Record<string, unknown>; missing: boolean } {
  const path = settingsPath(home);
  if (!existsSync(path)) {
    settingsRecordCache.delete(path);
    return { raw: {}, missing: true };
  }
  let st: ReturnType<typeof statSync> | null = null;
  try {
    st = statSync(path);
    const hit = settingsRecordCache.get(path);
    if (
      hit
      && hit.mtimeMs === st.mtimeMs
      && hit.ctimeMs === st.ctimeMs
      && hit.size === st.size
      && hit.ino === st.ino
    ) {
      return { raw: { ...hit.raw }, missing: false };
    }
  } catch {
    settingsRecordCache.delete(path);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    settingsRecordCache.delete(path);
    throw new Error(
      `Home settings could not be read. Original bytes were left unchanged: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid");
    }
    const raw = parsed as Record<string, unknown>;
    if (st) {
      if (settingsRecordCache.size >= 32) settingsRecordCache.clear();
      settingsRecordCache.set(path, {
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        size: st.size,
        ino: st.ino,
        raw,
      });
    }
    return { raw: { ...raw }, missing: false };
  } catch {
    settingsRecordCache.delete(path);
    throw new Error("Home settings JSON is invalid. Original bytes were left unchanged.");
  }
}

export function parseHomeSettingsFile(raw: Record<string, unknown>): {
  settings: WorkbenchHomeSettings;
  clientDefaults: { locale: LocalePreference; theme: ThemePreference };
} {
  const portStart = optionalSettingsField(raw, "portStart", requireExactPort, DEFAULT_HUB_SETTINGS.portStart);
  const portEnd = optionalSettingsField(raw, "portEnd", requireExactPort, DEFAULT_HUB_SETTINGS.portEnd);
  if (portEnd < portStart) throw new Error(t("errors.portEndRange"));
  const settings: WorkbenchHomeSettings = {
    portStart,
    portEnd,
    packageSource: optionalSettingsField(raw, "packageSource", requirePackageSource, DEFAULT_HUB_SETTINGS.packageSource),
    catalogUrl: optionalSettingsField(raw, "catalogUrl", requireCatalogUrl, DEFAULT_HUB_SETTINGS.catalogUrl),
    restoreRunningSpacesOnLaunch: optionalSettingsField(raw, "restoreRunningSpacesOnLaunch", requireBoolean, DEFAULT_HUB_SETTINGS.restoreRunningSpacesOnLaunch),
  };
  return {
    settings,
    clientDefaults: {
      locale: optionalSettingsField(raw, "locale", requireLocale, DEFAULT_HUB_SETTINGS.locale),
      theme: optionalSettingsField(raw, "theme", requireTheme, DEFAULT_HUB_SETTINGS.theme),
    },
  };
}

function optionalSettingsField<T>(
  raw: Record<string, unknown>,
  key: string,
  parse: (value: unknown, field: string) => T,
  fallback: T,
): T {
  if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined) return fallback;
  return parse(raw[key], key);
}

function requireExactPort(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`Home settings ${field} is invalid. Original bytes were left unchanged.`);
  }
  if (value < 1024 || value > 65535) throw new Error(t("errors.portBounds"));
  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`Home settings ${field} is invalid. Original bytes were left unchanged.`);
  }
  return value;
}

function requirePackageSource(value: unknown, field: string): PackageSource {
  if (typeof value !== "string" || !PACKAGE_SOURCES.has(value as PackageSource)) {
    throw new Error(`Home settings ${field} is invalid. Original bytes were left unchanged.`);
  }
  return value as PackageSource;
}

function requireLocale(value: unknown, field: string): LocalePreference {
  if (typeof value !== "string" || !LOCALES.has(value as LocalePreference)) {
    throw new Error(`Home settings ${field} is invalid. Original bytes were left unchanged.`);
  }
  return value as LocalePreference;
}

function requireTheme(value: unknown, field: string): ThemePreference {
  if (typeof value !== "string" || !THEMES.has(value as ThemePreference)) {
    throw new Error(`Home settings ${field} is invalid. Original bytes were left unchanged.`);
  }
  return value as ThemePreference;
}

function validateHomeSettings(settings: WorkbenchHomeSettings): WorkbenchHomeSettings {
  const portStart = requireExactPort(settings.portStart, "portStart");
  const portEnd = requireExactPort(settings.portEnd, "portEnd");
  if (portEnd < portStart) throw new Error(t("errors.portEndRange"));
  return {
    portStart,
    portEnd,
    packageSource: requirePackageSource(settings.packageSource, "packageSource"),
    catalogUrl: requireCatalogUrl(settings.catalogUrl),
    restoreRunningSpacesOnLaunch: requireBoolean(settings.restoreRunningSpacesOnLaunch, "restoreRunningSpacesOnLaunch"),
  };
}

function requireCatalogUrl(value: unknown, _field = "catalogUrl"): string {
  if (typeof value !== "string") throw new Error("Catalog URL must be https.");
  const trimmed = value.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Catalog URL must be https.");
  }
  if (parsed.protocol !== "https:") throw new Error("Catalog URL must be https.");
  return trimmed;
}
