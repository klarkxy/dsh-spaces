import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  catalogKeys,
  en,
  t,
  zh,
} from "../../src/shared/i18n/index.ts";
import { interpolate, resolveUiLocale, systemLocaleTag } from "../../src/shared/i18n/locale.ts";
import { en as serverEn, zh as serverZh } from "../../src/shared/i18n/catalog/server.ts";
import { en as workbenchEn, zh as workbenchZh } from "../../src/shared/i18n/catalog/workbench.ts";
import { en as hostEn, zh as hostZh } from "../../src/shared/i18n/catalog/host.ts";
import { en as metaEn, zh as metaZh } from "../../src/shared/i18n/catalog/meta.ts";
import { readSettings, writeSettings } from "../../src/adapters/node/home/hub-settings.ts";
import { DEFAULT_HUB_SETTINGS } from "../../src/shared/types.ts";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("resolveUiLocale honors an explicit preference over the system", () => {
  assert.equal(resolveUiLocale("en", "zh-CN"), "en");
  assert.equal(resolveUiLocale("zh", "en-US"), "zh");
});

test("resolveUiLocale follows Chinese system tags and uses English elsewhere", () => {
  assert.equal(resolveUiLocale("system", "zh-CN"), "zh");
  assert.equal(resolveUiLocale("system", "zh-TW"), "zh");
  assert.equal(resolveUiLocale(undefined, "zh"), "zh");
  assert.equal(resolveUiLocale("system", "en-US"), "en");
  assert.equal(resolveUiLocale(undefined, "fr-FR"), "en");
});

test("systemLocaleTag prefers navigator languages and falls back to Intl without navigator", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { languages: ["zh-TW"], language: "en-US" },
    });
    assert.equal(systemLocaleTag(), "zh-TW");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: undefined });
    assert.equal(systemLocaleTag(), Intl.DateTimeFormat().resolvedOptions().locale || "en");
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
});

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

function assertCatalogPair(name: string, enCatalog: Record<string, string>, zhCatalog: Record<string, string>): void {
  const enKeys = Object.keys(enCatalog).sort();
  const zhKeys = Object.keys(zhCatalog).sort();
  assert.deepEqual(zhKeys, enKeys, `${name} key sets`);
  for (const key of enKeys) {
    assert.ok(enCatalog[key].length > 0, `empty ${name} en: ${key}`);
    assert.ok(zhCatalog[key].length > 0, `empty ${name} zh: ${key}`);
    assert.deepEqual(placeholders(zhCatalog[key]), placeholders(enCatalog[key]), `${name} placeholder mismatch: ${key}`);
  }
}

test("every catalog domain has identical key sets, non-empty text and matching placeholders", () => {
  assertCatalogPair("server", serverEn, serverZh);
  assertCatalogPair("workbench", workbenchEn, workbenchZh);
  assertCatalogPair("host", hostEn, hostZh);
  assertCatalogPair("meta", metaEn, metaZh);
  assert.deepEqual(catalogKeys().slice().sort(), Object.keys(serverEn).sort());
});

test("interpolate substitutes named placeholders", () => {
  assert.equal(interpolate("Hello {name}", { name: "Ada" }), "Hello Ada");
  assert.equal(interpolate("{count} pending", { count: 3 }), "3 pending");
  assert.equal(interpolate("keep {missing}", {}), "keep {missing}");
});

test("t uses the requested locale and interpolates placeholders", () => {
  assert.equal(t("errors.unknownProfile", { name: "coding" }, "en"), "Unknown space coding");
  assert.equal(t("errors.unknownProfile", { name: "coding" }, "zh"), "未知空间 coding");
  assert.equal(t("errors.pluginSpecInvalid", { spec: "pkg@1" }, "zh"), "插件 spec 不合法：pkg@1");
});

test("catalogs do not offer recovery actions", () => {
  const banned = /call recover first|restore a snapshot|needs recovery|pending recovery/i;
  for (const [key, text] of Object.entries(en)) {
    assert.doesNotMatch(text, banned, key);
  }
  for (const [key, text] of Object.entries(zh)) {
    assert.doesNotMatch(text, banned, key);
  }
});

test("name errors shown to users are human copy, not a regex", () => {
  for (const locale of ["en", "zh"] as const) {
    const message = t("errors.nameInvalid", undefined, locale);
    assert.ok(!message.includes("^"), locale);
    assert.ok(!message.includes("$"), locale);
    assert.ok(!message.includes("[a-z"), locale);
  }
});

test("runtime errors stay free of shell jargon and recovery offers", () => {
  assert.equal(t("errors.pluginSpecInvalid", { spec: "pkg@1.0.0" }, "en"), "Plugin spec is not allowed: pkg@1.0.0");
  assert.ok(!t("errors.stopFailed", { detail: "x" }, "en").toLowerCase().includes("profile"));
  assert.ok(!t("errors.portNotReady", undefined, "en").toLowerCase().includes("port"));
  assert.ok(!t("errors.portNotReady", undefined, "zh").includes("端口"));
  assert.ok(t("errors.portNotReady", undefined, "en").toLowerCase().includes("restart"));
  assert.ok(!/恢复|重试|重新安装/.test(t("errors.exitedUnexpectedly", undefined, "zh")));
});

test("settings persist locale and default missing values to system", () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-"));
  temps.push(home);
  const saved = writeSettings(home, { ...DEFAULT_HUB_SETTINGS, locale: "zh", theme: "light" });
  assert.equal(saved.locale, "zh");
  assert.equal(saved.theme, "light");
  const text = readFileSync(join(home, "hub", "settings.json"), "utf8");
  assert.match(text, /"locale": "zh"/);
  assert.match(text, /"theme": "light"/);
  assert.equal(readSettings(home).locale, "zh");
  assert.equal(readSettings(home).theme, "light");

  const other = mkdtempSync(join(tmpdir(), "dsh-spaces-"));
  temps.push(other);
  assert.equal(readSettings(other).locale, "system");
  assert.equal(readSettings(other).theme, "system");
});
