import type { ThemePreference } from "../../../../src/shared/types";
import { defaultWorkbenchLocale, type WorkbenchLocale } from "./i18n";

export const WORKBENCH_STORAGE_KEY = "dsh-spaces.workbench.ui";
const STORAGE_PROBE_KEY = "dsh-spaces.storage-probe";

export interface WorkbenchPersist {
  selectedId: string | null;
  locale: WorkbenchLocale;
  theme: ThemePreference;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const probedStorage = new WeakMap<StorageLike, StorageLike>();
const HOME_ID = "__home__";

export function homeSelectionId(): string {
  return HOME_ID;
}

export function isHomeSelection(id: string | null): boolean {
  return id === null || id === HOME_ID;
}

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function isStorageQuotaError(error: unknown): boolean {
  return !!error && typeof error === "object" && (
    ("name" in error && error.name === "QuotaExceededError") ||
    ("code" in error && (error.code === 22 || error.code === 1014))
  );
}

function quotaTolerantStorage(storage: StorageLike): StorageLike {
  const wrapper: StorageLike = {
    getItem: (key) => storage.getItem(key),
    setItem: (key, value) => {
      try {
        storage.setItem(key, value);
      } catch (error) {
        if (!isStorageQuotaError(error)) throw error;
      }
    },
  };
  probedStorage.set(storage, wrapper);
  return wrapper;
}

export function defaultStorage(): StorageLike {
  try {
    const storage = globalThis.localStorage;
    if (typeof storage?.getItem === "function" && typeof storage.setItem === "function") {
      const cached = probedStorage.get(storage);
      if (cached) return cached;
      const previous = storage.getItem(STORAGE_PROBE_KEY);
      if (typeof storage.removeItem === "function") {
        try {
          storage.setItem(STORAGE_PROBE_KEY, "");
        } catch (error) {
          if (isStorageQuotaError(error)) return quotaTolerantStorage(storage);
          throw error;
        }
        if (previous === null) storage.removeItem(STORAGE_PROBE_KEY);
        else storage.setItem(STORAGE_PROBE_KEY, previous);
      }
      return quotaTolerantStorage(storage);
    }
  } catch {
    /* ignore */
  }
  return memoryStorage();
}

function parseTheme(value: unknown): ThemePreference {
  if (value === "light" || value === "dark" || value === "system") return value;
  return "system";
}

export function persistWasEmpty(storage: StorageLike): boolean {
  const raw = storage.getItem(WORKBENCH_STORAGE_KEY);
  return raw === null || raw === "";
}

export function readPersist(storage: StorageLike, systemTag?: string): WorkbenchPersist {
  const raw = storage.getItem(WORKBENCH_STORAGE_KEY);
  if (!raw) return { selectedId: HOME_ID, locale: defaultWorkbenchLocale(systemTag), theme: "system" };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const locale: WorkbenchLocale = parsed.locale === "en" || parsed.locale === "zh" ? parsed.locale : defaultWorkbenchLocale(systemTag);
    const selectedId =
      typeof parsed.selectedId === "string" && parsed.selectedId.length > 0
        ? parsed.selectedId
        : HOME_ID;
    return { selectedId, locale, theme: parseTheme(parsed.theme) };
  } catch {
    return { selectedId: HOME_ID, locale: defaultWorkbenchLocale(systemTag), theme: "system" };
  }
}

/** Persist only selectedId, locale and theme. Never store URLs, tokens, archives, paths or secrets. */
export function writePersist(storage: StorageLike, persist: WorkbenchPersist): void {
  const payload: WorkbenchPersist = {
    selectedId: persist.selectedId,
    locale: persist.locale === "en" ? "en" : "zh",
    theme: parseTheme(persist.theme),
  };
  storage.setItem(WORKBENCH_STORAGE_KEY, JSON.stringify(payload));
}

export function persistLooksSafe(raw: string | null): boolean {
  if (!raw) return true;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const keys = Object.keys(parsed);
    return keys.every((key) => key === "selectedId" || key === "locale" || key === "theme");
  } catch {
    return false;
  }
}
