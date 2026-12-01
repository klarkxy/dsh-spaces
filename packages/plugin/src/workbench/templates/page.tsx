import React, { type ReactElement } from "react";
import { FadeIn, springSoft, StaggerItem, StaggerList } from "../../../../../src/shared/ui/motion";
import { EmptyState } from "../empty-state";
import { PressableButton } from "../feature-motion";
import { InlineErrors } from "../inline-error";
import { t } from "../i18n";
import { ProductOutcomeCard } from "../product-ui";
import type { WorkbenchController, WorkbenchUiState } from "../store";

export type TemplatesSection = "create" | "import" | "export";

export function SpaceTemplatesPage({
  ui,
  controller,
}: {
  ui: WorkbenchUiState;
  controller: WorkbenchController;
  initialSection?: TemplatesSection;
}): ReactElement {
  const locale = ui.locale;
  const writable = controller.canMutate();
  const busy = controller.isGlobalBusy() || ui.commandPending;
  return (
    <div className="dsh-wb-templates" data-templates="true">
      <FadeIn as="h2" className="dsh-wb-title">{t(locale, "templates.title")}</FadeIn>
      <InlineErrors ui={ui} origin="templates" />
      {ui.templatesStatus === "loading" ? <p role="status" className="dsh-wb-muted">{t(locale, "app.loading")}</p> : null}
      {ui.templatesStatus === "error" ? (
        <p className="dsh-wb-alert" role="alert">{ui.readError.templates ?? t(locale, "app.genericError")}</p>
      ) : null}
      {ui.templates.length === 0 && ui.templatesStatus !== "loading" ? (
        <div data-templates-empty="true">
          <EmptyState
            testId="templates"
            title={t(locale, "templates.emptySaved")}
            hint={t(locale, "templates.emptySavedHint")}
            action={
              <PressableButton type="button" className="dsh-wb-btn primary" disabled={!writable} onClick={() => controller.openCreate()}>
                {t(locale, "app.newSpace")}
              </PressableButton>
            }
          />
        </div>
      ) : null}
      {ui.templates.length > 0 ? (
        <StaggerList as="ul" className="dsh-wb-template-list" step={0.04}>
          {ui.templates.map((row, index) => (
            <StaggerItem key={row.id} as="li" className="dsh-wb-template-item" transition={{ ...springSoft, delay: index * 0.04 }}>
              <div className="dsh-wb-template-card" data-template-card="true" data-template-id={row.id}>
                <div className="dsh-wb-template-card-body">
                  <strong>{row.displayName || row.name}</strong>
                  {row.displayName && row.displayName !== row.name ? <p className="dsh-wb-muted">{row.name}</p> : null}
                  <p className="dsh-wb-muted">
                    {t(locale, "templates.pluginCount", { count: String(row.plugins.length) })}
                    {row.plugins.length > 0 ? ` · ${row.plugins.map((plugin) => plugin.packageName).join(", ")}` : ""}
                  </p>
                </div>
                <div className="dsh-wb-actions">
                  <PressableButton
                    type="button"
                    className="dsh-wb-btn primary"
                    disabled={!writable}
                    data-template-use={row.id}
                    onClick={() => controller.openCreate({ mode: "template", templateId: row.id })}
                  >
                    {t(locale, "templates.useTemplate")}
                  </PressableButton>
                  <PressableButton
                    type="button"
                    className="dsh-wb-btn danger"
                    disabled={!writable || busy}
                    data-template-delete={row.id}
                    onClick={() => controller.deleteTemplate(row.id)}
                  >
                    {t(locale, "templates.delete")}
                  </PressableButton>
                </div>
              </div>
            </StaggerItem>
          ))}
        </StaggerList>
      ) : null}
      <ProductOutcomeCard locale={locale} outcome={ui.lastProductOutcome} />
    </div>
  );
}
