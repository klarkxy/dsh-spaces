import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parse } from "yaml";
import { afterEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { composeMainProfileDump, hasBoundDotenvCredential } from "../../src/adapters/node/profile/bound-app-boot.ts";
import { prepareMainModelSync } from "../../src/adapters/node/llm/main-model-sync.ts";

/**
 * The main-profile dump the model sync reads is composed in process from the
 * bound Host's app-boot: the official CLI refuses the Electron-owned
 * "desktop" profile, and `dsh --dump-config` rewrites the profile root. The
 * CLI under comparison is the declared dev-dependency @deepseek-ai/dsh bin by
 * default; DSH_CREATOR_TEST_BIN overrides it with an isolated runtime.
 */
const TEST_BIN = process.env.DSH_CREATOR_TEST_BIN?.trim()
  || resolve("node_modules/@deepseek-ai/dsh/lib/bin.js");

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-main-dump-"));
  temps.push(home);
  return home;
}

const MODEL_PATCH = `- insert:
    - id: agent-default-model
      name: '@deepseek-ai/dsh-agent-default-model'
      config:
        provider: gw
        model: gw-large
        reasoningEffort: high
    - id: llm-pi-ai
      name: '@deepseek-ai/dsh-llm-pi-ai'
      config:
        providers:
          gw:
            api: openai-completions
            baseURL: http://127.0.0.1:9/v1
            apiKeyEnv: GW_KEY
            models:
              - id: gw-large
    - id: llm-deepseek
      name: '@deepseek-ai/dsh-llm-deepseek-api-key'
`;

const HOME_PATCH = `- insert:
    - id: home-note
      name: 'home-fixture'
`;

const BUNDLE_PATCH = `- insert:
    - id: bundle-note
      name: 'bundle-fixture'
`;

function writeMainProfile(home: string, profile: string, bundle = false): string {
  const dir = join(home, "profiles", profile);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: `dsh-profile-${profile}`, private: true, dependencies: {}, dsh: { profile: { bundles: bundle ? ["dump-fixture-bundle"] : [] } } }, null, 2)}\n`,
  );
  writeFileSync(join(dir, "cordis.yml"), "[]\n");
  writeFileSync(join(dir, "cordis.patch.yml"), MODEL_PATCH);
  if (bundle) {
    const pkg = join(dir, "node_modules", "dump-fixture-bundle");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      join(pkg, "package.json"),
      `${JSON.stringify({ name: "dump-fixture-bundle", version: "0.0.1", dsh: { bundle: { patch: "cordis.patch.yml" } } }, null, 2)}\n`,
    );
    writeFileSync(join(pkg, "cordis.patch.yml"), BUNDLE_PATCH);
  }
  return dir;
}

function writeCredentials(home: string): void {
  writeFileSync(
    join(home, ".credentials.yaml"),
    "version: 1\nrefs:\n  GW_KEY: test-gw-value\n  DEEPSEEK_API_KEY: test-deepseek-value\n",
  );
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(root, path)] = readFileSync(path, "utf8");
    }
  };
  walk(root);
  return out;
}

test("the Electron-reserved desktop profile composes and feeds the model sync", async () => {
  const home = tempHome();
  writeMainProfile(home, "desktop", true);
  writeCredentials(home);
  writeFileSync(join(home, "cordis.patch.yml"), HOME_PATCH);
  assert.ok(existsSync(TEST_BIN), `dsh CLI bin missing at ${TEST_BIN}`);

  const dump = await composeMainProfileDump({ home, profile: "desktop", bin: TEST_BIN });
  const rows = parse(dump) as Array<{ id?: string }>;
  // Bundle layer, then the profile patch, then the Home patch — the CLI order.
  assert.deepEqual(rows.map((row) => row.id), ["bundle-note", "agent-default-model", "llm-pi-ai", "llm-deepseek", "home-note"]);

  const prepared = await prepareMainModelSync({
    home,
    mainProfile: "desktop",
    spaceId: "space-a",
    dumpConfig: async (profile) => {
      assert.equal(profile, "desktop");
      return dump;
    },
  });
  assert.equal(prepared.summary.mainProfile, "desktop");
  assert.deepEqual(prepared.summary.routes, ["gw"]);
  assert.equal(prepared.summary.deepseek, true);
  assert.equal(prepared.summary.defaultModel, "gw/gw-large");
  assert.deepEqual(prepared.summary.credentials.sort(), ["DEEPSEEK_API_KEY", "GW_KEY"]);
});

test("the composed dump matches the official CLI dump for the same profile", async () => {
  const home = tempHome();
  writeMainProfile(home, "main-space");
  writeCredentials(home);
  writeFileSync(join(home, "cordis.patch.yml"), HOME_PATCH);
  assert.ok(existsSync(TEST_BIN), `dsh CLI bin missing at ${TEST_BIN}`);

  const composed = await composeMainProfileDump({ home, profile: "main-space", bin: TEST_BIN });
  const cli = spawnSync(
    process.execPath,
    [TEST_BIN, "--profile", "main-space", "--dump-config"],
    { encoding: "utf8", env: { ...process.env, DSH_HOME: home }, timeout: 120_000 },
  );
  assert.equal(cli.status, 0, `dsh --dump-config exited ${cli.status}:\n${cli.stderr}`);
  // Comment separators carry layer labels; the composed rows are the contract.
  assert.deepEqual(parse(composed), parse(cli.stdout));
});

test("model sync preserves the target default when composed configuration disables DeepSeek", async (t) => {
  const key = process.env.DEEPSEEK_API_KEY;
  const targetKey = process.env.SPACES_TEST_TARGET_DEEPSEEK_KEY;
  process.env.DEEPSEEK_API_KEY = "test-inherited-key";
  delete process.env.SPACES_TEST_TARGET_DEEPSEEK_KEY;
  t.after(() => {
    if (key === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = key;
    if (targetKey === undefined) delete process.env.SPACES_TEST_TARGET_DEEPSEEK_KEY;
    else process.env.SPACES_TEST_TARGET_DEEPSEEK_KEY = targetKey;
  });
  const home = tempHome();
  const main = writeMainProfile(home, "desktop");
  writeFileSync(join(main, "cordis.patch.yml"), `- insert:
    - id: llm-deepseek
      name: '@deepseek-ai/dsh-llm-deepseek-api-key'
    - id: agent-default-model
      config: { provider: deepseek-official, model: deepseek-v4-flash }
`);
  const target = writeMainProfile(home, "space-a");
  const targetManifest = join(target, "package.json");
  writeFileSync(targetManifest, `{
    "name": "dsh-profile-space-a",
    "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-experimental-schedule-bundle"] } }
  }\n`);
  const manifestBefore = readFileSync(targetManifest);
  const targetRoot = join(target, "cordis.yml");
  const targetPatch = join(target, "cordis.patch.yml");
  const route = "- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n";
  const workingDefault = "- id: agent-default-model\n  config: { provider: gateway, model: working }\n";
  writeFileSync(targetRoot, `${route}  disabled: true\n`);
  writeFileSync(targetPatch, workingDefault);

  const input = {
    home, mainProfile: "desktop", spaceId: "space-a",
    dumpConfig: (profile: string) => composeMainProfileDump({ home, profile, bin: TEST_BIN }),
    hasTargetDotenvCredential: (ref: string) => hasBoundDotenvCredential(home, TEST_BIN, ref),
  };
  const prepared = await prepareMainModelSync(input);
  assert.deepEqual(readFileSync(targetManifest), manifestBefore);
  assert.equal(prepared.summary.defaultModel, undefined);
  assert.equal(prepared.summary.defaultModelSkipped, "deepseek-official");
  assert.equal(prepared.summary.defaultModelSkipReason, "target-route-disabled");
  assert.equal(readFileSync(targetPatch, "utf8"), workingDefault);
  assert.deepEqual(await prepared.apply(input.spaceId), prepared.summary);
  assert.deepEqual(parse(readFileSync(targetPatch, "utf8")), parse(workingDefault));

  writeFileSync(targetRoot, "[]\n");
  const missing = await prepareMainModelSync(input);
  assert.equal(missing.summary.defaultModelSkipped, "deepseek-official");
  assert.equal(missing.summary.defaultModelSkipReason, "target-route-unavailable");

  const customConfig = "  config: { apiKeyEnv: SPACES_TEST_TARGET_DEEPSEEK_KEY }\n";
  for (const config of [customConfig, "  config: { apiKeyEnv: invalid-ref }\n", "  config: { apiKeyEnv: !!js 'computed()' }\n"]) {
    writeFileSync(targetRoot, route + config);
    const unavailable = await prepareMainModelSync(input);
    assert.equal(unavailable.summary.defaultModel, undefined, config);
    assert.equal(unavailable.summary.defaultModelSkipReason, "target-route-unavailable", config);
    assert.deepEqual(await unavailable.apply(input.spaceId), unavailable.summary);
    assert.deepEqual(parse(readFileSync(targetPatch, "utf8")), parse(workingDefault));
  }

  writeFileSync(targetRoot, route + customConfig);
  const targetData = join(home, "hub", "space-a");
  mkdirSync(targetData, { recursive: true });
  const targetCredentials = join(targetData, ".credentials.yaml");
  writeFileSync(targetCredentials, "{}\n");
  process.env.SPACES_TEST_TARGET_DEEPSEEK_KEY = "test-target-env";
  assert.equal((await prepareMainModelSync(input)).summary.defaultModel, "deepseek-official/deepseek-v4-flash");
  assert.equal(readFileSync(targetCredentials, "utf8"), "{}\n");
  delete process.env.SPACES_TEST_TARGET_DEEPSEEK_KEY;
  writeFileSync(join(home, ".env"), "SPACES_TEST_TARGET_DEEPSEEK_KEY=test-target-dotenv\n");
  const dotenv = await prepareMainModelSync(input);
  assert.equal(dotenv.summary.defaultModel, "deepseek-official/deepseek-v4-flash");
  assert.deepEqual(dotenv.summary.credentials, []);
  assert.equal(process.env.SPACES_TEST_TARGET_DEEPSEEK_KEY, undefined);
  rmSync(join(home, ".env"));

  const stored = "version: 1\nrefs:\n  SPACES_TEST_TARGET_DEEPSEEK_KEY: test-target-stored\n";
  writeFileSync(targetCredentials, stored);
  const configured = await prepareMainModelSync(input);
  assert.equal(configured.summary.defaultModel, "deepseek-official/deepseek-v4-flash");
  assert.deepEqual(configured.summary.credentials, []);
  assert.equal(readFileSync(targetCredentials, "utf8"), stored);

  writeFileSync(targetRoot, route);
  const enabled = await prepareMainModelSync(input);
  assert.equal(enabled.summary.defaultModel, "deepseek-official/deepseek-v4-flash");
  assert.deepEqual(await enabled.apply(input.spaceId), enabled.summary);
  assert.deepEqual(parse(readFileSync(targetPatch, "utf8")), [
    { id: "agent-default-model", config: { provider: "deepseek-official", model: "deepseek-v4-flash" } },
  ]);
});

test("the composed dump leaves the profile directory byte-identical", async () => {
  const home = tempHome();
  const dir = writeMainProfile(home, "desktop");
  writeCredentials(home);
  const before = snapshotTree(dir);
  await composeMainProfileDump({ home, profile: "desktop", bin: TEST_BIN });
  assert.deepEqual(snapshotTree(dir), before);
});

test("a pinned legacy app-boot composes installed bundles without rewriting the manifest", async () => {
  const home = tempHome();
  const dir = writeMainProfile(home, "space-a", true);
  const schedule = "@deepseek-ai/dsh-experimental-schedule-bundle";
  const scheduleDir = join(dir, "node_modules", schedule);
  mkdirSync(scheduleDir, { recursive: true });
  writeFileSync(join(scheduleDir, "package.json"), JSON.stringify({
    name: schedule, version: "1.0.0", dsh: { bundle: { patch: "cordis.patch.yml" } },
  }));
  writeFileSync(join(scheduleDir, "cordis.patch.yml"), "- insert: [{ id: schedule-note, name: schedule-fixture }]\n");
  const manifest = join(dir, "package.json");
  writeFileSync(manifest, JSON.stringify({ dsh: { profile: { bundles: ["dump-fixture-bundle", schedule] } } }));
  const before = readFileSync(manifest);
  const backing = pathToFileURL(createRequire(TEST_BIN).resolve("@deepseek-ai/dsh-app-boot")).href;

  for (const version of ["0.2.0-rc.2", "0.2.1-rc.2"]) {
    const cliDir = join(home, version);
    const bootDir = join(cliDir, "node_modules", "@deepseek-ai", "dsh-app-boot");
    mkdirSync(bootDir, { recursive: true });
    writeFileSync(join(bootDir, "package.json"), '{"type":"module","exports":"./index.js"}');
    writeFileSync(join(bootDir, "index.js"), `
      export {
        PROFILE_PATCH_FILENAME, bundlePatchPaths,
        evaluatePluginCompatibility, loadOptionalPatches, loadOverlayPatches, pluginCompatibilityWarning,
        readProfileManifest, readProfileVersionExemptions, renderConfigDump, resolveBundleDir, resolveProfileDir,
      } from ${JSON.stringify(backing)};
      export const getDshRuntimeVersion = () => ${JSON.stringify(version)};
    `);
    writeFileSync(join(cliDir, "package.json"), '{"name":"@deepseek-ai/dsh"}');
    const dump = await composeMainProfileDump({ home, profile: "space-a", bin: join(cliDir, "bin.js") });
    const ids = (parse(dump) as Array<{ id: string }>).map((row) => row.id);
    assert.ok(ids.includes("bundle-note"), version);
    assert.equal(ids.includes("schedule-note"), version === "0.2.0-rc.2", version);
    assert.deepEqual(readFileSync(manifest), before);
  }
});

test("a missing profile fails instead of being initialized", async () => {
  const home = tempHome();
  await assert.rejects(
    composeMainProfileDump({ home, profile: "desktop", bin: TEST_BIN }),
    /not installed/,
  );
  assert.equal(existsSync(join(home, "profiles")), false);
});

test("a missing cordis.yml root fails instead of being recreated", async () => {
  const home = tempHome();
  const dir = writeMainProfile(home, "desktop");
  rmSync(join(dir, "cordis.yml"));
  await assert.rejects(
    composeMainProfileDump({ home, profile: "desktop", bin: TEST_BIN }),
    /no cordis\.yml/,
  );
  assert.equal(existsSync(join(dir, "cordis.yml")), false);
});
