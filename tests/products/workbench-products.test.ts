import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { HomeOperationLock } from "../../src/adapters/node/home/home-operation-lock.ts";
import { WorkbenchProductService, type WorkbenchProductPorts } from "../../src/adapters/node/products/workbench-products.ts";
import type { WorkbenchJobContext } from "../../src/adapters/node/maintenance/workbench-jobs.ts";
import type { WorkbenchSpace } from "../../src/shared/workbench.ts";
import {
  type WorkbenchHomeSettings,
  type WorkbenchProductObservation,
} from "../../src/shared/workbench-product.ts";
import { DEFAULT_HUB_SETTINGS } from "../../src/shared/types.ts";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-products-"));
  temps.push(dir);
  mkdirSync(join(dir, "hub"), { recursive: true });
  mkdirSync(join(dir, "profiles"), { recursive: true });
  return dir;
}

function writeProfile(
  dshHome: string,
  name: string,
  bundles: string[],
  dependencies: Record<string, string>,
  resolved: Record<string, string> = {},
): void {
  const dir = join(dshHome, "profiles", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      dependencies,
      dsh: { profile: { bundles } },
    }),
  );
  for (const [pkg, version] of Object.entries(resolved)) {
    const pkgDir = join(dir, "node_modules", ...pkg.split("/"));
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkg, version }));
  }
}

function jobCtx(): { ctx: WorkbenchJobContext; recorded: unknown[] } {
  const recorded: unknown[] = [];
  return {
    recorded,
    ctx: {
      signal: new AbortController().signal,
      phase() {},
      message() {},
      cancellable() {},
      result(value) {
        recorded.push(value);
      },
    },
  };
}

function observation(epoch = "epoch-1"): WorkbenchProductObservation {
  return { serviceEpoch: epoch, expectedRevision: "rev-1" };
}

function space(id: string, extra: Partial<WorkbenchSpace> = {}): WorkbenchSpace {
  return {
    id,
    displayName: id,
    isHost: false,
    hasWebApp: true,
    icon: "box",
    status: "stopped",
    generation: 1,
    managed: true,
    dshVersion: null, startWithDesktop: false,
    ...extra,
  };
}

function createService(
  dshHome: string,
  overrides: Partial<WorkbenchProductPorts> & {
    spaces?: WorkbenchSpace[];
    created?: string[];
    installed?: string[];
    epoch?: string;
    now?: () => Date;
  } = {},
): WorkbenchProductService {
  const spaces = overrides.spaces ?? [space("coding")];
  const created = overrides.created ?? [];
  const installed = overrides.installed ?? [];
  const lock = new HomeOperationLock(dshHome);
  const ports: WorkbenchProductPorts = {
    home: dshHome,
    observation: overrides.observation ?? (() => observation(overrides.epoch)),
    settingsObservation: overrides.settingsObservation,
    managerId: overrides.managerId ?? (() => "manager"),
    listSpaces: overrides.listSpaces ?? (() => spaces),
    createSpace:
      overrides.createSpace ??
      (async (input) => {
        created.push(input.name);
        spaces.push(space(input.name, { displayName: input.displayName || input.name }));
      }),
    installPlugin:
      overrides.installPlugin ??
      (async (_spaceId, spec) => {
        installed.push(spec);
      }),
    diagnostics:
      overrides.diagnostics ??
      ((spaceId) => ({
        spaceId,
        status: "stopped",
        logs: [],
        backups: [],
      })),
    withWrite: overrides.withWrite ?? ((label, action) => lock.run(label, action)),
    settingsChanged: overrides.settingsChanged,
    now: overrides.now,
    fetchImpl: overrides.fetchImpl,
    packGit: overrides.packGit,
    writePatch: overrides.writePatch,
  };
  return new WorkbenchProductService(ports);
}

test("settings read returns client defaults and update preserves locale, theme, and unknown fields", async () => {
  const dir = home();
  writeFileSync(
    join(dir, "hub", "settings.json"),
    `${JSON.stringify({
      portStart: 3100,
      portEnd: 3199,
      quitBehavior: "keep",
      extraFlag: true,
      locale: "zh",
      theme: "dark",
      packageSource: "official",
      catalogUrl: "",
      restoreRunningSpacesOnLaunch: true,
    })}\n`,
  );
  const changed: WorkbenchHomeSettings[] = [];
  const service = createService(dir, { settingsChanged: (settings) => changed.push(settings) });
  const before = await service.read({ method: "settings" });
  assert.equal(before.method, "settings");
  if (before.method !== "settings") return;
  assert.equal(before.clientDefaults.locale, "zh");
  assert.equal(before.clientDefaults.theme, "dark");
  const { ctx } = jobCtx();
  await service.execute(
    {
      kind: "settings.update",
      settings: { portStart: 4100, portEnd: 4199, packageSource: "china", catalogUrl: "https://example.com/c.json", restoreRunningSpacesOnLaunch: false },
    },
    ctx,
  );
  const stored = JSON.parse(readFileSync(join(dir, "hub", "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(stored.portStart, 4100);
  assert.equal(stored.packageSource, "china");
  assert.equal(stored.locale, "zh");
  assert.equal(stored.theme, "dark");
  assert.equal(stored.quitBehavior, "keep");
  assert.equal(stored.extraFlag, true);
  assert.equal(stored.restoreRunningSpacesOnLaunch, false);
  assert.deepEqual(changed[0]?.catalogUrl, "https://example.com/c.json");
  assert.equal(changed[0]?.restoreRunningSpacesOnLaunch, false);
});

test("settings reads bind observation to the Home settings digest, not the global product observation", async () => {
  const dir = home();
  const settingsObservation = { serviceEpoch: "c".repeat(64), expectedRevision: "d".repeat(64) };
  const service = createService(dir, { settingsObservation: () => settingsObservation });
  const settings = await service.read({ method: "settings" });
  assert.equal(settings.method, "settings");
  assert.deepEqual(settings.observation, settingsObservation);
  const catalog = await service.read({ method: "catalog" });
  assert.deepEqual(catalog.observation, observation());
});

test("restoreRunningSpacesOnLaunch has a boolean type in settings files", async () => {
  const dir = home();
  const path = join(dir, "hub", "settings.json");
  const original = JSON.stringify({ restoreRunningSpacesOnLaunch: "yes" });
  writeFileSync(path, original);
  const service = createService(dir);
  await assert.rejects(service.read({ method: "settings" }), /restoreRunningSpacesOnLaunch is invalid/);
  assert.equal(readFileSync(path, "utf8"), original);
});

test("pure product reads do not write settings, catalog, library, or templates", async () => {
  const dir = home();
  writeProfile(dir, "coding", ["dsh-outline"], { "dsh-outline": "1" }, { "dsh-outline": "1.0.0" });
  const settingsPath = join(dir, "hub", "settings.json");
  writeFileSync(settingsPath, `${JSON.stringify({ ...DEFAULT_HUB_SETTINGS, locale: "en" })}\n`);
  const service = createService(dir, { spaces: [space("coding")] });
  const stamp = (file: string) => (existsSync(file) ? statSync(file).mtimeMs : 0);
  const before = {
    settings: stamp(settingsPath),
    library: existsSync(join(dir, "hub", "plugin-library.json")),
  };
  await service.read({ method: "settings" });
  await service.read({ method: "catalog" });
  await service.read({ method: "library" });
  await service.read({ method: "templates" });
  await service.read({ method: "diagnostics", spaceId: "coding" });
  assert.equal(stamp(settingsPath), before.settings);
  assert.equal(existsSync(join(dir, "hub", "plugin-library.json")), before.library);
});

test("http catalog URLs are rejected instead of being coerced empty", async () => {
  const dir = home();
  const service = createService(dir);
  const { ctx } = jobCtx();
  await assert.rejects(
    service.execute(
      {
        kind: "settings.update",
        settings: { portStart: 3100, portEnd: 3199, packageSource: "official", catalogUrl: "http://example.com/c.json", restoreRunningSpacesOnLaunch: true },
      },
      ctx,
    ),
    /https/i,
  );
});

test("present invalid settings fields are rejected and original bytes stay", async () => {
  const dir = home();
  const path = join(dir, "hub", "settings.json");
  const original = JSON.stringify({ portStart: "broken", portEnd: 70000, packageSource: "bad" });
  writeFileSync(path, original);
  const service = createService(dir);
  await assert.rejects(service.read({ method: "settings" }), /invalid|port|packageSource|unchanged/i);
  assert.equal(readFileSync(path, "utf8"), original);
  const { ctx } = jobCtx();
  await assert.rejects(
    service.execute(
      {
        kind: "settings.update",
        settings: { portStart: 4100, portEnd: 4199, packageSource: "official", catalogUrl: "", restoreRunningSpacesOnLaunch: true },
      },
      ctx,
    ),
    /invalid|unchanged|port/i,
  );
  assert.equal(readFileSync(path, "utf8"), original);
});

test("legacy settings with only unknown fields keep defaults and extra keys", async () => {
  const dir = home();
  writeFileSync(join(dir, "hub", "settings.json"), `${JSON.stringify({ extraFlag: true, quitBehavior: "keep" })}\n`);
  const service = createService(dir);
  const result = await service.read({ method: "settings" });
  assert.equal(result.method, "settings");
  if (result.method !== "settings") return;
  assert.equal(result.settings.portStart, DEFAULT_HUB_SETTINGS.portStart);
  assert.equal(result.settings.portEnd, DEFAULT_HUB_SETTINGS.portEnd);
  assert.equal(result.clientDefaults.locale, DEFAULT_HUB_SETTINGS.locale);
  const { ctx } = jobCtx();
  await service.execute(
    {
      kind: "settings.update",
      settings: { portStart: 4100, portEnd: 4199, packageSource: "official", catalogUrl: "", restoreRunningSpacesOnLaunch: true },
    },
    ctx,
  );
  const stored = JSON.parse(readFileSync(join(dir, "hub", "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(stored.portStart, 4100);
  assert.equal(stored.extraFlag, true);
  assert.equal(stored.quitBehavior, "keep");
});

test("float and NaN ports are rejected without flooring", async () => {
  const dir = home();
  const path = join(dir, "hub", "settings.json");
  const original = JSON.stringify({ portStart: 3100.5, portEnd: 3199, packageSource: "official" });
  writeFileSync(path, original);
  const service = createService(dir);
  await assert.rejects(service.read({ method: "settings" }), /invalid|unchanged/i);
  assert.equal(readFileSync(path, "utf8"), original);
  writeFileSync(path, JSON.stringify({ portStart: 3100, portEnd: Number.NaN, packageSource: "official" }));
  const damaged = readFileSync(path, "utf8");
  await assert.rejects(service.read({ method: "settings" }), /invalid|unchanged/i);
  assert.equal(readFileSync(path, "utf8"), damaged);
});

test("present invalid locale is not reset to a client default", async () => {
  const dir = home();
  const path = join(dir, "hub", "settings.json");
  const original = JSON.stringify({
    portStart: 3100,
    portEnd: 3199,
    packageSource: "official",
    locale: "fr",
    theme: "dark",
  });
  writeFileSync(path, original);
  const service = createService(dir);
  await assert.rejects(service.read({ method: "settings" }), /locale|invalid|unchanged/i);
  assert.equal(readFileSync(path, "utf8"), original);
});
