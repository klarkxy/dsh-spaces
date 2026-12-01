/**
 * The import section of the space template page. Only `.dshspace` share
 * archives are accepted; anything else is reported as unknown.
 */
import React, { useState, type ReactElement } from "react";
import { MAX_WORKBENCH_SHARE_BASE64 } from "../../../../../src/shared/workbench-product";
import { InlineErrors } from "../inline-error";
import { t, type WorkbenchLocale } from "../i18n";
import type { WorkbenchController, WorkbenchUiState } from "../store";
import { detectTemplateFile, formatFileSize } from "./detect";
import { TemplateDropZone } from "./drop-zone";
import { TemplatesError } from "./errors";

export function TemplatesImportSection({
  ui,
  controller,
}: {
  ui: WorkbenchUiState;
  controller: WorkbenchController;
}): ReactElement {
  const locale = ui.locale;
  const [file, setFile] = useState<{ name: string; size: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const take = (selected: File): void => {
    setFile({ name: selected.name, size: selected.size });
    setError(null);
    void importTemplateFile(selected, controller, locale, setError, () => undefined);
  };

  return (
    <section
      className="dsh-wb-templates-section"
      data-templates-panel="import"
      role="tabpanel"
      aria-label={t(locale, "templates.section.import")}
    >
      <h3 className="dsh-wb-title">{t(locale, "templates.section.import")}</h3>
      <TemplateDropZone locale={locale} onFile={take} />
      {file ? (
        <p className="dsh-wb-muted" data-templates-file="true">
          {t(locale, "templates.drop.selected")}: {file.name} · {formatFileSize(file.size)}
        </p>
      ) : null}
      {error ? <TemplatesError message={error} /> : null}
      <InlineErrors ui={ui} origin="templates:import" />
    </section>
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** Read the picked share archive and send it to the import preview. */
export async function importTemplateFile(
  file: File,
  controller: WorkbenchController,
  locale: WorkbenchLocale,
  onError: (message: string) => void,
  onReady: () => void = () => undefined,
): Promise<void> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (detectTemplateFile(file.name, bytes) !== "share-archive") {
      onError(t(locale, "templates.drop.unknown"));
      return;
    }
    const base64 = bytesToBase64(bytes);
    if (base64.length > MAX_WORKBENCH_SHARE_BASE64) {
      onError(t(locale, "templates.drop.tooLarge"));
      return;
    }
    controller.previewImportArchive(base64, file.name);
    onReady();
  } catch (failure) {
    controller.reportFailure(failure);
  }
}
