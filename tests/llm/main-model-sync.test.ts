import { test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  applySnapshotToCredentials,
  applySnapshotToPatch,
  assertModelSyncPreview,
  prepareMainModelSync,
  readSpaceModelConfig,
  describeModelSync,
  MODEL_SYNC_DETAIL_MAX,
  readMainModelSnapshot,
  syncMainModels,
  MODEL_SYNC_PROVENANCE_FILE,
  readModelSyncProvenance,
  writeModelSyncProvenance,
} from "../../src/adapters/node/llm/main-model-sync.ts";

const DUMP = `# == @deepseek-ai/dsh-base
- id: llm
  name: '@deepseek-ai/dsh-llm'
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: gw
    model: gw-large
    reasoningEffort: high
- id: credentials
  name: '@deepseek-ai/dsh-credentials-local'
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
      codex:
        displayName: Codex login
      env-only:
        api: openai-completions
        baseURL: http://127.0.0.1:8/v1
        apiKeyEnv: ENV_ONLY_KEY
      computed:
        baseURL: !!js process.env.X
- id: session-persistence-jsonl
  config:
    root: !!js dshHomePath('sessions')
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
`;

const MAIN_CREDENTIALS = `version: 1
refs:
  GW_KEY: test-gw-value
  DEEPSEEK_API_KEY: test-deepseek-value
  UNRELATED: other
records:
  llm-pi-ai/codex:
    kind: grant
    payload: { refresh: r }
`;

function home(): string {
  return mkdtempSync(join(tmpdir(), "dsh-spaces-model-sync-"));
}

function target(homePath: string): { patch: string; credentials: string; provenance: string } {
  const profile = join(homePath, "profiles", "space-a");
  mkdirSync(profile, { recursive: true });
  const patch = join(profile, "cordis.patch.yml");
  if (!existsSync(patch)) writeFileSync(patch, "[]\n");
  writeFileSync(join(homePath, ".credentials.yaml"), MAIN_CREDENTIALS);
  return {
    patch,
    credentials: join(homePath, "hub", "space-a", ".credentials.yaml"),
    provenance: join(homePath, "hub", "space-a", MODEL_SYNC_PROVENANCE_FILE),
  };
}

function syncDump(routes: Record<string, Record<string, unknown>>, defaults = true): string {
  const providers = Object.keys(routes).length
    ? `  config:\n    providers:\n${Object.entries(routes).map(([name, value]) => `      ${name}: ${JSON.stringify(value)}`).join("\n")}\n`
    : "";
  return `${defaults ? `- id: agent-default-model\n  config: ${JSON.stringify(defaults)}\n` : ""}${providers ? `- id: llm-pi-ai\n${providers}` : ""}`;
}

test("snapshot copies config routes, the DeepSeek key and the default; skips grants and expressions", () => {
  const snapshot = readMainModelSnapshot(DUMP, "H:/home", () => MAIN_CREDENTIALS);
  assert.deepEqual(Object.keys(snapshot.providers), ["gw", "env-only"]);
  assert.deepEqual(snapshot.skipped, [
    { route: "codex", reason: "login-grant" },
    { route: "computed", reason: "expression" },
  ]);
  assert.deepEqual(snapshot.refs, { GW_KEY: "test-gw-value", DEEPSEEK_API_KEY: "test-deepseek-value" });
  assert.deepEqual(snapshot.missingCredentials, ["ENV_ONLY_KEY"]);
  assert.equal(snapshot.deepseek, true);
  assert.deepEqual(snapshot.defaultModel, { provider: "gw", model: "gw-large", reasoningEffort: "high" });
});

test("a default that names a skipped route is not copied", () => {
  const dump = DUMP.replace("provider: gw", "provider: codex");
  const snapshot = readMainModelSnapshot(dump, "H:/home", () => MAIN_CREDENTIALS);
  assert.equal(snapshot.defaultModel, undefined);
  assert.equal(snapshot.defaultModelSkipped, "codex");
});

test("the patch merge keeps the space's own rows and routes", () => {
  const snapshot = readMainModelSnapshot(DUMP, "H:/home", () => MAIN_CREDENTIALS);
  const before = `- id: credentials
  config:
    path: !!js dshHomePath('hub/space-a/.credentials.yaml')
- id: llm-pi-ai
  config:
    providers:
      mine:
        api: openai-completions
        baseURL: http://127.0.0.1:7/v1
      gw:
        baseURL: http://old
`;
  const after = applySnapshotToPatch(before, snapshot);
  assert.match(after, /dshHomePath\('hub\/space-a\/\.credentials\.yaml'\)/);
  const rows = parse(after.replace(/!!js /g, "")) as Array<Record<string, any>>;
  const pi = rows.find((row) => row.id === "llm-pi-ai")!;
  assert.deepEqual(Object.keys(pi.config.providers).sort(), ["env-only", "gw", "mine"]);
  assert.equal(pi.config.providers.gw.baseURL, "http://127.0.0.1:9/v1");
  const selection = rows.find((row) => row.id === "agent-default-model")!;
  assert.deepEqual(selection.config, { provider: "gw", model: "gw-large", reasoningEffort: "high" });
});

test("an empty flow-list patch becomes a block list", () => {
  const snapshot = readMainModelSnapshot(DUMP, "H:/home", () => MAIN_CREDENTIALS);
  const after = applySnapshotToPatch("# user layer\n[]\n", snapshot);
  assert.match(after, /^- id: llm-pi-ai$/m);
});

test("credentials keep existing entries and add only referenced values", () => {
  const snapshot = readMainModelSnapshot(DUMP, "H:/home", () => MAIN_CREDENTIALS);
  const after = parse(applySnapshotToCredentials("version: 1\nrefs:\n  OWN: keep\n", snapshot));
  assert.deepEqual(after, { version: 1, refs: { OWN: "keep", GW_KEY: "test-gw-value", DEEPSEEK_API_KEY: "test-deepseek-value" } });
  assert.equal(JSON.stringify(after).includes("other"), false);
});

test("a non-version-1 main credentials document fails instead of guessing", () => {
  assert.throws(() => readMainModelSnapshot(DUMP, "H:/home", () => "GW_KEY: flat\n"), /version 1/);
});

test("syncMainModels writes the space patch and its isolated credentials once", async () => {
  const dir = home();
  mkdirSync(join(dir, "profiles", "space-a"), { recursive: true });
  writeFileSync(join(dir, "profiles", "space-a", "cordis.patch.yml"), "[]\n");
  writeFileSync(join(dir, ".credentials.yaml"), MAIN_CREDENTIALS);
  const dumps: string[] = [];
  const summary = await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async (profile) => { dumps.push(profile); return DUMP; } });
  assert.deepEqual(dumps, ["web"]);
  assert.deepEqual(summary.routes, ["gw", "env-only"]);
  assert.deepEqual(summary.credentials, ["DEEPSEEK_API_KEY", "GW_KEY"]);
  const credentials = parse(readFileSync(join(dir, "hub", "space-a", ".credentials.yaml"), "utf8"));
  assert.equal(credentials.refs.GW_KEY, "test-gw-value");
  assert.equal(JSON.stringify(summary).includes("test-"), false);
  assert.equal(describeModelSync(summary).includes("test-"), false);
  assert.match(describeModelSync(summary), /skipped: codex \(login-grant\), computed \(expression\)/);
  assert.equal(existsSync(join(dir, "profiles", "web")), false);
});

test("preparation compares only public summaries and does not write before approval", async () => {
  const dir = home();
  mkdirSync(join(dir, "profiles", "space-a"), { recursive: true });
  writeFileSync(join(dir, "profiles", "space-a", "cordis.patch.yml"), "[]\n");
  writeFileSync(join(dir, ".credentials.yaml"), MAIN_CREDENTIALS);
  const prepared = await prepareMainModelSync({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => DUMP });
  assert.equal(prepared.summary.defaultModel, "gw/gw-large");
  assert.doesNotThrow(() => assertModelSyncPreview(prepared, prepared.summary));
  assert.throws(() => assertModelSyncPreview(prepared, { ...prepared.summary, defaultModel: "gw/changed" }), /Preview the sync again/);
  assert.throws(() => assertModelSyncPreview(prepared, undefined), /Preview the sync again/);
  assert.equal(readFileSync(join(dir, "profiles", "space-a", "cordis.patch.yml"), "utf8"), "[]\n");
  assert.equal(JSON.stringify(prepared.summary).includes("test-gw-value"), false);
});

test("the persistent model card reads the target's own routes, default and missing keys", async () => {
  const dir = home();
  mkdirSync(join(dir, "profiles", "space-a"), { recursive: true });
  writeFileSync(join(dir, "profiles", "space-a", "cordis.patch.yml"), "[]\n");
  writeFileSync(join(dir, ".credentials.yaml"), MAIN_CREDENTIALS);
  await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => DUMP });
  const synced = readSpaceModelConfig(dir, "space-a");
  assert.equal(synced.status, "incomplete");
  assert.deepEqual(synced.missingCredentials, ["ENV_ONLY_KEY"]);
  writeFileSync(join(dir, "profiles", "space-a", "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      gw: { apiKeyEnv: GW_KEY }
- id: agent-default-model
  config: { provider: gw, model: gw-large }
`);
  const configured = readSpaceModelConfig(dir, "space-a");
  assert.deepEqual(configured, { status: "configured", routeNames: ["gw"], defaultModel: "gw/gw-large", missingCredentials: [] });
  assert.equal(JSON.stringify(configured).includes("test-gw-value"), false);
  writeFileSync(join(dir, "profiles", "space-a", "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      gw:
        apiKeyEnv: MISSING_KEY
- id: agent-default-model
  config: { provider: gw, model: gw-large }
`);
  assert.deepEqual(readSpaceModelConfig(dir, "space-a"), { status: "incomplete", routeNames: ["gw"], defaultModel: "gw/gw-large", missingCredentials: ["MISSING_KEY"] });
  writeFileSync(join(dir, "profiles", "space-a", "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      gw: { apiKeyEnv: GW_KEY }
`);
  assert.equal(readSpaceModelConfig(dir, "space-a").status, "incomplete");
  assert.equal(readSpaceModelConfig(dir, "space-empty").status, "unconfigured");
});

test("the main profile is never a sync target", async () => {
  await assert.rejects(syncMainModels({ home: "H:/x", mainProfile: "web", spaceId: "web", dumpConfig: async () => DUMP }), /main space/);
});

test("first sync keeps historical routes and refs while writing a secret-free atomic provenance ledger", async () => {
  const dir = home();
  const files = target(dir);
  writeFileSync(files.patch, `- id: llm-pi-ai
  config:
    providers:
      history: { api: openai-completions, baseURL: http://history.invalid, apiKeyEnv: HISTORY_KEY }
`);
  mkdirSync(join(dir, "hub", "space-a"), { recursive: true });
  writeFileSync(files.credentials, "version: 1\nrefs:\n  HISTORY_KEY: history-secret\n");
  const summary = await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => DUMP });
  const patch = parse(readFileSync(files.patch, "utf8")) as Array<Record<string, any>>;
  const providers = patch.find(row => row.id === "llm-pi-ai")?.config.providers;
  assert.ok(providers.history);
  assert.equal(parse(readFileSync(files.credentials, "utf8")).refs.HISTORY_KEY, "history-secret");
  assert.deepEqual(summary.cleanup, {
    removedRoutes: [], removedCredentials: [], removedDefaults: [],
    retainedRoutes: [], retainedCredentials: [], retainedDefaults: [], unsupportedRecords: [],
  });
  const raw = readFileSync(files.provenance, "utf8");
  const ledger = JSON.parse(raw);
  assert.equal(ledger.schemaVersion, 1);
  assert.equal(ledger.spaceId, "space-a");
  assert.deepEqual(Object.keys(ledger.routes).sort(), ["env-only", "gw"]);
  assert.deepEqual(Object.keys(ledger.refs).sort(), ["DEEPSEEK_API_KEY", "GW_KEY"]);
  assert.equal(Object.hasOwn(ledger.routes.gw, "digest"), true);
  assert.equal(Object.hasOwn(ledger.routes.gw, "config"), false);
  assert.equal(Object.hasOwn(ledger.refs.GW_KEY, "digest"), true);
  for (const row of [
    ...Object.values(ledger.routes), ...Object.values(ledger.deepseek), ...Object.values(ledger.refs), ...Object.values(ledger.records), ledger.defaultModel,
  ].filter(Boolean)) {
    assert.deepEqual(Object.keys(row as object).sort(), ["digest", "salt"]);
    assert.match((row as { digest: string }).digest, /^[a-f0-9]{64}$/);
    assert.match((row as { salt: string }).salt, /^[a-f0-9]{64}$/);
  }
  for (const secret of ["test-gw-value", "test-deepseek-value", "history-secret", "other", "record-secret"]) {
    assert.equal(raw.includes(secret), false, `ledger leaked ${secret}`);
  }
  assert.deepEqual(readModelSyncProvenance(dir, "space-a"), ledger);
  assert.equal(readdirSync(join(dir, "hub", "space-a")).some(name => name.startsWith(`${MODEL_SYNC_PROVENANCE_FILE}.`) && name.endsWith(".tmp")), false);
});

test("a second stopped sync deletes only unchanged obsolete routes, defaults, DeepSeek fields and unreferenced refs", async () => {
  const dir = home();
  const files = target(dir);
  await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => DUMP });
  writeFileSync(files.credentials, `${readFileSync(files.credentials, "utf8")}  PERSONAL_KEY: personal-secret\n`);
  const summary = await syncMainModels({
    home: dir, mainProfile: "web", spaceId: "space-a",
    dumpConfig: async () => syncDump({ next: { api: "openai-completions", baseURL: "http://next.invalid", apiKeyEnv: "GW_KEY" } }, false),
  });
  assert.deepEqual(summary.cleanup?.removedRoutes.sort(), ["env-only", "gw"]);
  assert.deepEqual(summary.cleanup?.removedCredentials, []);
  assert.ok(summary.cleanup?.removedDefaults.includes("agent-default-model"));
  assert.ok(summary.cleanup?.removedDefaults.includes("llm-deepseek.apiKeyEnv"));
  const rows = parse(readFileSync(files.patch, "utf8")) as Array<Record<string, any>>;
  assert.deepEqual(rows.find(row => row.id === "llm-pi-ai")?.config.providers, { next: { api: "openai-completions", baseURL: "http://next.invalid", apiKeyEnv: "GW_KEY" } });
  assert.equal(rows.some(row => row.id === "agent-default-model"), false);
  const deepseekRow = rows.find(row => row.id === "llm-deepseek");
  assert.ok(deepseekRow);
  assert.equal(deepseekRow.config, undefined);
  const credentials = parse(readFileSync(files.credentials, "utf8"));
  assert.deepEqual(credentials.refs, { GW_KEY: "test-gw-value", DEEPSEEK_API_KEY: "test-deepseek-value", PERSONAL_KEY: "personal-secret" });
  assert.deepEqual(summary.cleanup?.retainedCredentials, []);
});

test("a user-changed stopped ref is retained without leaking its old or new value", async () => {
  const dir = home();
  const files = target(dir);
  writeFileSync(join(dir, ".credentials.yaml"), "version: 1\nrefs:\n  OLD_KEY: synced-old-secret\n");
  const dump = "- id: llm-pi-ai\n  config:\n    providers:\n      old: { api: openai-completions, baseURL: http://old.invalid, apiKeyEnv: OLD_KEY }\n";
  await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => dump });
  writeFileSync(files.credentials, "version: 1\nrefs:\n  OLD_KEY: user-takeover-secret\n");
  const summary = await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => "" });
  assert.deepEqual(summary.cleanup?.removedCredentials, []);
  assert.deepEqual(summary.cleanup?.retainedCredentials, [{ name: "OLD_KEY", reason: "changed" }]);
  assert.equal(parse(readFileSync(files.credentials, "utf8")).refs.OLD_KEY, "user-takeover-secret");
  const ledgerRaw = readFileSync(files.provenance, "utf8");
  assert.equal(ledgerRaw.includes("synced-old-secret"), false);
  assert.equal(ledgerRaw.includes("user-takeover-secret"), false);
});

test("stopped provider records are ledgered and removed only while their exact record still matches", async () => {
  const dir = home();
  const files = target(dir);
  writeFileSync(join(dir, ".credentials.yaml"), "version: 1\nrefs: {}\nrecords:\n  llm-pi-ai/old:\n    kind: api-key\n    key: record-sync-secret\n");
  const dump = "- id: llm-pi-ai\n  config:\n    providers:\n      old: { api: openai-completions, baseURL: http://old.invalid }\n";
  await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => dump });
  const summary = await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => "" });
  assert.deepEqual(summary.cleanup?.removedRoutes, ["old"]);
  assert.deepEqual(summary.cleanup?.removedCredentials, ["llm-pi-ai/old"]);
  assert.deepEqual(summary.cleanup?.unsupportedRecords, []);
  assert.equal(parse(readFileSync(files.credentials, "utf8")).records["llm-pi-ai/old"], undefined);
  assert.equal(readFileSync(files.provenance, "utf8").includes("record-sync-secret"), false);
});

test("a removed custom DeepSeek key is deleted only after its ledger value and final reference projection match", async () => {
  const dir = home();
  const files = target(dir);
  writeFileSync(join(dir, ".credentials.yaml"), "version: 1\nrefs:\n  CUSTOM_DEEPSEEK_KEY: custom-deepseek-secret\n");
  await syncMainModels({
    home: dir, mainProfile: "web", spaceId: "space-a",
    dumpConfig: async () => "- id: llm-deepseek\n  config:\n    apiKeyEnv: CUSTOM_DEEPSEEK_KEY\n    baseURL: http://deepseek.invalid\n",
  });
  const summary = await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => "" });
  assert.deepEqual(summary.cleanup?.removedCredentials, ["CUSTOM_DEEPSEEK_KEY"]);
  assert.deepEqual(summary.cleanup?.removedDefaults.sort(), ["llm-deepseek.apiKeyEnv", "llm-deepseek.baseURL"]);
  const credentials = parse(readFileSync(files.credentials, "utf8"));
  assert.equal(credentials.refs?.CUSTOM_DEEPSEEK_KEY, undefined);
  const patch = readFileSync(files.patch, "utf8");
  assert.equal(patch.includes("CUSTOM_DEEPSEEK_KEY"), false);
  assert.equal(patch.includes("baseURL"), false);
});

test("a second sync retains user-changed routes and refs still used by another route", async () => {
  const dir = home();
  const files = target(dir);
  await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => DUMP });
  const original = parse(readFileSync(files.patch, "utf8")) as Array<Record<string, any>>;
  const pi = original.find(row => row.id === "llm-pi-ai")!;
  pi.config.providers.gw.baseURL = "http://user-takeover.invalid";
  pi.config.providers.mine = { api: "openai-completions", baseURL: "http://mine.invalid", apiKeyEnv: "GW_KEY" };
  writeFileSync(files.patch, `${JSON.stringify(original, null, 2)}\n`);
  const summary = await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => syncDump({}, false) });
  assert.deepEqual(summary.cleanup?.removedRoutes, ["env-only"]);
  assert.deepEqual(summary.cleanup?.removedCredentials, []);
  assert.ok(summary.cleanup?.retainedRoutes.some(row => row.name === "gw" && row.reason === "changed"));
  assert.ok(summary.cleanup?.retainedCredentials.some(row => row.name === "GW_KEY" && row.reason === "referenced"));
  const rows = parse(readFileSync(files.patch, "utf8")) as Array<Record<string, any>>;
  const routes = rows.find(row => row.id === "llm-pi-ai")!.config.providers;
  assert.equal(routes.gw.baseURL, "http://user-takeover.invalid");
  assert.equal(routes.mine.apiKeyEnv, "GW_KEY");
  assert.equal(parse(readFileSync(files.credentials, "utf8")).refs.GW_KEY, "test-gw-value");
});

test("stopped sync reads both model files and provenance back, and damaged provenance is preserved without target writes", async () => {
  const dir = home();
  const files = target(dir);
  await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => DUMP });
  const patchBefore = readFileSync(files.patch, "utf8");
  const credentialsBefore = readFileSync(files.credentials, "utf8");
  const damaged = "{ definitely not valid provenance\n";
  writeFileSync(files.provenance, damaged);
  await assert.rejects(
    syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => syncDump({}, false) }),
    /model sync provenance/i,
  );
  assert.equal(readFileSync(files.patch, "utf8"), patchBefore);
  assert.equal(readFileSync(files.credentials, "utf8"), credentialsBefore);
  assert.equal(readFileSync(files.provenance, "utf8"), damaged);
  await assert.rejects(syncMainModels({ home: dir, mainProfile: "web", spaceId: "../space-a", dumpConfig: async () => DUMP }), /space id|not allowed/i);
});

test("provenance publication rejects unknown fields and leaves a temporary file unpublished", async () => {
  const dir = home();
  const files = target(dir);
  await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => DUMP });
  const ledger = readModelSyncProvenance(dir, "space-a")!;
  assert.throws(() => writeModelSyncProvenance(dir, "space-a", { ...ledger, unexpected: true } as never), /schema/i);
  const extraEntryField = JSON.parse(JSON.stringify(ledger)) as typeof ledger;
  extraEntryField.routes.gw = { ...extraEntryField.routes.gw, refs: ["GW_KEY"] } as never;
  assert.throws(() => writeModelSyncProvenance(dir, "space-a", extraEntryField), /schema/i);
  const missingSalt = JSON.parse(JSON.stringify(ledger)) as typeof ledger;
  delete (missingSalt.routes.gw as { salt?: string }).salt;
  assert.throws(() => writeModelSyncProvenance(dir, "space-a", missingSalt), /schema/i);
  assert.equal(readFileSync(files.provenance, "utf8"), `${JSON.stringify(ledger, null, 2)}\n`);
  assert.equal(readFileSync(files.patch, "utf8"), readFileSync(files.patch, "utf8"));
});

test("provenance atomic rename failure keeps the old bytes and makes one attempt", async (t) => {
  const dir = home();
  const files = target(dir);
  await syncMainModels({ home: dir, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => DUMP });
  const ledger = readModelSyncProvenance(dir, "space-a")!;
  const before = readFileSync(files.provenance, "utf8");
  const original = fs.renameSync;
  let calls = 0;
  const failure = new Error("controlled provenance rename failure");
  try {
    fs.renameSync = (() => { calls++; throw failure; }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    assert.throws(() => writeModelSyncProvenance(dir, "space-a", ledger), error => error === failure);
    assert.equal(calls, 1);
    assert.equal(readFileSync(files.provenance, "utf8"), before);
    const temporary = readdirSync(join(dir, "hub", "space-a")).filter(name => name.startsWith(`${MODEL_SYNC_PROVENANCE_FILE}.`) && name.endsWith(".tmp"));
    assert.equal(temporary.length, 1, "one unpublished temp file remains as failure evidence");
    assert.equal(readFileSync(join(dir, "hub", "space-a", temporary[0]!), "utf8"), before);
  } finally {
    fs.renameSync = original;
    syncBuiltinESMExports();
  }
});

test("a long sync summary folds into counts and keeps the skipped route names", () => {
  const routes = Array.from({ length: 30 }, (_, index) => `provider-route-${index}`);
  const summary = {
    mainProfile: "web",
    routes,
    deepseek: true,
    defaultModel: "provider-route-0/model",
    credentials: routes.map((route) => `${route.toUpperCase()}_KEY`),
    skipped: [{ route: "codex", reason: "login-grant" }, { route: "computed", reason: "expression" }],
    missingCredentials: [],
  } as Parameters<typeof describeModelSync>[0];
  const line = describeModelSync(summary);
  assert.ok(line.length <= MODEL_SYNC_DETAIL_MAX);
  assert.match(line, /routes: 30/);
  assert.match(line, /skipped: codex \(login-grant\), computed \(expression\)/);
  const crowded = { ...summary, skipped: routes.map((route) => ({ route, reason: "login-grant" })) } as typeof summary;
  assert.ok(describeModelSync(crowded).length <= MODEL_SYNC_DETAIL_MAX);
});
