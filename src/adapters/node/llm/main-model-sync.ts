import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, join, normalize } from "node:path";
import { Document, isMap, isScalar, isSeq, parseDocument, visit, type Node, type YAMLMap } from "yaml";
import { atomicWrite } from "../atomic";
import { spaceDataRoot } from "../profile/space-data-root";
import { WorkbenchPublicError } from "../supervisor/errors";
import type { ModelSyncCleanupSummary, ModelSyncRetainedItem, ModelSyncSummary } from "../../../shared/workbench";
import type { SpaceModelConfig } from "../../../shared/spaces-control";
import { currentDiagnosticLogger } from "../diagnostics/operation-log";
import {
  newModelSyncEntry,
  modelSyncEntryMatches,
  modelSyncProvenancePath,
  readModelSyncProvenance,
  writeModelSyncProvenance,
  type ModelSyncProvenance,
  type ModelSyncProvenanceEntry,
} from "./model-sync-provenance";

export { MODEL_SYNC_PROVENANCE_FILE, readModelSyncProvenance, writeModelSyncProvenance } from "./model-sync-provenance";

/**
 * One-shot copy of the main space's model configuration into a managed
 * space: llm-pi-ai routes, the native DeepSeek configuration, the default
 * model and the credentials those routes reference. It runs at creation or
 * on an explicit user request, never on a schedule, and never rewrites a
 * space on its own afterwards. Routes the space added itself are kept.
 * Login grants (OAuth) are skipped and reported. Secret values only travel
 * from the main credentials file into the space's isolated credentials file;
 * summaries, errors and logs carry names only.
 */
export const PI_AI_ROW = "llm-pi-ai";
export const DEEPSEEK_ROW = "llm-deepseek";
export const DEFAULT_MODEL_ROW = "agent-default-model";
export const MODEL_SYNC_LIVE_STEP_LIMIT = 64;
const CREDENTIALS_ROW = "credentials";
const PI_AI_RECORD_SCOPE = "llm-pi-ai";
const DEEPSEEK_DEFAULT_KEY_REF = "DEEPSEEK_API_KEY";
const CREDENTIALS_FILE = ".credentials.yaml";
const REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HOME_PATH_RE = /^dshHomePath\((['"])([^'"\\]+)\1\)$/;

export type ModelSyncSkipReason = "login-grant" | "expression" | "unsupported";
export interface ModelSyncSkip { route: string; reason: ModelSyncSkipReason }

export interface MainModelSnapshot {
  providers: Record<string, Record<string, unknown>>;
  deepseek: boolean;
  deepseekConfig?: Record<string, unknown>;
  defaultModel?: { provider: string; model: string; reasoningEffort?: string };
  defaultModelSkipped?: string;
  refs: Record<string, string>;
  records: Record<string, unknown>;
  skipped: ModelSyncSkip[];
  missingCredentials: string[];
}

export type { ModelSyncSummary } from "../../../shared/workbench";

export interface ModelSyncInput {
  home: string;
  mainProfile: string;
  spaceId: string;
  dumpConfig(profile: string): Promise<string>;
}

function fail(message: string): never {
  throw new WorkbenchPublicError("workbench/failed", message);
}

type Row = YAMLMap<unknown, unknown>;

function parse(text: string, source: string): Document {
  const doc = parseDocument(text, { prettyErrors: false });
  if (doc.errors.length) fail(`${source} could not be parsed.`);
  return doc;
}

function rowsOf(doc: Document, source: string): Row[] {
  const contents = doc.contents;
  if (contents === null || contents === undefined) return [];
  if (!isSeq(contents)) fail(`${source} is not a patch list.`);
  return contents.items.filter((item): item is Row => isMap(item));
}

function onlyRow(doc: Document, id: string, source: string): Row | undefined {
  const found = rowsOf(doc, source).filter((row) => row.get("id") === id);
  if (found.length > 1) fail(`${source} has more than one ${id} row.`);
  return found[0];
}

const CORE_TAGS = new Set(["str", "int", "float", "bool", "null", "map", "seq", "omap", "pairs", "set", "timestamp", "binary"]
  .map((name) => `tag:yaml.org,2002:${name}`));

/** `!!js` resolves to tag:yaml.org,2002:js; anything outside the YAML core schema is host-evaluated. */
function isExpressionTag(tag: string | undefined): boolean {
  return Boolean(tag) && !CORE_TAGS.has(tag!);
}

/** Any non-core YAML tag (`!!js` expressions) is evaluated by the host and cannot be copied as data. */
export function hasExpression(node: unknown): boolean {
  let found = false;
  const check = (candidate: Node) => {
    if (isExpressionTag((candidate as { tag?: string }).tag)) found = true;
  };
  if (!node || typeof node !== "object") return false;
  if ("tag" in node) check(node as Node);
  visit(node as Node, { Node: (_key, candidate) => { check(candidate as Node); return found ? visit.BREAK : undefined; } });
  return found;
}

function configOf(row: Row | undefined): YAMLMap<unknown, unknown> | undefined {
  const config = row?.get("config", true);
  return isMap(config) ? config : undefined;
}

function plainString(node: unknown): string | undefined {
  if (!isScalar(node) || hasExpression(node) || typeof node.value !== "string") return undefined;
  return node.value;
}

function keyName(key: unknown): string {
  return isScalar(key) ? String(key.value) : String(key);
}

function mainCredentialsPath(dump: Document, home: string): string {
  const path = configOf(onlyRow(dump, CREDENTIALS_ROW, "main configuration"))?.get("path", true);
  if (path === undefined || path === null) return join(home, CREDENTIALS_FILE);
  if (!isScalar(path) || typeof path.value !== "string") fail("The main credentials location is not a path.");
  if (isExpressionTag((path as { tag?: string }).tag)) {
    const match = HOME_PATH_RE.exec(path.value.trim());
    const relative = match?.[2];
    if (!relative || isAbsolute(relative) || normalize(relative).split(/[\\/]/).includes("..")) {
      fail("The main credentials location could not be resolved.");
    }
    return join(home, relative);
  }
  if (!isAbsolute(path.value)) fail("The main credentials location could not be resolved.");
  return path.value;
}

interface CredentialsDocument { doc: Document; refs: Map<string, string>; records: Map<string, unknown> }

export function parseCredentials(text: string | undefined, source: string): CredentialsDocument {
  const doc = text === undefined || !text.trim() ? new Document({ version: 1 }) : parse(text, source);
  if (doc.contents === null || doc.contents === undefined) doc.contents = doc.createNode({ version: 1 }) as never;
  if (!isMap(doc.contents)) fail(`${source} is not a credentials document.`);
  if (doc.get("version") !== 1) fail(`${source} is not a version 1 credentials document.`);
  const refs = new Map<string, string>();
  const refsNode = doc.get("refs", true);
  if (isMap(refsNode)) {
    for (const pair of refsNode.items) {
      const value = isScalar(pair.value) ? pair.value.value : undefined;
      if (typeof value === "string") refs.set(keyName(pair.key), value);
    }
  }
  const records = new Map<string, unknown>();
  const recordsNode = doc.get("records", true);
  if (isMap(recordsNode)) {
    for (const pair of recordsNode.items) records.set(keyName(pair.key), nodeToJson(pair.value));
  }
  return { doc, refs, records };
}

function nodeToJson(value: unknown): unknown {
  if (isScalar(value)) return value.value;
  if (value && typeof value === "object" && "toJSON" in value && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return (value as { toJSON(): unknown }).toJSON();
  }
  return value;
}

/** Read the main space's composed configuration and credentials. Nothing is written. */
export function readMainModelSnapshot(
  dumpText: string,
  home: string,
  readFile: (path: string) => string | undefined = (path) => existsSync(path) ? readFileSync(path, "utf8") : undefined,
): MainModelSnapshot {
  const dump = parse(dumpText, "main configuration");
  const main = parseCredentials(readFile(mainCredentialsPath(dump, home)), "main credentials");
  const snapshot: MainModelSnapshot = { providers: {}, deepseek: false, refs: {}, records: {}, skipped: [], missingCredentials: [] };
  const missing = new Set<string>();
  const copyRef = (ref: unknown) => {
    if (typeof ref !== "string" || !REF_RE.test(ref)) return;
    const value = main.refs.get(ref);
    if (value === undefined) missing.add(ref);
    else snapshot.refs[ref] = value;
  };

  const providers = configOf(onlyRow(dump, PI_AI_ROW, "main configuration"))?.get("providers", true);
  if (isMap(providers)) {
    for (const pair of providers.items) {
      const route = keyName(pair.key);
      if (!isMap(pair.value)) { snapshot.skipped.push({ route, reason: "unsupported" }); continue; }
      if (hasExpression(pair.value)) { snapshot.skipped.push({ route, reason: "expression" }); continue; }
      const recordKey = `${PI_AI_RECORD_SCOPE}/${route}`;
      const record = main.records.get(recordKey) as { kind?: unknown } | undefined;
      if (record?.kind === "grant") { snapshot.skipped.push({ route, reason: "login-grant" }); continue; }
      const profile = pair.value.toJSON() as Record<string, unknown>;
      snapshot.providers[route] = profile;
      if (record?.kind === "api-key") snapshot.records[recordKey] = record;
      copyRef(profile.apiKeyEnv);
    }
  }

  const deepseekConfig = configOf(onlyRow(dump, DEEPSEEK_ROW, "main configuration"));
  if (deepseekConfig && hasExpression(deepseekConfig)) {
    snapshot.skipped.push({ route: DEEPSEEK_ROW, reason: "expression" });
  } else {
    const config = deepseekConfig?.items.length ? deepseekConfig.toJSON() as Record<string, unknown> : undefined;
    const ref = typeof config?.apiKeyEnv === "string" ? config.apiKeyEnv : DEEPSEEK_DEFAULT_KEY_REF;
    const key = REF_RE.test(ref) ? main.refs.get(ref) : undefined;
    if (config) snapshot.deepseekConfig = config;
    if (key !== undefined) snapshot.refs[ref] = key;
    else if (config) missing.add(ref);
    snapshot.deepseek = Boolean(config) || key !== undefined;
  }

  const selection = configOf(onlyRow(dump, DEFAULT_MODEL_ROW, "main configuration"));
  const provider = plainString(selection?.get("provider", true));
  const model = plainString(selection?.get("model", true));
  if (provider && model) {
    if (snapshot.skipped.some((skip) => skip.route === provider)) snapshot.defaultModelSkipped = provider;
    else {
      const reasoningEffort = plainString(selection?.get("reasoningEffort", true));
      snapshot.defaultModel = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
    }
  }
  for (const ref of Object.keys(snapshot.refs)) missing.delete(ref);
  snapshot.missingCredentials = [...missing].sort();
  return snapshot;
}

export function summarizeSnapshot(mainProfile: string, snapshot: MainModelSnapshot): ModelSyncSummary {
  return {
    mainProfile,
    routes: Object.keys(snapshot.providers),
    deepseek: snapshot.deepseek,
    ...(snapshot.defaultModel ? { defaultModel: `${snapshot.defaultModel.provider}/${snapshot.defaultModel.model}` } : {}),
    ...(snapshot.defaultModelSkipped ? { defaultModelSkipped: snapshot.defaultModelSkipped } : {}),
    credentials: [...Object.keys(snapshot.refs), ...Object.keys(snapshot.records)].sort(),
    skipped: snapshot.skipped,
    missingCredentials: snapshot.missingCredentials,
  };
}

/** Merge the snapshot into a space's user patch layer. Other rows and the space's own routes stay. */
export function applySnapshotToPatch(text: string, snapshot: MainModelSnapshot, source = "space patch", cleanup?: ModelSyncCleanupSummary): string {
  const doc = parse(text, source);
  if (doc.contents === null || doc.contents === undefined) doc.contents = doc.createNode([]) as never;
  const seq = doc.contents;
  if (!isSeq(seq)) fail(`${source} is not a patch list.`);
  seq.flow = false;
  const ensureRow = (id: string): Row => {
    const existing = onlyRow(doc, id, source);
    if (existing) return existing;
    const row = doc.createNode({ id }) as Row;
    seq.items.push(row);
    return row;
  };
  const ensureConfig = (row: Row): YAMLMap<unknown, unknown> => {
    const current = row.get("config", true);
    if (current !== undefined && current !== null && !isMap(current)) fail(`${source} has a non-mapping config.`);
    if (isMap(current)) {
      if (hasExpression(current)) fail(`${source} uses an expression in a model row.`);
      return current;
    }
    const created = doc.createNode({}) as YAMLMap<unknown, unknown>;
    row.set("config", created);
    return created;
  };
  const routes = Object.entries(snapshot.providers);
  if (routes.length || cleanup?.removedRoutes.length) {
    const config = ensureConfig(ensureRow(PI_AI_ROW));
    const existing = config.get("providers", true);
    if (existing !== undefined && existing !== null && !isMap(existing)) fail("The space llm-pi-ai providers is not a mapping.");
    let providers: YAMLMap<unknown, unknown>;
    if (isMap(existing)) providers = existing;
    else {
      providers = doc.createNode({}) as YAMLMap<unknown, unknown>;
      config.set("providers", providers);
    }
    for (const route of cleanup?.removedRoutes ?? []) providers.delete(route);
    for (const [route, profile] of routes) providers.set(route, doc.createNode(profile));
  }
  const deepseekCleanup = (cleanup?.removedDefaults ?? []).filter(name => name.startsWith(`${DEEPSEEK_ROW}.`)).map(name => name.slice(DEEPSEEK_ROW.length + 1));
  if (snapshot.deepseekConfig || deepseekCleanup.length) {
    const config = ensureConfig(ensureRow(DEEPSEEK_ROW));
    for (const key of deepseekCleanup) config.delete(key);
    for (const [key, value] of Object.entries(snapshot.deepseekConfig ?? {})) config.set(key, doc.createNode(value));
    if (!config.items.length) {
      const row = onlyRow(doc, DEEPSEEK_ROW, source);
      row?.delete("config");
    }
  }
  if (snapshot.defaultModel || cleanup?.removedDefaults.includes(DEFAULT_MODEL_ROW)) {
    const row = ensureRow(DEFAULT_MODEL_ROW);
    if (!snapshot.defaultModel) {
      const index = seq.items.findIndex(item => item === row);
      if (index < 0) fail(`${source} default-model row could not be removed precisely.`);
      seq.items.splice(index, 1);
    } else {
      const config = ensureConfig(row);
      config.set("provider", snapshot.defaultModel.provider);
      config.set("model", snapshot.defaultModel.model);
      if (snapshot.defaultModel.reasoningEffort) config.set("reasoningEffort", snapshot.defaultModel.reasoningEffort);
      else config.delete("reasoningEffort");
    }
  }
  const body = doc.toString({ lineWidth: 0 });
  return body.endsWith("\n") ? body : `${body}\n`;
}

/** Add the referenced credentials to a space's isolated credentials document. */
export function applySnapshotToCredentials(text: string | undefined, snapshot: MainModelSnapshot, cleanup?: ModelSyncCleanupSummary): string {
  const { doc } = parseCredentials(text, "space credentials");
  for (const ref of cleanup?.removedCredentials.filter(key => !key.includes("/")) ?? []) doc.deleteIn(["refs", ref]);
  for (const key of cleanup?.removedCredentials.filter(key => key.includes("/")) ?? []) doc.deleteIn(["records", key]);
  for (const [ref, value] of Object.entries(snapshot.refs)) doc.setIn(["refs", ref], value);
  for (const [key, record] of Object.entries(snapshot.records)) doc.setIn(["records", key], doc.createNode(record));
  const body = doc.toString({ lineWidth: 0 });
  return body.endsWith("\n") ? body : `${body}\n`;
}

function needsCredentials(snapshot: MainModelSnapshot): boolean {
  return Object.keys(snapshot.refs).length > 0 || Object.keys(snapshot.records).length > 0;
}

/** Same admission bound for preview and execution; creation/file sync has no Remote step limit. */
export function modelSyncLiveStepNames(snapshot: MainModelSnapshot, cleanup?: Pick<ModelSyncCleanupSummary, "removedRoutes" | "removedDefaults">): string[] {
  return [
    ...Object.keys(snapshot.refs).map(ref => `credential:${ref}`),
    ...(Object.keys(snapshot.providers).length || cleanup?.removedRoutes.length ? [`settings:${PI_AI_ROW}`] : []),
    ...(snapshot.deepseekConfig || cleanup?.removedDefaults.some(name => name.startsWith(`${DEEPSEEK_ROW}.`)) ? [`settings:${DEEPSEEK_ROW}`] : []),
    ...(snapshot.defaultModel ? [`settings:${DEFAULT_MODEL_ROW}`] : []),
    ...(cleanup?.removedDefaults ?? []).filter(name => name === DEFAULT_MODEL_ROW).map(name => `settings-unset:${name}`),
  ];
}

export function assertModelSyncLiveCapable(snapshot: MainModelSnapshot, cleanup?: Pick<ModelSyncCleanupSummary, "removedRoutes" | "removedDefaults">): void {
  if (Object.keys(snapshot.records).length) {
    throw new WorkbenchPublicError(
      "workbench/unsupported",
      "The main space has provider credential records that the running settings API cannot copy. Stop the space and sync while stopped; no model settings were written.",
    );
  }
  if (modelSyncLiveStepNames(snapshot, cleanup).length > MODEL_SYNC_LIVE_STEP_LIMIT) {
    throw new WorkbenchPublicError(
      "workbench/unsupported",
      `The model sync exceeds the ${MODEL_SYNC_LIVE_STEP_LIMIT}-entry running Remote limit. Stop the space and sync while stopped; no model settings were written.`,
    );
  }
}

/** Preview and execution use the exact same first-class cleanup summary. */
export function withModelSyncCleanup(summary: ModelSyncSummary, cleanup: ModelSyncCleanupSummary): ModelSyncSummary {
  return { ...summary, cleanup: {
    removedRoutes: [...cleanup.removedRoutes],
    removedCredentials: [...cleanup.removedCredentials],
    removedDefaults: [...cleanup.removedDefaults],
    retainedRoutes: cleanup.retainedRoutes.map(row => ({ ...row })),
    retainedCredentials: cleanup.retainedCredentials.map(row => ({ ...row })),
    retainedDefaults: cleanup.retainedDefaults.map(row => ({ ...row })),
    unsupportedRecords: [...cleanup.unsupportedRecords],
  } };
}

export function emptyModelSyncCleanup(): ModelSyncCleanupSummary {
  return { removedRoutes: [], removedCredentials: [], removedDefaults: [], retainedRoutes: [], retainedCredentials: [], retainedDefaults: [], unsupportedRecords: [] };
}

export function buildModelSyncProvenance(spaceId: string, mainProfile: string, snapshot: MainModelSnapshot): ModelSyncProvenance {
  const selection = snapshot.defaultModel;
  return {
    schemaVersion: 1,
    spaceId,
    mainProfile,
    routes: Object.fromEntries(Object.entries(snapshot.providers).map(([route, config]) => [route, newModelSyncEntry(config)])),
    deepseek: Object.fromEntries(Object.entries(snapshot.deepseekConfig ?? {}).map(([key, value]) => [key, newModelSyncEntry(value)])),
    ...(selection ? { defaultModel: newModelSyncEntry(selection) } : {}),
    refs: Object.fromEntries(Object.entries(snapshot.refs).map(([ref, value]) => [ref, newModelSyncEntry(value)])),
    records: Object.fromEntries(Object.entries(snapshot.records).map(([key, value]) => [key, newModelSyncEntry(value)])),
  };
}

function retained(name: string, reason: ModelSyncRetainedItem["reason"]): ModelSyncRetainedItem {
  return { name, reason };
}

function routeCredentialRefs(value: unknown): string[] {
  const row = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  return typeof row?.apiKeyEnv === "string" && REF_RE.test(row.apiKeyEnv) ? [row.apiKeyEnv] : [];
}

interface NamespaceLike { ns: string; value?: unknown; revision: number }
interface SettingsLike { namespaces: NamespaceLike[] }
function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function referencedRefsAfterSync(
  snapshot: MainModelSnapshot,
  target: { providers?: Row; deepseek?: Row; defaultModel?: Row; credentials?: CredentialsDocument; settings?: SettingsLike },
  cleanup: ModelSyncCleanupSummary,
  live: boolean,
): Set<string> {
  const refs = new Set<string>();
  const routes: Record<string, unknown> = {};
  if (live) {
    Object.assign(routes, recordValue(recordValue(target.settings?.namespaces.find(row => row.ns === PI_AI_ROW)?.value)?.providers) ?? {});
  } else {
    const current = target.providers?.get("providers", true);
    if (isMap(current)) for (const pair of current.items) routes[keyName(pair.key)] = isMap(pair.value) ? pair.value.toJSON() : undefined;
  }
  for (const route of cleanup.removedRoutes) delete routes[route];
  Object.assign(routes, snapshot.providers);
  for (const value of Object.values(routes)) for (const ref of routeCredentialRefs(value)) refs.add(ref);
  const currentDeepseek = live
    ? target.settings?.namespaces.find(row => row.ns === DEEPSEEK_ROW || row.ns === "llm-deepseek-api-key")?.value
    : target.deepseek?.toJSON();
  const deepseek = { ...(recordValue(currentDeepseek) ?? {}) };
  for (const name of cleanup.removedDefaults.filter(row => row.startsWith(`${DEEPSEEK_ROW}.`))) delete deepseek[name.slice(DEEPSEEK_ROW.length + 1)];
  Object.assign(deepseek, snapshot.deepseekConfig ?? {});
  if (Object.keys(deepseek).length) {
    const ref = typeof deepseek.apiKeyEnv === "string" ? deepseek.apiKeyEnv : DEEPSEEK_DEFAULT_KEY_REF;
    refs.add(ref);
  }
  return refs;
}

/** Build only ledger-backed candidates. Live credentials remain retained because no value read exists. */
export function planModelSyncCleanup(
  snapshot: MainModelSnapshot,
  previous: ModelSyncProvenance | undefined,
  target: { providers?: Row; deepseek?: Row; defaultModel?: Row; credentials?: CredentialsDocument; settings?: SettingsLike },
  live = false,
): ModelSyncCleanupSummary {
  const cleanup = emptyModelSyncCleanup();
  if (!previous) return cleanup;
  const currentRoutes = target.providers?.get("providers", true);
  const routes = isMap(currentRoutes) ? currentRoutes : undefined;
  for (const [route, before] of Object.entries(previous.routes)) {
    if (Object.hasOwn(snapshot.providers, route)) continue;
    if (live) {
      const providers = recordValue(recordValue(target.settings?.namespaces.find(row => row.ns === PI_AI_ROW)?.value)?.providers) ?? {};
      if (!Object.hasOwn(providers, route)) continue;
      if (!modelSyncEntryMatches(before, providers[route])) cleanup.retainedRoutes.push(retained(route, "changed"));
      else cleanup.removedRoutes.push(route);
    } else {
      const actual = routes?.get(route, true);
      if (actual === undefined || actual === null) continue;
      if (!isMap(actual) || hasExpression(actual) || !modelSyncEntryMatches(before, actual.toJSON())) cleanup.retainedRoutes.push(retained(route, "changed"));
      else cleanup.removedRoutes.push(route);
    }
  }
  for (const [key, before] of Object.entries(previous.records)) {
    if (Object.hasOwn(snapshot.records, key)) continue;
    if (!live) {
      const value = target.credentials?.records.get(key);
      if (value === undefined) continue;
      if (modelSyncEntryMatches(before, value)) cleanup.removedCredentials.push(key);
      else cleanup.retainedCredentials.push(retained(key, "changed"));
    }
    // The official running Remote has no provider-record delete surface.
    if (live && !cleanup.unsupportedRecords.includes(key)) cleanup.unsupportedRecords.push(key);
  }
  for (const [key, before] of Object.entries(previous.deepseek)) {
    if (snapshot.deepseekConfig && Object.hasOwn(snapshot.deepseekConfig, key)) continue;
    const actual = live
      ? [...(target.settings?.namespaces ?? [])].filter(row => row.ns === DEEPSEEK_ROW || row.ns === "llm-deepseek-api-key").map(row => recordValue(row.value)?.[key]).find(value => value !== undefined)
      : target.deepseek?.get(key, true) !== undefined ? nodeToJson(target.deepseek?.get(key, true)) : undefined;
    if (actual === undefined || actual === null) continue;
    if (modelSyncEntryMatches(before, actual)) cleanup.removedDefaults.push(`${DEEPSEEK_ROW}.${key}`);
    else cleanup.retainedDefaults.push(retained(`${DEEPSEEK_ROW}.${key}`, "changed"));
  }
  const refs = referencedRefsAfterSync(snapshot, target, cleanup, live);
  for (const [ref, before] of Object.entries(previous.refs)) {
    if (Object.hasOwn(snapshot.refs, ref)) continue;
    if (refs.has(ref)) { cleanup.retainedCredentials.push(retained(ref, "referenced")); continue; }
    if (live) {
      cleanup.retainedCredentials.push(retained(ref, "live-value-unverifiable"));
      continue;
    }
    const value = target.credentials?.refs.get(ref);
    if (value === undefined) continue;
    if (modelSyncEntryMatches(before, value)) cleanup.removedCredentials.push(ref);
    else cleanup.retainedCredentials.push(retained(ref, "changed"));
  }
  if (previous.defaultModel && !snapshot.defaultModel) {
    const actual = live
      ? target.settings?.namespaces.find(row => row.ns === DEFAULT_MODEL_ROW)?.value
      : target.defaultModel?.toJSON();
    if (actual !== undefined && actual !== null && Object.keys(recordValue(actual) ?? {}).length) {
      if (modelSyncEntryMatches(previous.defaultModel, actual)) cleanup.removedDefaults.push(DEFAULT_MODEL_ROW);
      else cleanup.retainedDefaults.push(retained(DEFAULT_MODEL_ROW, "changed"));
    }
  }
  return cleanup;
}

export interface PreparedMainModelSync {
  readonly summary: ModelSyncSummary;
  /** Supervisor memory only: never serialize this snapshot into plans, jobs or logs. */
  readonly snapshot: MainModelSnapshot;
  /** Prior non-secret ownership ledger; undefined proves no earlier sync. */
  readonly provenance?: ModelSyncProvenance;
  /** Internal stopped-file cleanup plan; live mode constructs its Remote equivalent. */
  readonly cleanup: ModelSyncCleanupSummary;
  /** Direct-file writer for a stopped or crashed target. */
  apply(spaceId: string): Promise<ModelSyncSummary>;
  /** Supervisor-private atomic publication and strict readback after a successful live sync. */
  writeProvenance(value: ModelSyncProvenance): void;
}

/** Read the main space before any target is stopped; credentials stay in this preparation. */
export async function prepareMainModelSync(input: ModelSyncInput): Promise<PreparedMainModelSync> {
  if (input.spaceId === "web" || input.spaceId === input.mainProfile) fail("The main space cannot be a sync target.");
  const snapshot = readMainModelSnapshot(await input.dumpConfig(input.mainProfile), input.home);
  const base = summarizeSnapshot(input.mainProfile, snapshot);
  const provenance = readModelSyncProvenance(input.home, input.spaceId);
  const patchPath = join(input.home, "profiles", input.spaceId, "cordis.patch.yml");
  const patch = existsSync(patchPath) ? parse(readFileSync(patchPath, "utf8"), "space patch") : undefined;
  const credentialsPath = join(spaceDataRoot(input.home, input.spaceId), CREDENTIALS_FILE);
  const credentials = existsSync(credentialsPath) ? parseCredentials(readFileSync(credentialsPath, "utf8"), "space credentials") : undefined;
  const cleanup = planModelSyncCleanup(snapshot, provenance, {
    ...(patch ? {
      providers: configOf(onlyRow(patch, PI_AI_ROW, "space patch")),
      deepseek: configOf(onlyRow(patch, DEEPSEEK_ROW, "space patch")),
      defaultModel: configOf(onlyRow(patch, DEFAULT_MODEL_ROW, "space patch")),
    } : {}),
    ...(credentials ? { credentials } : {}),
  });
  const summary = withModelSyncCleanup(base, cleanup);
  currentDiagnosticLogger()?.info("models.snapshot-read", "The main-space model snapshot was read.", {
    main: input.mainProfile,
    space: input.spaceId,
    routes: summary.routes.length,
    credentials: summary.credentials.length,
    skipped: summary.skipped.length,
    missingCredentials: summary.missingCredentials.length,
    defaultModel: summary.defaultModel ?? null,
    cleanupRoutes: cleanup.removedRoutes.length,
    cleanupCredentials: cleanup.removedCredentials.length,
    retained: cleanup.retainedRoutes.length + cleanup.retainedCredentials.length + cleanup.retainedDefaults.length,
  });
  return {
    summary,
    snapshot,
    ...(provenance ? { provenance } : {}),
    cleanup,
    apply: async (spaceId: string) => {
      if (spaceId !== input.spaceId) fail("The prepared model sync target changed.");
      return applyMainModelSnapshot(input.home, input.mainProfile, spaceId, snapshot, cleanup, provenance);
    },
    writeProvenance: (value) => {
      writeModelSyncProvenance(input.home, input.spaceId, value);
      if (!isDeepStrictEqual(readModelSyncProvenance(input.home, input.spaceId), value) ||
          readFileSync(modelSyncProvenancePath(input.home, input.spaceId), "utf8") !== `${JSON.stringify(value, null, 2)}\n`) {
        fail(`The space ${input.spaceId} model sync provenance could not be verified after writing.`);
      }
    },
  };
}

/** Read-only: what a sync would copy right now. */
export async function previewMainModelSync(input: ModelSyncInput): Promise<ModelSyncSummary> {
  return (await prepareMainModelSync(input)).summary;
}

/** Compare the freshly read summary with the one the user approved, before any write. */
export function assertModelSyncPreview(prepared: PreparedMainModelSync, expected: ModelSyncSummary | undefined): void {
  if (!expected || !isDeepStrictEqual(prepared.summary, expected)) {
    throw new WorkbenchPublicError(
      "workbench/conflict",
      "The main space model settings changed after this preview. Preview the sync again; the target was not changed.",
    );
  }
  currentDiagnosticLogger()?.debug("models.preview-matched", "The freshly read model snapshot matches the approved preview.", { main: prepared.summary.mainProfile });
}

/** The target's own model settings, for the persistent card. No model calls are made. */
export function readSpaceModelConfig(home: string, spaceId: string): SpaceModelConfig {
  const patchPath = join(home, "profiles", spaceId, "cordis.patch.yml");
  if (!existsSync(patchPath)) return { status: "unconfigured", routeNames: [], defaultModel: null, missingCredentials: [] };
  const patch = parse(readFileSync(patchPath, "utf8"), "space patch");
  const credentialsPath = join(spaceDataRoot(home, spaceId), CREDENTIALS_FILE);
  const credentials = parseCredentials(existsSync(credentialsPath) ? readFileSync(credentialsPath, "utf8") : undefined, "space credentials");
  const routeNames: string[] = [];
  const missing = new Set<string>();
  const providers = configOf(onlyRow(patch, PI_AI_ROW, "space patch"))?.get("providers", true);
  if (isMap(providers)) {
    for (const pair of providers.items) {
      const route = keyName(pair.key);
      routeNames.push(route);
      if (!isMap(pair.value)) continue;
      const ref = plainString(pair.value.get("apiKeyEnv", true));
      if (ref && !credentials.refs.has(ref) && !credentials.records.has(`${PI_AI_RECORD_SCOPE}/${route}`)) missing.add(ref);
    }
  }
  const deepseek = configOf(onlyRow(patch, DEEPSEEK_ROW, "space patch"));
  if (deepseek) {
    const configuredRef = plainString(deepseek.get("apiKeyEnv", true));
    const ref = configuredRef ?? DEEPSEEK_DEFAULT_KEY_REF;
    if (!credentials.refs.has(ref)) missing.add(ref);
  }
  const selection = configOf(onlyRow(patch, DEFAULT_MODEL_ROW, "space patch"));
  const provider = plainString(selection?.get("provider", true));
  const model = plainString(selection?.get("model", true));
  const defaultModel = provider && model ? `${provider}/${model}` : null;
  const hasModels = routeNames.length > 0 || Boolean(deepseek);
  const missingCredentials = [...missing].sort();
  return {
    status: !hasModels && !defaultModel ? "unconfigured" : defaultModel && missingCredentials.length === 0 ? "configured" : "incomplete",
    routeNames,
    defaultModel,
    missingCredentials,
  };
}

/** Write both files, then read both back. A failure leaves the real files as they are. */
async function applyMainModelSnapshot(home: string, mainProfile: string, spaceId: string, snapshot: MainModelSnapshot, cleanup: ModelSyncCleanupSummary, previous?: ModelSyncProvenance): Promise<ModelSyncSummary> {
  const log = currentDiagnosticLogger();
  if (spaceId === "web" || spaceId === mainProfile) fail("The main space cannot be a sync target.");
  const patchPath = join(home, "profiles", spaceId, "cordis.patch.yml");
  if (!existsSync(patchPath)) fail(`The space ${spaceId} has no profile patch.`);
  const currentPatch = readFileSync(patchPath, "utf8");
  const credentialsPath = join(spaceDataRoot(home, spaceId), CREDENTIALS_FILE);
  const current = existsSync(credentialsPath) ? readFileSync(credentialsPath, "utf8") : undefined;
  // Recompute ownership against the actual write-time files; a drift never
  // authorizes deletion and is reported as a conflict before either write.
  const currentProvenance = readModelSyncProvenance(home, spaceId);
  const actual = planModelSyncCleanup(snapshot, currentProvenance, {
    providers: configOf(onlyRow(parse(currentPatch, "space patch"), PI_AI_ROW, "space patch")),
    deepseek: configOf(onlyRow(parse(currentPatch, "space patch"), DEEPSEEK_ROW, "space patch")),
    defaultModel: configOf(onlyRow(parse(currentPatch, "space patch"), DEFAULT_MODEL_ROW, "space patch")),
    credentials: parseCredentials(current, "space credentials"),
  });
  if (!isDeepStrictEqual(actual, cleanup) || !isDeepStrictEqual(currentProvenance, previous)) {
    throw new WorkbenchPublicError("workbench/conflict", "The target model settings or sync provenance changed after preview. No model files were written.");
  }
  const patched = applySnapshotToPatch(currentPatch, snapshot, "space patch", cleanup);
  const patchedCredentials = needsCredentials(snapshot) || cleanup.removedCredentials.length
    ? applySnapshotToCredentials(current, snapshot, cleanup) : undefined;
  if (patchedCredentials !== undefined) {
    log?.info("models.credentials-write", "Referenced credentials are being written; values are omitted.", { space: spaceId, count: Object.keys(snapshot.refs).length + Object.keys(snapshot.records).length, removed: cleanup.removedCredentials.length });
    atomicWrite(credentialsPath, patchedCredentials);
  }
  log?.info("models.patch-write", "Model settings are being written.", { space: spaceId, routes: Object.keys(snapshot.providers).length, removedRoutes: cleanup.removedRoutes.length });
  atomicWrite(patchPath, patched);
  if (patchedCredentials !== undefined && readFileSync(credentialsPath, "utf8") !== patchedCredentials) {
    fail(`The space ${spaceId} credentials could not be verified after writing.`);
  }
  if (readFileSync(patchPath, "utf8") !== patched) fail(`The space ${spaceId} model patch could not be verified after writing.`);
  const next = mergeModelSyncProvenance(buildModelSyncProvenance(spaceId, mainProfile, snapshot), previous, cleanup);
  const provenancePath = modelSyncProvenancePath(home, spaceId);
  writeModelSyncProvenance(home, spaceId, next);
  if (!isDeepStrictEqual(readModelSyncProvenance(home, spaceId), next) || readFileSync(provenancePath, "utf8") !== `${JSON.stringify(next, null, 2)}\n`) {
    fail(`The space ${spaceId} model sync provenance could not be verified after writing.`);
  }
  log?.info("models.write-verified", "Model settings, credentials and provenance readback matched the prepared changes.", { space: spaceId });
  return withModelSyncCleanup(summarizeSnapshot(mainProfile, snapshot), cleanup);
}

/** Keep retained prior entries as evidence; newly written entries replace only their own keys. */
export function mergeModelSyncProvenance(next: ModelSyncProvenance, previous: ModelSyncProvenance | undefined, cleanup: ModelSyncCleanupSummary): ModelSyncProvenance {
  if (!previous) return next;
  const merged: ModelSyncProvenance = { ...next, routes: { ...next.routes }, deepseek: { ...next.deepseek }, refs: { ...next.refs }, records: { ...next.records } };
  const keep = <K extends "routes" | "deepseek" | "refs" | "records">(kind: K, names: string[]): void => {
    for (const name of names) {
      if (Object.hasOwn(previous[kind], name) && !Object.hasOwn(merged[kind], name)) {
        (merged[kind] as Record<string, ModelSyncProvenanceEntry>)[name] = previous[kind][name]!;
      }
    }
  };
  keep("routes", cleanup.retainedRoutes.map(row => row.name));
  keep("refs", cleanup.retainedCredentials.map(row => row.name).filter(name => !name.includes("/")));
  keep("records", cleanup.retainedCredentials.map(row => row.name).filter(name => name.includes("/")));
  keep("records", cleanup.unsupportedRecords);
  keep("deepseek", cleanup.retainedDefaults.map(row => row.name).filter(name => name.startsWith(`${DEEPSEEK_ROW}.`)).map(name => name.slice(DEEPSEEK_ROW.length + 1)));
  if (previous.defaultModel && !next.defaultModel && cleanup.retainedDefaults.some(row => row.name === DEFAULT_MODEL_ROW)) merged.defaultModel = previous.defaultModel;
  return merged;
}

/** Creation-time copy; explicit syncs prepare and recheck through SupervisorPlans. */
export async function syncMainModels(input: ModelSyncInput): Promise<ModelSyncSummary> {
  return (await prepareMainModelSync(input)).apply(input.spaceId);
}

/** Job step details are public records capped at this length. */
export const MODEL_SYNC_DETAIL_MAX = 300;

/**
 * One public line for a job step: names and counts, never values. Long lists
 * fold into counts (routes first, then skip reasons, then missing keys) so the
 * line fits a job step and the skipped route names stay visible longest.
 */
export function describeModelSync(summary: ModelSyncSummary): string {
  const render = (fold: number): string => {
    const parts = [`main: ${summary.mainProfile}`];
    if (!summary.routes.length) parts.push("routes: none");
    else parts.push(fold >= 1 ? `routes: ${summary.routes.length}` : `routes: ${summary.routes.join(", ")}`);
    if (summary.deepseek) parts.push("deepseek");
    if (summary.defaultModel) parts.push(`default: ${summary.defaultModel}`);
    if (summary.credentials.length) parts.push(`credentials: ${summary.credentials.length}`);
    if (summary.skipped.length) {
      parts.push(fold >= 2
        ? `skipped: ${summary.skipped.map((skip) => skip.route).join(", ")}`
        : `skipped: ${summary.skipped.map((skip) => `${skip.route} (${skip.reason})`).join(", ")}`);
    }
    if (summary.missingCredentials.length) {
      parts.push(fold >= 3
        ? `not in main credentials file: ${summary.missingCredentials.length}`
        : `not in main credentials file: ${summary.missingCredentials.join(", ")}`);
    }
    return parts.join("; ");
  };
  for (let fold = 0; fold <= 3; fold += 1) {
    const line = render(fold);
    if (line.length <= MODEL_SYNC_DETAIL_MAX) return line;
  }
  return `${render(3).slice(0, MODEL_SYNC_DETAIL_MAX - 1)}…`;
}
