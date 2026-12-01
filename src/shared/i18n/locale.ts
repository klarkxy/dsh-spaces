import type { LocalePreference } from "../types";

export type UiLocale = "zh" | "en";
export type MessageParams = Record<string, string | number>;

/** The browser or operating-system language tag, guarded for non-DOM runtimes. */
export function systemLocaleTag(): string {
  const nav = (globalThis as { navigator?: { languages?: unknown; language?: unknown } }).navigator;
  if (nav) {
    if (Array.isArray(nav.languages) && typeof nav.languages[0] === "string" && nav.languages[0]) {
      return nav.languages[0];
    }
    if (typeof nav.language === "string" && nav.language) return nav.language;
  }
  return Intl.DateTimeFormat().resolvedOptions().locale || "en";
}

function localeFromTag(tag: string): UiLocale {
  return /^zh([-_]|$)/i.test(tag) ? "zh" : "en";
}

/** Explicit en/zh wins; `system` or absence follows the browser or OS language. */
export function resolveUiLocale(preference?: LocalePreference | UiLocale, systemTag?: string): UiLocale {
  if (preference === "en" || preference === "zh") return preference;
  return localeFromTag(systemTag ?? systemLocaleTag());
}

/** The one placeholder interpolation rule shared by every catalog. */
export function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}
