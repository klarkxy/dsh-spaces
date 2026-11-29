import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChildRemoteClient } from "../../src/adapters/node/supervisor/child-remote.ts";
import type { WorkbenchJobContext, WorkbenchJobResult } from "../../src/adapters/node/maintenance/workbench-jobs.ts";
import { previewLiveModelSync, runLiveModelSync } from "../../src/adapters/node/llm/live-model-sync.ts";
import { summarizeSnapshot, syncMainModels, emptyModelSyncCleanup, readModelSyncProvenance, writeModelSyncProvenance, withModelSyncCleanup, MODEL_SYNC_PROVENANCE_FILE, type MainModelSnapshot, type PreparedMainModelSync } from "../../src/adapters/node/llm/main-model-sync.ts";
import { diagnosticOperation } from "../../src/adapters/node/diagnostics/operation-log.ts";
import type { DiagnosticLogger } from "../../src/adapters/node/diagnostics/rotating-log.ts";
import type { ModelSyncProvenance } from "../../src/adapters/node/llm/model-sync-provenance.ts";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function prepared(patch: Partial<MainModelSnapshot> = {}): PreparedMainModelSync {
  const snapshot: MainModelSnapshot = {
    providers: { gw: { baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: "GW_KEY" } },
    deepseek: false,
    refs: { GW_KEY: "gw-secret" },
    records: {},
    skipped: [],
    missingCredentials: [],
    defaultModel: { provider: "gw", model: "gw-large", reasoningEffort: "high" },
    ...patch,
  };
  return { summary: summarizeSnapshot("web", snapshot), snapshot, cleanup: emptyModelSyncCleanup(), writeProvenance: () => undefined, apply: async () => summarizeSnapshot("web", snapshot) };
}

function approved(input: PreparedMainModelSync) {
  return withModelSyncCleanup(input.summary, emptyModelSyncCleanup());
}

function context() {
  const messages: string[] = [];
  const results: WorkbenchJobResult[] = [];
  const ctx = {
    signal: new AbortController().signal,
    phase: () => undefined,
    message: (message: string) => { messages.push(message); },
    cancellable: () => undefined,
    result: (result: WorkbenchJobResult) => { results.push(result); },
  } as WorkbenchJobContext;
  return { ctx, messages, results };
}

function fixture(snapshot: MainModelSnapshot, options: { missingNamespaces?: boolean; badCredential?: string; replaceValues?: Record<string, unknown> } = {}) {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const settings: { writable: boolean; namespaces: Array<{ ns: string; value: any; revision: number }> } = {
    writable: true,
    namespaces: options.missingNamespaces ? [] : [
      { ns: "llm-pi-ai", value: { providers: { mine: { baseURL: "http://127.0.0.1:7/v1" } } }, revision: 1 },
      { ns: "llm-deepseek-api-key", value: {}, revision: 2 },
      { ns: "agent-default-model", value: { provider: "old", model: "old" }, revision: 3 },
    ],
  };
  const credentials: Record<string, { configured: boolean; writable: boolean; source?: string }> = Object.fromEntries(Object.keys(snapshot.refs).map((ref) => [ref, { configured: false, writable: true }]));
  const merge = (left: any, right: any): any => {
    if (right === undefined) return left;
    if (left === undefined) return right;
    if (!left || typeof left !== "object" || Array.isArray(left) || !right || typeof right !== "object" || Array.isArray(right)) return right;
    return Object.fromEntries([...new Set([...Object.keys(left), ...Object.keys(right)])].map((key) => [key, merge(left[key], right[key])]));
  };
  const client = {
    call: async (method: string, args: Record<string, unknown>) => {
      calls.push({ method, args });
      if (method === "settings/describe") return settings;
      if (method === "credentials/describe") {
        const refs = args.refs as string[];
        return Object.fromEntries(refs.map((ref) => [ref, credentials[ref] ?? { configured: false, writable: false }]));
      }
      if (method === "credentials/set") {
        const ref = String(args.ref);
        credentials[ref] = { configured: ref !== options.badCredential, writable: true };
        return undefined;
      }
      const ns = String(args.ns);
      const view = settings.namespaces.find((row) => row.ns === ns);
      if (!view) throw new Error(`missing ${ns}`);
      if (method === "settings/update") {
        view.value = merge(view.value, args.patch);
        view.revision++;
        return view;
      }
      if (method === "settings/mutate") {
        for (const op of args.ops as Array<{ op: "set" | "unset"; path: string[]; value?: unknown }>) {
          if (op.op === "unset") {
            if (op.path[0] === "providers") delete view.value.providers[op.path[1]!];
            else delete view.value[op.path[0]!];
          } else if (op.path[0] === "providers") {
            view.value.providers[op.path[1]!] = op.value;
          } else view.value[op.path[0]!] = op.value;
        }
        view.revision++;
        return view;
      }
      if (method === "settings/replace") {
        view.value = options.replaceValues && Object.hasOwn(options.replaceValues, ns) ? options.replaceValues[ns] : args.section;
        view.revision++;
        return view;
      }
      throw new Error(`unexpected method ${method}`);
    },
  } as unknown as ChildRemoteClient;
  return { calls, client, settings, credentials };
}

test("running sync writes and reads back keys, routes, DeepSeek settings and the default", async () => {
  const input = prepared({
    deepseek: true,
    deepseekConfig: { apiKeyEnv: "DEEPSEEK_API_KEY" },
    refs: { GW_KEY: "gw-secret", DEEPSEEK_API_KEY: "deepseek-secret" },
  });
  const fx = fixture(input.snapshot);
  const { ctx, messages, results } = context();
  const result = await runLiveModelSync(fx.client, input, "space-a", ctx, approved(input));
  assert.ok(result);
  assert.ok(result.steps?.every((step) => step.status === "done"));
  assert.equal(fx.settings.namespaces.find((row) => row.ns === "llm-pi-ai")?.value.providers.mine.baseURL, "http://127.0.0.1:7/v1");
  assert.equal(fx.settings.namespaces.find((row) => row.ns === "llm-pi-ai")?.value.providers.gw.baseURL, "http://127.0.0.1:9/v1");
  assert.ok(fx.calls.some((call) => call.method === "settings/replace" && call.args.ns === "agent-default-model" && call.args.expectedRevision === 3));
  assert.ok(fx.calls.some((call) => call.method === "settings/update" && call.args.ns === "llm-deepseek-api-key"));
  assert.equal(JSON.stringify(result).includes("gw-secret"), false);
  assert.equal(JSON.stringify(result).includes("deepseek-secret"), false);
  assert.equal(messages.join("\n").includes("gw-secret"), false);
  assert.equal(results.at(-1)?.steps?.every((step) => step.status === "done"), true);
});

test("a live readback failure records written, failed and not-run items without secrets", async () => {
  const input = prepared({
    refs: { GOOD: "good-secret", BAD: "bad-secret", LATER: "later-secret" },
  });
  const fx = fixture(input.snapshot, { badCredential: "BAD" });
  const { ctx, results } = context();
  let failure: Error | undefined;
  await assert.rejects(runLiveModelSync(fx.client, input, "space-a", ctx, approved(input)), (error) => {
    failure = error as Error;
    return true;
  });
  assert.match(failure?.message ?? "", /written: credential:GOOD/);
  assert.match(failure?.message ?? "", /not written: credential:BAD, credential:LATER, settings:llm-pi-ai, settings:agent-default-model/);
  assert.equal(failure?.message.includes("good-secret"), false);
  assert.equal(failure?.message.includes("bad-secret"), false);
  assert.equal(fx.calls.some((call) => call.method === "credentials/set" && call.args.ref === "LATER"), false);
  assert.deepEqual(results.at(-1)?.steps?.map((step) => step.status), ["done", "failed", "not-run", "not-run", "not-run"]);
});

test("a missing settings namespace refuses before any write", async () => {
  const input = prepared();
  const fx = fixture(input.snapshot, { missingNamespaces: true });
  const { ctx, results } = context();
  await assert.rejects(runLiveModelSync(fx.client, input, "space-a", ctx, undefined), /No model settings were written|no configurable model namespace/);
  assert.equal(fx.calls.some((call) => call.method === "credentials/set" || call.method === "settings/update" || call.method === "settings/replace"), false);
  assert.ok(results.at(-1)?.steps?.every((step) => step.status === "not-run"));
});

test("provider credential records fail before the running write path", async () => {
  const input = prepared({ records: { "llm-pi-ai/gw": { kind: "api-key", key: "record-secret" } } });
  const fx = fixture(input.snapshot);
  const { ctx } = context();
  await assert.rejects(runLiveModelSync(fx.client, input, "space-a", ctx, undefined), (error: any) => error?.code === "control/unsupported" && /running settings API cannot copy/.test(error.message));
  assert.equal(fx.calls.length, 0);
});

test("the shared live capability check rejects over 64 steps before any Remote read", async () => {
  const input = prepared({ refs: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`KEY_${index}`, `secret-${index}`])) });
  const fx = fixture(input.snapshot);
  await assert.rejects(runLiveModelSync(fx.client, input, "space-a", context().ctx, undefined), (error: any) => error?.code === "control/unsupported" && /64/.test(error.message));
  assert.equal(fx.calls.length, 0);
});

test("a subsequent live sync removes only unchanged obsolete routes and retains unverifiable old refs", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-live-provenance-"));
  mkdirSync(join(home, "profiles", "space-a"), { recursive: true });
  writeFileSync(join(home, "profiles", "space-a", "cordis.patch.yml"), "[]\n");
  writeFileSync(join(home, ".credentials.yaml"), "version: 1\nrefs:\n  OLD_KEY: test-old-secret\n");
  const firstDump = `- id: llm-pi-ai
  config:
    providers:
      old: { api: openai-completions, baseURL: http://old.invalid, apiKeyEnv: OLD_KEY }
`;
  const first = await syncMainModels({ home, mainProfile: "web", spaceId: "space-a", dumpConfig: async () => firstDump });
  const input = {
    ...prepared({
      providers: { gw: { baseURL: "http://127.0.0.1:9/v1" } },
      refs: {},
      records: {},
      defaultModel: undefined,
    }),
    provenance: readModelSyncProvenance(home, "space-a"),
  };
  const fx = fixture(input.snapshot);
  fx.settings.namespaces = [
    { ns: "llm-pi-ai", value: { providers: {
      old: { api: "openai-completions", baseURL: "http://old.invalid", apiKeyEnv: "OLD_KEY" },
      changed: { api: "openai-completions", baseURL: "http://user.invalid", apiKeyEnv: "PERSONAL_KEY" },
    } }, revision: 1 },
  ];
  fx.credentials.OLD_KEY = { configured: true, writable: true, source: "file" };
  const expected = (await previewLiveModelSync(fx.client, input, "space-a")).summary;
  const result = await runLiveModelSync(fx.client, input, "space-a", context().ctx, expected);
  assert.deepEqual(fx.settings.namespaces[0]?.value.providers, {
    changed: { api: "openai-completions", baseURL: "http://user.invalid", apiKeyEnv: "PERSONAL_KEY" },
    gw: { baseURL: "http://127.0.0.1:9/v1" },
  });
  assert.ok(fx.calls.some(call => call.method === "settings/mutate" && JSON.stringify(call.args).includes('"op":"unset"')));
  assert.equal(fx.calls.some(call => call.method === "credentials/unset"), false);
  assert.deepEqual(result?.modelsSync?.cleanup?.removedRoutes, ["old"]);
  assert.deepEqual(result?.modelsSync?.cleanup?.retainedCredentials, [{ name: "OLD_KEY", reason: "live-value-unverifiable" }]);
  assert.equal(JSON.stringify(result).includes("test-gw-value"), false);
});

test("live default and DeepSeek cleanup uses one revision-bound edit and verifies removal", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-live-defaults-"));
  mkdirSync(join(home, "profiles", "space-a"), { recursive: true });
  writeFileSync(join(home, "profiles", "space-a", "cordis.patch.yml"), "[]\n");
  writeFileSync(join(home, ".credentials.yaml"), "version: 1\nrefs:\n  OLD_DEEPSEEK_KEY: test-old-deepseek-secret\n");
  await syncMainModels({
    home, mainProfile: "web", spaceId: "space-a",
    dumpConfig: async () => "- id: agent-default-model\n  config: { provider: old, model: old }\n- id: llm-deepseek\n  config:\n    apiKeyEnv: OLD_DEEPSEEK_KEY\n    baseURL: http://old-deepseek.invalid\n    oldField: old-value\n",
  });
  const input = {
    ...prepared({
      providers: {}, refs: {}, records: {}, defaultModel: undefined,
      deepseek: true, deepseekConfig: { baseURL: "http://new-deepseek.invalid" },
    }),
    provenance: readModelSyncProvenance(home, "space-a"),
  };
  const fx = fixture(input.snapshot);
  fx.settings.namespaces = [
    { ns: "llm-deepseek-api-key", value: { apiKeyEnv: "OLD_DEEPSEEK_KEY", baseURL: "http://old-deepseek.invalid", oldField: "old-value" }, revision: 9 },
    { ns: "agent-default-model", value: { provider: "old", model: "old" }, revision: 12 },
  ];
  const expected = (await previewLiveModelSync(fx.client, input, "space-a")).summary;
  const result = await runLiveModelSync(fx.client, input, "space-a", context().ctx, expected);
  const combined = fx.calls.find(call => call.method === "settings/mutate" && call.args.ns === "llm-deepseek-api-key");
  assert.equal(combined?.args.expectedRevision, 9);
  assert.ok(combined && JSON.stringify(combined.args.ops).includes('"op":"unset"'));
  assert.ok(combined && JSON.stringify(combined.args.ops).includes('["baseURL"]'));
  assert.deepEqual(fx.settings.namespaces[0]?.value, { baseURL: "http://new-deepseek.invalid" });
  assert.deepEqual(fx.settings.namespaces[1]?.value, {});
  assert.deepEqual(result?.modelsSync?.cleanup?.removedDefaults.sort(), ["agent-default-model", "llm-deepseek.apiKeyEnv", "llm-deepseek.oldField"]);
  assert.ok(result?.modelsSync?.cleanup?.retainedCredentials.some(row => row.name === "OLD_DEEPSEEK_KEY"));
});

test("a changed live cleanup preview conflicts before any write or provenance publication", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-live-conflict-"));
  mkdirSync(join(home, "profiles", "space-a"), { recursive: true });
  writeFileSync(join(home, "profiles", "space-a", "cordis.patch.yml"), "[]\n");
  writeFileSync(join(home, ".credentials.yaml"), "version: 1\nrefs:\n  OLD_KEY: test-old-secret\n");
  await syncMainModels({
    home, mainProfile: "web", spaceId: "space-a",
    dumpConfig: async () => "- id: llm-pi-ai\n  config:\n    providers:\n      old: { api: openai-completions, baseURL: http://old.invalid, apiKeyEnv: OLD_KEY }\n",
  });
  const provenancePath = join(home, "hub", "space-a", MODEL_SYNC_PROVENANCE_FILE);
  const provenance = readModelSyncProvenance(home, "space-a")!;
  rmSync(provenancePath);
  const input = {
    ...prepared({
      providers: { gw: { baseURL: "http://127.0.0.1:9/v1" } },
      refs: {}, records: {}, defaultModel: undefined,
    }),
    provenance,
    writeProvenance: (value: ModelSyncProvenance) => writeModelSyncProvenance(home, "space-a", value),
  };
  const fx = fixture(input.snapshot);
  fx.settings.namespaces = [
    { ns: "llm-pi-ai", value: { providers: {
      old: { api: "openai-completions", baseURL: "http://old.invalid", apiKeyEnv: "OLD_KEY" },
    } }, revision: 1 },
  ];
  const expected = (await previewLiveModelSync(fx.client, input, "space-a")).summary;
  fx.settings.namespaces[0]!.value.providers.old.baseURL = "http://user-takeover.invalid";
  await assert.rejects(
    runLiveModelSync(fx.client, input, "space-a", context().ctx, expected),
    (error: any) => error?.code === "control/conflict" && /Preview the sync again/.test(error.message),
  );
  const writes = new Set(["settings/mutate", "settings/update", "settings/replace", "credentials/set"]);
  assert.equal(fx.calls.some(call => writes.has(call.method)), false);
  assert.equal(existsSync(provenancePath), false);
});

test("live default-model removal accepts an inherited different value but rejects the synced value", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-live-inherited-default-"));
  mkdirSync(join(home, "profiles", "space-a"), { recursive: true });
  writeFileSync(join(home, "profiles", "space-a", "cordis.patch.yml"), "[]\n");
  writeFileSync(join(home, ".credentials.yaml"), "version: 1\nrefs: {}\n");
  await syncMainModels({
    home, mainProfile: "web", spaceId: "space-a",
    dumpConfig: async () => "- id: agent-default-model\n  config: { provider: old, model: old }\n",
  });
  const input = {
    ...prepared({ providers: {}, refs: {}, records: {}, defaultModel: undefined }),
    provenance: readModelSyncProvenance(home, "space-a"),
  };
  const inherited = fixture(input.snapshot, { replaceValues: { "agent-default-model": { provider: "base", model: "inherited" } } });
  inherited.settings.namespaces = [{ ns: "agent-default-model", value: { provider: "old", model: "old" }, revision: 12 }];
  const inheritedExpected = (await previewLiveModelSync(inherited.client, input, "space-a")).summary;
  const result = await runLiveModelSync(inherited.client, input, "space-a", context().ctx, inheritedExpected);
  assert.ok(result);
  assert.deepEqual(inherited.settings.namespaces[0]?.value, { provider: "base", model: "inherited" });

  const synced = fixture(input.snapshot, { replaceValues: { "agent-default-model": { provider: "old", model: "old" } } });
  synced.settings.namespaces = [{ ns: "agent-default-model", value: { provider: "old", model: "old" }, revision: 12 }];
  const syncedExpected = (await previewLiveModelSync(synced.client, input, "space-a")).summary;
  await assert.rejects(
    runLiveModelSync(synced.client, input, "space-a", context().ctx, syncedExpected),
    (error: any) => error?.code === "control/failed" && /retained the default model/.test(error.message),
  );
});

test("live sync replaces a same-named route and rejects a stale configuration readback", async () => {
  const input = prepared();
  const fx = fixture(input.snapshot);
  const value = fx.settings.namespaces.find(row => row.ns === "llm-pi-ai")!.value;
  value.providers.gw = { baseURL: "https://old.example/v1", headers: { stale: "old" } };
  await runLiveModelSync(fx.client, input, "space-a", context().ctx, approved(input));
  assert.deepEqual(value.providers.gw, input.snapshot.providers.gw);
  assert.ok(value.providers.mine);
  const stale = fixture(input.snapshot);
  stale.settings.namespaces.find(row => row.ns === "llm-pi-ai")!.value.providers.gw = { baseURL: "https://old.example/v1" };
  const call = stale.client.call.bind(stale.client);
  stale.client.call = async (method, args, signal) => method === "settings/mutate" ? undefined : call(method, args, signal);
  await assert.rejects(runLiveModelSync(stale.client, input, "space-a", context().ctx, approved(input)), /did not read back model route gw/);
  assert.equal(stale.calls.some(row => row.method === "settings/replace"), false);
});

test("a provider refusal cannot put a raw model key in diagnostic logs", async () => {
  const input = prepared();
  const errors: unknown[] = [];
  const log = {
    debug: () => true, info: () => true,
    error: (_event: string, _message: string, error: unknown) => { errors.push(error); return true; },
  } as unknown as DiagnosticLogger;
  const client = { call: async () => { throw new Error(`refused ${input.snapshot.refs.GW_KEY}`); } } as unknown as ChildRemoteClient;
  await assert.rejects(diagnosticOperation(log, "models.sync", {}, () => runLiveModelSync(client, input, "space-a", context().ctx, undefined)), /refused/);
  assert.equal(errors.length, 1);
  assert.equal(String(errors[0]).includes("gw-secret"), false);
});
