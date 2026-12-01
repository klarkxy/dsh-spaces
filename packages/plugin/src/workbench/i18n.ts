/** Workbench copy accessors backed by the shared workbench catalog. */
import { reportedOrFallback } from "../../../../src/shared/public-reason";
import { interpolate, resolveUiLocale, type UiLocale } from "../../../../src/shared/i18n/locale";
import { en, zh, type WorkbenchMessageKey as CatalogWorkbenchMessageKey } from "../../../../src/shared/i18n/catalog/workbench";

export type WorkbenchLocale = UiLocale;
export type WorkbenchMessageKey = CatalogWorkbenchMessageKey;

export const WORKBENCH_MESSAGES: Record<WorkbenchLocale, Record<WorkbenchMessageKey, string>> = {
  en,
  zh,
};

export function defaultWorkbenchLocale(systemTag?: string): WorkbenchLocale {
  return resolveUiLocale(undefined, systemTag);
}

function dateTimeLocaleTag(locale: WorkbenchLocale): string {
  return locale === "zh" ? "zh-CN" : "en";
}

/** Date and time in the reader's locale. */
export function formatDateTime(locale: WorkbenchLocale, iso: string): string {
  return new Intl.DateTimeFormat(dateTimeLocaleTag(locale), { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

/** A byte count as megabytes in the reader's locale. */
export function formatMegabytes(locale: WorkbenchLocale, bytes: number): string {
  const value = new Intl.NumberFormat(dateTimeLocaleTag(locale), { maximumFractionDigits: 1 }).format(bytes / 1048576);
  return `${value} MB`;
}

export function t(locale: WorkbenchLocale, key: WorkbenchMessageKey, vars?: Record<string, string>): string {
  return interpolate(WORKBENCH_MESSAGES[locale][key] ?? WORKBENCH_MESSAGES.en[key], vars);
}

const VAGUE_REASONS = new Set([
  "The workbench cannot complete this request.",
  "The workbench cannot accept this request.",
  "The workbench service could not complete this request.",
  "The workbench request failed.",
  "The job failed.",
  "The maintenance operation failed.",
  "工作台无法完成该请求。",
]);

const KNOWN_REASON_TO_KEY: Record<string, WorkbenchMessageKey> = {
  "The preview expired. Request a new preview.": "error.previewExpired",
  "The target changed. Request a new preview.": "error.targetChanged",
  "The preview belongs to another service epoch.": "error.epochChanged",
};

const ERROR_CODE_TO_KEY: Record<string, WorkbenchMessageKey> = {
  "workbench/read-only": "app.readOnlyError",
  "workbench/invalid-input": "app.invalidInput",
  "workbench/not-found": "app.notFound",
  "workbench/conflict": "app.conflict",
  "workbench/locked": "app.locked",
  "workbench/unavailable": "app.unavailable",
  "workbench/unsupported": "app.invalidInput",
  "workbench/not-cancellable": "app.notCancellable",
  "workbench/failed": "app.genericError",
  "workbench/recovery-required": "app.unavailable",
  "spaces/read-only": "app.readOnlyError",
  "spaces/invalid-input": "app.invalidInput",
  "spaces/not-found": "app.notFound",
  "spaces/locked": "app.locked",
  "spaces/unavailable": "app.unavailable",
  LLM_SPACE_BUSY: "llm.error.busy",
};

function summaryFor(locale: WorkbenchLocale, code: string | undefined): string {
  if (code && ERROR_CODE_TO_KEY[code]) return t(locale, ERROR_CODE_TO_KEY[code]);
  return t(locale, "app.genericError");
}

export function localizeError(
  locale: WorkbenchLocale,
  error: { code?: string | null; message?: string | null } | string | null | undefined,
): string {
  if (!error) return t(locale, "app.genericError");
  if (typeof error === "string") {
    if (ERROR_CODE_TO_KEY[error]) return t(locale, ERROR_CODE_TO_KEY[error]);
    const reported = reportedOrFallback(error, "");
    if (!reported || VAGUE_REASONS.has(reported)) return t(locale, "app.genericError");
    const reason = KNOWN_REASON_TO_KEY[reported] ? t(locale, KNOWN_REASON_TO_KEY[reported]) : reported;
    return `${t(locale, "app.genericError")}\n${t(locale, "app.errorReason", { reason })}`;
  }
  const code = error.code ?? undefined;
  const summary = summaryFor(locale, code);
  const reported = reportedOrFallback(error.message, "");
  if (!reported || reported === summary || VAGUE_REASONS.has(reported)) return summary;
  const english = code && ERROR_CODE_TO_KEY[code] ? t("en", ERROR_CODE_TO_KEY[code]) : "";
  if (reported === english) return summary;
  const reason = KNOWN_REASON_TO_KEY[reported] ? t(locale, KNOWN_REASON_TO_KEY[reported]) : reported;
  return `${summary}\n${t(locale, "app.errorReason", { reason })}`;
}
