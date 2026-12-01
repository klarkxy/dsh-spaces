/**
 * The space icon picker.
 *
 * It offers the avatar library, the known glyphs and a local image upload.
 * Avatar thumbnails render from the immutable static asset URLs; the picker
 * reports a discriminated selection and the form around it converts a chosen
 * avatar into the persisted data URL format only when the selection is
 * committed. The picker reports the pending and failed states of an upload
 * or an asset read so that the form can refuse to submit while a read is
 * still in flight.
 */

import React, { useEffect, useRef, useState, type ReactElement } from "react";
import { SPACE_AVATARS, defaultSpaceAvatar } from "../../../../../src/shared/space-avatars";
import { avatarDataUrl } from "../../../../../src/shared/avatar-data-url";
import { staticAssetUrl } from "../../../../../src/shared/static-asset-url";
import { readLocalIcon } from "../fit-icon";
import { isDataImageIcon, KNOWN_GLYPHS } from "../icons";
import { t, type WorkbenchLocale } from "../i18n";
import { SpaceGlyph } from "../space-glyph";

export type IconPickState = "idle" | "pending" | "failed";

/** `avatar` names an immutable library file; `custom` is the final icon field value. */
export type IconSelection = { kind: "avatar"; file: string } | { kind: "custom"; icon: string };

export function IconPicker({
  locale,
  value,
  selection: selectionProp,
  spaceId = "",
  onChange,
  onState,
}: {
  locale: WorkbenchLocale;
  value?: string;
  /** When set, the picker is controlled and remounts restore this selection. */
  selection?: IconSelection;
  spaceId?: string;
  onChange: (selection: IconSelection) => void;
  onState?: (state: IconPickState) => void;
}): ReactElement {
  const controlled = selectionProp !== undefined;
  const [internal, setInternal] = useState<IconSelection>(
    () => selectionProp ?? { kind: "custom", icon: value ?? "" },
  );
  const selection = controlled ? selectionProp : internal;
  const [avatarData, setAvatarData] = useState<ReadonlyMap<string, string> | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const onStateRef = useRef(onState);
  onStateRef.current = onState;

  const applySelection = (next: IconSelection): void => {
    if (!controlled) setInternal(next);
  };

  useEffect(() => {
    let cancelled = false;
    // The highlight compares the current icon against the avatars' persisted
    // data URL form; until every read finishes nothing is marked.
    void Promise.all(SPACE_AVATARS.map(async (avatar) => [avatar.file, await avatarDataUrl(avatar.file)] as const))
      .then((entries) => {
        if (!cancelled) setAvatarData(new Map(entries));
      })
      .catch(() => {
        if (!cancelled) setError(t(locale, "app.iconInvalid"));
      });
    return () => {
      cancelled = true;
    };
  }, [locale]);

  const publish = (next: IconSelection): void => {
    request.current += 1;
    setPending(false);
    setError(null);
    applySelection(next);
    onStateRef.current?.("idle");
    onChange(next);
  };

  const acceptFile = (file: File): void => {
    const id = ++request.current;
    setPending(true);
    setError(null);
    onStateRef.current?.("pending");
    void readLocalIcon(file).then((result) => {
      if (id !== request.current) return;
      setPending(false);
      if (!result.ok) {
        setError(t(locale, result.reason === "too-large" ? "app.iconTooLarge" : "app.iconInvalid"));
        onStateRef.current?.("failed");
        return;
      }
      applySelection({ kind: "custom", icon: result.icon });
      setError(null);
      onStateRef.current?.("idle");
      onChange({ kind: "custom", icon: result.icon });
    }).catch(() => {
      if (id !== request.current) return;
      setPending(false);
      setError(t(locale, "app.iconInvalid"));
      onStateRef.current?.("failed");
    });
  };

  const customIcon = selection.kind === "custom" ? selection.icon : "";
  const effectiveDataUrl = selection.kind === "avatar"
    ? avatarData?.get(selection.file) ?? null
    : isDataImageIcon(customIcon) ? customIcon
    : !customIcon || customIcon === "whale" ? avatarData?.get(defaultSpaceAvatar(spaceId).file) ?? null
    : null;
  const avatarPressed = (file: string): boolean => avatarData !== null && effectiveDataUrl !== null && avatarData.get(file) === effectiveDataUrl;

  return (
    <div
      className="dsh-wb-icon-picker"
      data-icon-picker="true"
      data-icon-kind={selection.kind}
      {...(selection.kind === "avatar" ? { "data-icon-file": selection.file } : {})}
    >
      <p>{t(locale, "create.avatars")}</p>
      <div className="dsh-wb-glyphs dsh-wb-avatars" role="group" aria-label={t(locale, "create.avatars")}>
        {SPACE_AVATARS.map(avatar => <button key={avatar.id} type="button" className="dsh-wb-rail-btn"
          title={avatar[locale]} aria-label={avatar[locale]}
          aria-pressed={avatarPressed(avatar.file)}
          onClick={() => publish({ kind: "avatar", file: avatar.file })}>
          <img className="dsh-wb-glyph-img" src={staticAssetUrl(avatar.file)} alt="" draggable={false} />
        </button>)}
      </div>
      <p>{t(locale, "create.glyph")}</p>
      <div className="dsh-wb-glyphs" role="group" aria-label={t(locale, "create.icon")}>
        {KNOWN_GLYPHS.filter(glyph => glyph !== "whale").map((glyph) => (
          <button
            key={glyph}
            type="button"
            className="dsh-wb-rail-btn"
            aria-pressed={selection.kind === "custom" && !isDataImageIcon(customIcon) && (customIcon || "whale") === glyph}
            aria-label={t(locale, `icon.${glyph}` as const)}
            onClick={() => publish({ kind: "custom", icon: glyph })}
          >
            <SpaceGlyph icon={glyph} />
          </button>
        ))}
      </div>
      <label className="dsh-wb-field">
        {t(locale, "create.upload")}
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
          disabled={pending}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.currentTarget.value = "";
            if (file) acceptFile(file);
          }}
        />
      </label>
      {pending ? <p role="status">{t(locale, "create.iconShrinking")}</p> : null}
      {error ? <p className="dsh-wb-alert" role="alert">{error}</p> : null}
      {selection.kind === "custom" && isDataImageIcon(selection.icon) ? (
        <span className="dsh-wb-icon-preview">
          <img className="dsh-wb-glyph-img" src={selection.icon} alt="" draggable={false} />
        </span>
      ) : null}
      <button type="button" className="dsh-wb-btn" onClick={() => publish({ kind: "custom", icon: "" })}>
        {t(locale, "icon.default")}
      </button>
    </div>
  );
}
