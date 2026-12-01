import { resolveUiLocale, type UiLocale } from "../../../../../src/shared/i18n/locale";
import { en, zh } from "../../../../../src/shared/i18n/catalog/host";

/** Every user-facing string of the guide panel, portable host shell and Desktop native shell. */
export type HostTexts = typeof en;

const texts: Record<UiLocale, HostTexts> = { en, zh };

/** The host-shell words for the current browser locale unless a locale is explicit. */
export function hostTexts(locale: UiLocale = resolveUiLocale()): HostTexts {
  return texts[locale];
}
