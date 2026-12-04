import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { SPACE_AVATARS, DESKTOP_AVATAR_FILE, DESKTOP_AVATAR_URL, defaultSpaceAvatar } from "../../src/shared/space-avatars.ts";
import { BRAND_IMAGE_FILE, DESKTOP_BRAND_IMAGE_URL } from "../../src/shared/brand-artwork.ts";
import { setStaticAssetResolver, staticAssetUrl } from "../../src/shared/static-asset-url.ts";
import { avatarDataUrl } from "../../src/shared/avatar-data-url.ts";
import { sanitizeSpaceIcon } from "../../src/shared/space-icon.ts";
import { parsePortalSnapshot } from "../../src/shared/space-host.ts";
import { validateWorkbenchIcon } from "../../packages/plugin/src/workbench/icons.ts";
import { SpaceGlyph } from "../../packages/plugin/src/workbench/space-glyph.tsx";
import { IconPicker } from "../../packages/plugin/src/workbench/components.tsx";
import { commitAvatarIcon } from "../../packages/plugin/src/workbench/view/dialogs.tsx";
import type { IconSelection } from "../../packages/plugin/src/workbench/view/icon-picker.tsx";
import { NativeHostController } from "../../packages/plugin/src/client/ui/native-controller.ts";
import { NativeHostShell } from "../../packages/plugin/src/client/ui/native-shell.tsx";
import staticAssets from "../../src/shared/static-assets.json";

setStaticAssetResolver(file => `/test-assets/${file}`);

// Node has Blob but no FileReader; the shim reproduces the one readAsDataURL
// path the conversion helper uses so the test exercises everything else.
class FileReaderShim {
  error: Error | null = null;
  result: string | null = null;
  onerror: (() => void) | null = null;
  onload: (() => void) | null = null;
  readAsDataURL(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = `data:${blob.type || "image/webp"};base64,${Buffer.from(buffer).toString("base64")}`;
      this.onload?.();
    }).catch((error) => {
      this.error = error instanceof Error ? error : new Error(String(error));
      this.onerror?.();
    });
  }
}
if (typeof globalThis.FileReader === "undefined") {
  (globalThis as Record<string, unknown>).FileReader = FileReaderShim;
}

function resourceBytes(file: string): Buffer {
  if (file.startsWith("space-avatars/")) {
    return readFileSync(`resources/space-avatars/${file.slice("space-avatars/".length).replace(/\.[a-f0-9]{12}\.webp$/, ".webp")}`);
  }
  return readFileSync("resources/brand.webp");
}

function dataUrlFor(file: string): string {
  return `data:image/webp;base64,${resourceBytes(file).toString("base64")}`;
}

test("20 unique avatar assets carry their SHA-1 content hash in the file name", () => {
  assert.equal(SPACE_AVATARS.length, 20);
  assert.equal(new Set(SPACE_AVATARS.map(a => a.file)).size, 20);
  assert.equal(new Set(SPACE_AVATARS.map(a => a.id)).size, 20);
  for (const avatar of SPACE_AVATARS) {
    assert.match(avatar.file, /^space-avatars\/[-a-z0-9]+\.[a-f0-9]{12}\.webp$/);
    const digest = createHash("sha1").update(resourceBytes(avatar.file)).digest("hex").slice(0, 12);
    assert.ok(avatar.file.includes(`.${digest}.`), `${avatar.file} hash matches its resource bytes`);
  }
  assert.match(DESKTOP_AVATAR_FILE, /^space-avatars\/desktop-maid\.[a-f0-9]{12}\.webp$/);
  assert.match(BRAND_IMAGE_FILE, /^brand\.[a-f0-9]{12}\.webp$/);
  const manifest = new Set(staticAssets.files);
  for (const file of [...SPACE_AVATARS.map(a => a.file), DESKTOP_AVATAR_FILE, BRAND_IMAGE_FILE]) {
    assert.ok(manifest.has(file), `static-assets.json lists ${file}`);
  }
  assert.equal(manifest.size, 22);
});

test("inline Desktop artwork matches the packaged WebPs", () => {
  assert.equal(DESKTOP_AVATAR_URL, dataUrlFor(DESKTOP_AVATAR_FILE));
  assert.equal(DESKTOP_BRAND_IMAGE_URL, dataUrlFor(BRAND_IMAGE_FILE));
});
import "../support/static-assets";

test("avatar conversion produces the persisted data URL format through fetch", async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const match = /^\/test-assets\/(.+)$/.exec(url);
    if (!match) return new Response("no", { status: 404 });
    return new Response(new Uint8Array(resourceBytes(match[1]!)), { status: 200 });
  }) as typeof fetch;
  try {
    for (const avatar of SPACE_AVATARS.slice(0, 3)) {
      const icon = await avatarDataUrl(avatar.file);
      assert.ok(icon.startsWith("data:image/webp;base64,"));
      assert.deepEqual(validateWorkbenchIcon(icon), { ok: true, icon });
      assert.equal(sanitizeSpaceIcon(icon), icon);
      const snapshot = { serviceEpoch: "a".repeat(64), managerId: "hub", spaces: [{ id: "alpha", displayName: "Alpha", status: "running", generation: 1, icon }] };
      assert.deepEqual(parsePortalSnapshot(JSON.parse(JSON.stringify(snapshot))), snapshot);
    }
    assert.equal(calls.length, 3);
    assert.ok(calls[0]!.startsWith("/test-assets/space-avatars/"));
    await assert.rejects(avatarDataUrl("space-avatars/nonexistent.000000000000.webp"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("glyphs render asset URLs through the installed resolver", () => {
  const desktop = renderToStaticMarkup(<SpaceGlyph spaceId="desktop" icon="" />);
  assert.ok(desktop.includes(staticAssetUrl(DESKTOP_AVATAR_FILE)));
  const alpha = renderToStaticMarkup(<SpaceGlyph spaceId="alpha" />);
  assert.ok(alpha.includes(staticAssetUrl(defaultSpaceAvatar("alpha").file)));
  assert.ok(!alpha.includes("data:image"));
  assert.equal(defaultSpaceAvatar("alpha"), defaultSpaceAvatar("alpha"));
  assert.notEqual(defaultSpaceAvatar("alpha"), defaultSpaceAvatar("beta"));
  const custom = renderToStaticMarkup(<SpaceGlyph spaceId="alpha" icon={dataUrlFor(SPACE_AVATARS[3]!.file)} />);
  assert.ok(custom.includes("data:image/webp;base64,"));
});

test("picker exposes twenty named avatars as static asset images with nothing marked before the highlight load", () => {
  const html = renderToStaticMarkup(<IconPicker locale="zh" value="" onChange={() => {}} />);
  for (const avatar of SPACE_AVATARS) {
    assert.ok(html.includes('aria-label="' + avatar.zh + '"'));
    assert.ok(html.includes(staticAssetUrl(avatar.file)), `picker renders ${avatar.file} through the resolver`);
  }
  assert.equal((html.match(/aria-pressed="true"/g) ?? []).length, 0);
  assert.ok(!html.includes(staticAssetUrl(DESKTOP_AVATAR_FILE)));
  assert.ok(!html.includes("data:image/webp;base64,"));
});

test("a controlled picker remount restores the parent avatar selection", () => {
  const chosen: IconSelection = { kind: "avatar", file: SPACE_AVATARS[3]!.file };
  const picker = (mode: "blank" | "template") => renderToStaticMarkup(
    mode === "blank"
      ? <IconPicker locale="zh" selection={chosen} onChange={() => {}} />
      : <div data-create-mode="template" data-create-icon-file={chosen.file} />,
  );
  const blank = picker("blank");
  assert.ok(blank.includes('data-icon-kind="avatar"'));
  assert.ok(blank.includes(`data-icon-file="${chosen.file}"`));
  assert.ok(!blank.includes(`data-icon-file="${SPACE_AVATARS[0]!.file}"`) || chosen.file === SPACE_AVATARS[0]!.file);
  const template = picker("template");
  assert.equal(template.includes("data-icon-picker"), false);
  assert.ok(template.includes(`data-create-icon-file="${chosen.file}"`));
  const restored = picker("blank");
  assert.ok(restored.includes(`data-icon-file="${chosen.file}"`));
  assert.ok(restored.includes(staticAssetUrl(chosen.file)));
});

test("avatar icon save unblocks after the space update fails", async () => {
  const blocked: boolean[] = [];
  let convertError = false;
  let updated: string | null = null;
  await commitAvatarIcon({
    convert: async () => "data:image/webp;base64,abc",
    update: (icon) => {
      updated = icon;
      throw new Error("update failed");
    },
    onBlocked: (value) => {
      blocked.push(value);
    },
    onConvertError: () => {
      convertError = true;
    },
  });
  assert.equal(updated, "data:image/webp;base64,abc");
  assert.equal(convertError, false);
  assert.deepEqual(blocked, [true, false]);
});

test("avatar icon save unblocks when conversion itself fails", async () => {
  const blocked: boolean[] = [];
  let convertError = false;
  let updated = false;
  await commitAvatarIcon({
    convert: async () => {
      throw new Error("convert failed");
    },
    update: () => {
      updated = true;
    },
    onBlocked: (value) => {
      blocked.push(value);
    },
    onConvertError: () => {
      convertError = true;
    },
  });
  assert.equal(updated, false);
  assert.equal(convertError, true);
  assert.deepEqual(blocked, [true, false]);
});

test("desktop stays first and outside the scrollable native space list", () => {
  const controller = new NativeHostController({} as never, {} as never);
  Object.assign(controller, { state: { phase: "ready", selected: "current", pending: null, error: null, guide: false,
    inventory: { serviceEpoch: "a".repeat(64), managerId: "hub", spaces: [
      { id: "alpha", displayName: "Alpha", status: "running", generation: 1, icon: dataUrlFor(SPACE_AVATARS[2]!.file) },
      { id: "desktop", displayName: "Desktop duplicate", status: "running", generation: 1 },
    ] } } });
  const html = renderToStaticMarkup(<NativeHostShell controller={controller} />);
  assert.ok(html.indexOf('data-pinned="true"') < html.indexOf('class="dsh-host-rail-list"'));
  assert.equal((html.match(/data-space-id="desktop"/g) ?? []).length, 1);
  assert.ok(!html.includes("Desktop duplicate"));
});
