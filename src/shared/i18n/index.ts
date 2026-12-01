import type { LocalePreference } from "../types";
import { interpolate, resolveUiLocale, type MessageParams, type UiLocale } from "./locale";
import { en, zh, type ServerMessageKey } from "./catalog/server";

export type MessageKey = ServerMessageKey;
export type Messages = Record<MessageKey, string>;
export type { LocalePreference, MessageParams, UiLocale };
export { en, zh, interpolate, resolveUiLocale };

const dictionaries: Record<UiLocale, Messages> = { en, zh };

let currentLocale: UiLocale = resolveUiLocale();

export function setLocale(locale: UiLocale): UiLocale {
  currentLocale = locale;
  return currentLocale;
}

export function applyAppLocale(preference: LocalePreference, systemLocale?: string): UiLocale {
  return setLocale(resolveUiLocale(preference, systemLocale));
}

/** Node-side process messages; the process locale defaults to the system locale. */
export function t(key: MessageKey, params?: MessageParams, locale: UiLocale = currentLocale): string {
  const template = dictionaries[locale][key] ?? dictionaries.en[key] ?? key;
  return interpolate(template, params);
}

export function catalogKeys(): MessageKey[] {
  return Object.keys(en) as MessageKey[];
}
