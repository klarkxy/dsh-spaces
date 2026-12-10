/**
 * Space creation dialog.
 */

import React, { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { motion } from "motion/react";
import { springSoft } from "../../../../../src/shared/ui/motion";
import { SPACE_AVATARS } from "../../../../../src/shared/space-avatars";
import { avatarDataUrl } from "../../../../../src/shared/avatar-data-url";
import { RESERVED_PROFILE_NAMES, SPACE_NAME_RE, spaceIdFromName } from "../../../../../src/shared/types";
import { t } from "../i18n";
import type { CreateDialogMode, WorkbenchController, WorkbenchUiState } from "../store";
import { IconPicker, type IconPickState, type IconSelection } from "./icon-picker";
import { useModalDialog } from "./use-modal-dialog";

const MotionForm = motion.form;
const RESERVED_SPACE_NAMES = new Set<string>(RESERVED_PROFILE_NAMES);

export function deriveSpaceName(displayName: string, existingIds: ReadonlySet<string>): string {
  const trimmed = displayName.trim();
  if (!trimmed) return "";
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28)
    .replace(/-+$/g, "");
  if (ascii && SPACE_NAME_RE.test(ascii) && !RESERVED_SPACE_NAMES.has(ascii)) {
    if (!existingIds.has(spaceIdFromName(ascii))) return ascii;
    for (let suffix = 2; suffix < 1000; suffix += 1) {
      const candidate = `${ascii.slice(0, Math.max(1, 33 - String(suffix).length - 1))}-${suffix}`;
      if (SPACE_NAME_RE.test(candidate) && !existingIds.has(spaceIdFromName(candidate))) return candidate;
    }
  }
  for (let index = 1; index < 10000; index += 1) {
    const candidate = String(index);
    if (!existingIds.has(spaceIdFromName(candidate))) return candidate;
  }
  return "1";
}

export function CreateDialog({
  ui,
  controller,
  initialMode: _initialMode,
  initialTemplateId: _initialTemplateId,
  error,
}: {
  ui: WorkbenchUiState;
  controller: WorkbenchController;
  initialMode?: CreateDialogMode;
  initialTemplateId?: string;
  /** The failure of this form. The dialog stays open and shows it here. */
  error: string | null;
}): ReactElement {
  const locale = ui.locale;
  const panel = useRef<HTMLFormElement>(null);
  const modal = useModalDialog(panel, { onCancel: controller.closeOverlay });
  const [displayName, setDisplayName] = useState("");
  const [customName, setCustomName] = useState("");
  const [startAfterCreate, setStartAfterCreate] = useState(true);
  const [modelSource, setModelSource] = useState<"main" | "local">("main");
  const [iconSelection, setIconSelection] = useState<IconSelection>({ kind: "avatar", file: SPACE_AVATARS[0].file });
  const iconRef = useRef<IconSelection>(iconSelection);
  iconRef.current = iconSelection;
  const [iconConverting, setIconConverting] = useState(false);
  const [iconError, setIconError] = useState<string | null>(null);
  const base = "web" as const;
  const [version, setVersion] = useState("");
  const [catalog, setCatalog] = useState<{ base: string; versions: string[]; preferred: string | null } | null>(null);
  const [versionError, setVersionError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setCatalog(null);
    setVersion("");
    setVersionError(null);
    void controller.baseVersions(base).then(
      (result) => {
        if (!active) return;
        setCatalog(result);
        setVersion(result.preferred ?? "");
      },
      (reason) => {
        if (active) setVersionError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      active = false;
    };
  }, [controller, base]);

  const versionReady = catalog?.base === base && catalog.versions.includes(version);
  const iconState = useRef<IconPickState>("idle");
  const [iconBlocked, setIconBlocked] = useState(false);
  const onIconState = (state: IconPickState): void => {
    iconState.current = state;
    setIconBlocked(state !== "idle");
  };

  const existingIds = new Set((ui.state?.spaces ?? []).map((space) => space.id));
  const derivedName = deriveSpaceName(displayName, existingIds);
  const rawCustom = customName.trim().toLowerCase();
  const effectiveName = rawCustom !== "" ? rawCustom : derivedName;
  const nameInvalid =
    effectiveName.length > 0 &&
    (!SPACE_NAME_RE.test(effectiveName) || RESERVED_SPACE_NAMES.has(effectiveName));

  const globalBusy = controller.isGlobalBusy() || ui.commandPending;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (iconState.current !== "idle" || iconConverting || !versionReady || !effectiveName || nameInvalid) return;
    const selection = iconRef.current;
    const create = (icon: string): void => {
      controller.createSpace({
        name: effectiveName,
        displayName: displayName.trim() || undefined,
        icon,
        base: "web",
        baseVersion: version,
        startAfterCreate,
        modelSource,
      });
    };
    if (selection.kind === "avatar") {
      setIconConverting(true);
      setIconError(null);
      void avatarDataUrl(selection.file).then((icon) => {
        setIconConverting(false);
        create(icon);
      }).catch(() => {
        setIconConverting(false);
        setIconError(t(locale, "app.iconInvalid"));
      });
      return;
    }
    create(selection.icon);
  };

  return (
    <div className="dsh-wb-overlay">
      <MotionForm
        ref={panel}
        className="dsh-wb-dialog dsh-wb-create-dialog"
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dsh-wb-create-title"
        data-create-dialog="true"
        data-create-mode="blank"
        data-create-icon-kind={iconSelection.kind}
        {...(iconSelection.kind === "avatar" ? { "data-create-icon-file": iconSelection.file } : {})}
        onKeyDown={modal.onKeyDown}
        initial={{ opacity: 1, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={springSoft}
      >
        <h2 id="dsh-wb-create-title" className="dsh-wb-title">{t(locale, "create.title")}</h2>

        <div className="dsh-wb-create-fields">
          <label className="dsh-wb-field">
            {t(locale, "create.displayName")}
            <input
              name="displayName"
              autoComplete="off"
              data-autofocus="true"
              placeholder={t(locale, "create.displayNamePlaceholder")}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </label>
          {effectiveName && !nameInvalid ? (
            <p className="dsh-wb-muted" data-create-id-hint="true">
              {t(locale, "create.autoIdHint", { id: spaceIdFromName(effectiveName) })}
            </p>
          ) : null}
          <IconPicker
            locale={locale}
            selection={iconSelection}
            onChange={(selection) => {
              iconRef.current = selection;
              setIconSelection(selection);
            }}
            onState={onIconState}
          />
          {iconError ? <p className="dsh-wb-alert" role="alert">{iconError}</p> : null}
          <label className="dsh-wb-check">
            <input
              type="checkbox"
              name="startAfterCreate"
              checked={startAfterCreate}
              data-create-start-after="true"
              onChange={(event) => setStartAfterCreate(event.target.checked)}
            />
            {t(locale, "create.startAfter")}
          </label>
          <details className="dsh-wb-create-advanced" data-create-advanced="true">
            <summary>{t(locale, "create.advanced")}</summary>
            <div className="dsh-wb-create-advanced-body">
              <label className="dsh-wb-field">
                {t(locale, "create.name")}
                <input
                  name="name"
                  autoComplete="off"
                  maxLength={33}
                  spellCheck={false}
                  placeholder={derivedName || "writing"}
                  value={customName}
                  onChange={(event) => setCustomName(event.target.value)}
                  aria-invalid={nameInvalid || undefined}
                  aria-describedby={nameInvalid ? "dsh-wb-create-name-invalid" : undefined}
                />
                {nameInvalid ? (
                  <span id="dsh-wb-create-name-invalid" className="dsh-wb-muted" role="alert">
                    {t(locale, "app.nameInvalid")}
                  </span>
                ) : null}
              </label>
              <label className="dsh-wb-field">
                {t(locale, "create.webVersion")}
                <select
                  name="baseVersion"
                  value={versionReady ? version : ""}
                  onChange={(event) => setVersion(event.target.value)}
                  disabled={catalog?.base !== base}
                  required
                >
                  {!versionReady ? <option value="">{t(locale, "create.versionPending")}</option> : null}
                  {catalog?.base === base
                    ? catalog.versions.map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))
                    : null}
                </select>
              </label>
              <label className="dsh-wb-field">
                {t(locale, "create.modelSource")}
                <select
                  name="modelSource"
                  value={modelSource}
                  onChange={(event) =>
                    setModelSource(event.target.value === "local" ? "local" : "main")
                  }
                >
                  <option value="main">{t(locale, "create.mainModel")}</option>
                  <option value="local">{t(locale, "create.localModel")}</option>
                </select>
              </label>
            </div>
          </details>
          {versionError ? <p className="dsh-wb-alert" role="alert">{versionError}</p> : null}
          {error ? <p className="dsh-wb-alert" role="alert" data-create-error="true">{error}</p> : null}
        </div>

        {controller.hasActiveJobs() ? (
          <p className="dsh-wb-muted" role="status" data-create-busy="true">{t(locale, "create.busy")}</p>
        ) : null}
        <div className="dsh-wb-actions">
          <button type="button" className="dsh-wb-btn" onClick={controller.closeOverlay}>
            {t(locale, "app.cancel")}
          </button>
          <button
            type="submit"
            className="dsh-wb-btn primary"
            disabled={globalBusy || iconBlocked || iconConverting || !versionReady || !effectiveName || nameInvalid}
          >
            {t(locale, "app.create")}
          </button>
        </div>
      </MotionForm>
    </div>
  );
}
