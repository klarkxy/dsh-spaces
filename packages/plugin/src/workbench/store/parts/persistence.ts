/**
 * The persistence glue of the workbench client.
 *
 * This part owns what survives a reload: the locale, the theme and the
 * selected space. The code moves unchanged from `workbench/store.ts`.
 */

import type { LocalePreference, ThemePreference } from "../../../../../../src/shared/types";
import type { WorkbenchLocale } from "../../i18n";
import { homeSelectionId, writePersist } from "../../persistence";
import { mapLocale } from "../errors";
import type { WorkbenchContext, WorkbenchParts } from "../context";

export class Persistence {
  private appliedClientDefaults = false;

  constructor(private readonly ctx: WorkbenchContext, parts: WorkbenchParts) {}

  setLocale = (locale: WorkbenchLocale): void => {
    this.ctx.patch({ locale });
    this.writePersist();
  };

  setTheme = (theme: ThemePreference): void => {
    this.ctx.patch({ theme });
    this.writePersist();
  };

  writePersist(): void {
    this.ctx.persistEmpty = false;
    writePersist(this.ctx.env.storage, {
      selectedId: this.ctx.ui.selected === "home" ? homeSelectionId() : this.ctx.ui.selected,
      locale: this.ctx.ui.locale,
      theme: this.ctx.ui.theme,
    });
  }

  applyClientDefaults(defaults: { locale: LocalePreference; theme: ThemePreference }): void {
    if (this.appliedClientDefaults || !this.ctx.persistEmpty) return;
    this.appliedClientDefaults = true;
    this.ctx.patch({
      locale: mapLocale(defaults.locale, this.ctx.env.systemLocaleTag()),
      theme: defaults.theme,
    });
    this.writePersist();
  }
}
