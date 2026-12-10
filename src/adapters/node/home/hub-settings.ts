import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_HUB_SETTINGS,
  inferPackageSource,
  type HubSettings,
  type LocalePreference,
  type PackageSource,
  type ThemePreference,
} from "../../../shared/types";
import { t } from "../../../shared/i18n";
import { atomicWrite } from "../atomic";
import { statFingerprint } from "../stat-fingerprint";
import { assertNotRealHome } from "./home-guard";

const MAX_SETTINGS_CACHE_ENTRIES = 32;
const settingsCache = new Map<string, { key: string; value: HubSettings }>();
const rawSettingsCache = new Map<string, { key: string; raw: Record<string, unknown> }>();

function normalizedSettingsPath(dshHome: string): string {
  return resolve(settingsPath(dshHome));
}

export function invalidateSettingsCache(dshHome?: string): void {
  if (!dshHome) {
    settingsCache.clear();
    rawSettingsCache.clear();
    return;
  }
  const key = normalizedSettingsPath(dshHome);
  settingsCache.delete(key);
  rawSettingsCache.delete(key);
}

function parsePackageSource(value: unknown): PackageSource {
  if (value === "china" || value === "official") return value;
  return inferPackageSource();
}

function parseLocale(value: unknown): LocalePreference {
  if (value === "system" || value === "en" || value === "zh") return value;
  return DEFAULT_HUB_SETTINGS.locale;
}

function parseTheme(value: unknown): ThemePreference {
  if (value === "system" || value === "light" || value === "dark") return value;
  return DEFAULT_HUB_SETTINGS.theme;
}

export function parseCatalogUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? trimmed : "";
  } catch {
    return "";
  }
}

export function settingsPath(dshHome: string): string {
  return join(dshHome, "hub", "settings.json");
}

export function readRawSettingsRecord(dshHome: string): { raw: Record<string, unknown>; missing: boolean } {
  const path = normalizedSettingsPath(dshHome);
  if (!existsSync(path)) {
    rawSettingsCache.delete(path);
    settingsCache.delete(path);
    return { raw: {}, missing: true };
  }
  const key = statFingerprint(path);
  if (key) {
    const hit = rawSettingsCache.get(path);
    if (hit && hit.key === key) {
      return { raw: structuredClone(hit.raw), missing: false };
    }
  } else {
    rawSettingsCache.delete(path);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    rawSettingsCache.delete(path);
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
    if (key) {
      if (rawSettingsCache.size >= MAX_SETTINGS_CACHE_ENTRIES) rawSettingsCache.clear();
      rawSettingsCache.set(path, { key, raw: structuredClone(raw) });
    }
    return { raw: structuredClone(raw), missing: false };
  } catch {
    rawSettingsCache.delete(path);
    throw new Error("Home settings JSON is invalid. Original bytes were left unchanged.");
  }
}

export function readSettings(dshHome: string): HubSettings {
  assertNotRealHome(dshHome);
  const path = normalizedSettingsPath(dshHome);
  const key = statFingerprint(path);
  if (!key) {
    settingsCache.delete(path);
    rawSettingsCache.delete(path);
    return { ...DEFAULT_HUB_SETTINGS };
  }
  const hit = settingsCache.get(path);
  if (hit && hit.key === key) {
    return { ...hit.value };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<HubSettings>;
    const portStart = Number(parsed.portStart) || DEFAULT_HUB_SETTINGS.portStart;
    const portEnd = Number(parsed.portEnd) || DEFAULT_HUB_SETTINGS.portEnd;
    const value: HubSettings = {
      portStart,
      portEnd: portEnd >= portStart ? portEnd : portStart,
      packageSource: parsePackageSource(parsed.packageSource),
      locale: parseLocale(parsed.locale),
      theme: parseTheme(parsed.theme),
      catalogUrl: parseCatalogUrl(parsed.catalogUrl),
      restoreRunningSpacesOnLaunch: parsed.restoreRunningSpacesOnLaunch !== false,
    };
    if (settingsCache.size >= MAX_SETTINGS_CACHE_ENTRIES) settingsCache.clear();
    settingsCache.set(path, { key, value });
    return { ...value };
  } catch {
    settingsCache.delete(path);
    return { ...DEFAULT_HUB_SETTINGS };
  }
}

export function writeSettings(dshHome: string, settings: HubSettings): HubSettings {
  assertNotRealHome(dshHome);
  if (settings.portEnd < settings.portStart) {
    throw new Error(t("errors.portEndRange"));
  }
  if (settings.portStart < 1024 || settings.portEnd > 65535) {
    throw new Error(t("errors.portBounds"));
  }
  const next: HubSettings = {
    portStart: Math.floor(settings.portStart),
    portEnd: Math.floor(settings.portEnd),
    packageSource: parsePackageSource(settings.packageSource),
    locale: parseLocale(settings.locale),
    theme: parseTheme(settings.theme),
    catalogUrl: parseCatalogUrl(settings.catalogUrl),
    restoreRunningSpacesOnLaunch: settings.restoreRunningSpacesOnLaunch !== false,
  };
  const path = normalizedSettingsPath(dshHome);
  invalidateSettingsCache(dshHome);
  atomicWrite(path, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
