import type { ModelSyncCleanupSummary, ModelSyncSummary, WorkbenchJob, WorkbenchJobStep } from "../../../shared/workbench";
import { isDeepStrictEqual } from "node:util";
import { ControlPublicError } from "../../../shared/control";
import { redactCredentials, redactPublicReason } from "../../../shared/public-reason";
import { sanitizeLogText } from "../diagnostics/diagnostics";
import { WorkbenchPublicError } from "../supervisor/errors";
import { currentDiagnosticLogger } from "../diagnostics/operation-log";
import type { WorkbenchJobContext } from "../maintenance/workbench-jobs";
import type { ChildRemoteClient } from "../supervisor/child-remote";
import {
  DEFAULT_MODEL_ROW,
  DEEPSEEK_ROW,
  PI_AI_ROW,
  assertModelSyncLiveCapable,
  buildModelSyncProvenance,
  describeModelSync,
  mergeModelSyncProvenance,
  modelSyncLiveStepNames,
  planModelSyncCleanup,
  withModelSyncCleanup,
  type MainModelSnapshot,
  type PreparedMainModelSync,
} from "./main-model-sync";
import { modelSyncEntryMatches, type ModelSyncProvenance, type ModelSyncProvenanceEntry } from "./model-sync-provenance";

interface NamespaceView {
  ns: string;
  value?: unknown;
  revision: number;
}

interface SettingsView {
  writable: boolean;
  namespaces: NamespaceView[];
}

interface CredentialInfo {
  configured: boolean;
  writable: boolean;
  source?: string;
}

export interface LiveModelSyncPreview {
  summary: ModelSyncSummary;
  cleanup: ModelSyncCleanupSummary;
  settings: SettingsView;
  namespaces: Map<string, NamespaceView>;
  credentials: Record<string, CredentialInfo>;
  stepNames: string[];
}

type Step = WorkbenchJobStep & { name: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function safeReason(error: unknown, snapshot: MainModelSnapshot): string {
  const secrets = [
    ...Object.values(snapshot.refs),
    ...Object.values(snapshot.records).flatMap((row) => {
      const value = record(row);
      return [
        typeof value?.key === "string" ? value.key : "",
        ...Object.values(record(value?.env) ?? {}).filter((item): item is string => typeof item === "string"),
      ];
    }),
  ].filter(Boolean);
  try {
    const raw = error instanceof Error ? error.message : String(error ?? "");
    return redactCredentials(redactPublicReason(sanitizeLogText(raw)), secrets).slice(0, 500) || "The running space refused the model sync.";
  } catch {
    return "The running space refused the model sync.";
  }
}

function settingsView(value: unknown): SettingsView {
  const root = record(value);
  if (!root || typeof root.writable !== "boolean" || !Array.isArray(root.namespaces)) {
    throw new ControlPublicError("control/failed", "settings/describe returned a malformed result.");
  }
  const namespaces = root.namespaces.map((candidate) => {
    const row = record(candidate);
    if (!row || typeof row.ns !== "string" || typeof row.revision !== "number" || !Number.isInteger(row.revision) || row.revision < 0) {
      throw new ControlPublicError("control/failed", "settings/describe returned a malformed namespace.");
    }
    return { ns: row.ns, value: row.value, revision: row.revision };
  });
  return { writable: root.writable, namespaces };
}

function credentialsView(value: unknown): Record<string, CredentialInfo> {
  const root = record(value);
  if (!root) throw new ControlPublicError("control/failed", "credentials/describe returned a malformed result.");
  return Object.fromEntries(Object.entries(root).map(([ref, candidate]) => {
    const row = record(candidate);
    if (!row || typeof row.configured !== "boolean" || typeof row.writable !== "boolean" ||
        (row.source !== undefined && typeof row.source !== "string")) {
      throw new ControlPublicError("control/failed", `credentials/describe returned malformed information for ${ref}.`);
    }
    return [ref, { configured: row.configured, writable: row.writable, ...(typeof row.source === "string" ? { source: row.source } : {}) }];
  }));
}

function namespaceOf(settings: SettingsView, ...candidates: string[]): NamespaceView {
  for (const candidate of candidates) {
    const found = settings.namespaces.find((row) => row.ns === candidate);
    if (found) return found;
  }
  throw new ControlPublicError(
    "control/unavailable",
    `The running space has no configurable model namespace ${candidates.join(" or ")}. No model settings were written.`,
  );
}

function matchesWrittenFields(actual: unknown, expected: unknown): boolean {
  const fields = record(expected);
  if (!fields) return isDeepStrictEqual(actual, expected);
  const received = record(actual);
  return Boolean(received) && Object.entries(fields).every(([key, value]) =>
    Object.hasOwn(received!, key) && matchesWrittenFields(received![key], value));
}

function removedSyncValueRemains(entry: ModelSyncProvenanceEntry | undefined, value: unknown): boolean {
  return !entry || modelSyncEntryMatches(entry, value);
}

function verifySettings(view: SettingsView, ns: string, snapshot: MainModelSnapshot, cleanup: ModelSyncCleanupSummary, previous: ModelSyncProvenance | undefined): void {
  const current = namespaceOf(view, ns);
  const value = record(current.value);
  if (ns === PI_AI_ROW) {
    const providers = record(value?.providers);
    for (const route of Object.keys(snapshot.providers)) {
      if (!providers || !Object.hasOwn(providers, route) || !matchesWrittenFields(providers[route], snapshot.providers[route])) {
        throw new ControlPublicError("control/failed", `The running space did not read back model route ${route}.`);
      }
    }
    for (const route of cleanup.removedRoutes) {
      if (providers && Object.hasOwn(providers, route) && removedSyncValueRemains(previous?.routes[route], providers[route])) {
        throw new ControlPublicError("control/failed", `The running space retained model route ${route} after its verified deletion.`);
      }
    }
    return;
  }
  if (ns === DEFAULT_MODEL_ROW) {
    const expected = snapshot.defaultModel;
    if (!expected) {
      if (value && Object.keys(value).length && removedSyncValueRemains(previous?.defaultModel, value)) {
        throw new ControlPublicError("control/failed", "The running space retained the default model after its verified deletion.");
      }
      return;
    }
    if (value?.provider !== expected.provider || value.model !== expected.model ||
        (expected.reasoningEffort !== undefined && value.reasoningEffort !== expected.reasoningEffort) ||
        (expected.reasoningEffort === undefined && value?.reasoningEffort !== undefined)) {
      throw new ControlPublicError("control/failed", "The running space did not read back the default model selection.");
    }
    return;
  }
  for (const key of Object.keys(snapshot.deepseekConfig ?? {})) {
    if (!matchesWrittenFields(value?.[key], snapshot.deepseekConfig?.[key])) {
      throw new ControlPublicError("control/failed", `The running space did not read back DeepSeek setting ${key}.`);
    }
  }
  for (const name of cleanup.removedDefaults.filter(row => row.startsWith(`${DEEPSEEK_ROW}.`))) {
    const key = name.slice(DEEPSEEK_ROW.length + 1);
    if (value && Object.hasOwn(value, key) && removedSyncValueRemains(previous?.deepseek[key], value[key])) {
      throw new ControlPublicError("control/failed", `The running space retained DeepSeek setting ${key} after its verified deletion.`);
    }
  }
}

/**
 * Shared read-only preview and execution preflight. Every namespace needed by
 * either copy or ledger-proven cleanup is checked before any write. Credential
 * values never cross back from Remote; old live refs therefore cannot be
 * proven unchanged and are retained explicitly rather than guessed deleted.
 */
export async function previewLiveModelSync(
  client: ChildRemoteClient,
  prepared: PreparedMainModelSync,
  spaceId: string,
  signal?: AbortSignal,
): Promise<LiveModelSyncPreview> {
  const { snapshot } = prepared;
  assertModelSyncLiveCapable(snapshot);
  const settings = settingsView(await client.call("settings/describe", {}, signal));
  if (!settings.writable) throw new ControlPublicError("control/unavailable", "The running space's model settings are read-only.");
  const cleanup = planModelSyncCleanup(snapshot, prepared.provenance, { settings }, true);
  const namespaces = new Map<string, NamespaceView>();
  if (Object.keys(snapshot.providers).length || cleanup.removedRoutes.length || cleanup.retainedRoutes.length) namespaces.set(PI_AI_ROW, namespaceOf(settings, PI_AI_ROW));
  if (snapshot.deepseekConfig || cleanup.removedDefaults.some(row => row.startsWith(`${DEEPSEEK_ROW}.`))) namespaces.set(DEEPSEEK_ROW, namespaceOf(settings, DEEPSEEK_ROW, "llm-deepseek-api-key"));
  if (snapshot.defaultModel || cleanup.removedDefaults.includes(DEFAULT_MODEL_ROW)) namespaces.set(DEFAULT_MODEL_ROW, namespaceOf(settings, DEFAULT_MODEL_ROW));
  const stepNames = modelSyncLiveStepNames(snapshot, cleanup);
  assertModelSyncLiveCapable(snapshot, cleanup);
  const refs = [...new Set([...Object.keys(snapshot.refs), ...cleanup.retainedCredentials.map(row => row.name).filter(name => !name.includes("/"))])].sort();
  const credentials = refs.length ? credentialsView(await client.call("credentials/describe", { refs }, signal)) : {};
  for (const ref of Object.keys(snapshot.refs)) {
    if (credentials[ref]?.writable !== true) {
      throw new ControlPublicError("control/unavailable", `The running space cannot write credential ${ref}. No model settings were written.`);
    }
  }
  const summary = withModelSyncCleanup(prepared.summary, cleanup);
  currentDiagnosticLogger()?.info("models.live-preflight", "The running-space model settings preflight completed.", {
    space: spaceId,
    namespaces: [...namespaces.keys()].join(","),
    writable: settings.writable,
    removedRoutes: cleanup.removedRoutes.length,
    removedCredentials: cleanup.removedCredentials.length,
    retained: cleanup.retainedRoutes.length + cleanup.retainedCredentials.length + cleanup.retainedDefaults.length,
    steps: stepNames.length,
  });
  return { summary, cleanup, settings, namespaces, credentials, stepNames };
}

export function assertLiveModelSyncPreview(actual: ModelSyncSummary, expected: ModelSyncSummary | undefined): void {
  if (!expected || !isDeepStrictEqual(actual, expected)) {
    throw new ControlPublicError("control/conflict", "The target model settings or sync provenance changed after this preview. Preview the sync again; no model settings were written.");
  }
}

function publicSteps(steps: Step[]): WorkbenchJobStep[] {
  return steps.map(({ name: _name, ...step }) => ({ ...step }));
}

/** Apply one approved snapshot through the running child's own controllers. */
export async function runLiveModelSync(
  client: ChildRemoteClient,
  prepared: PreparedMainModelSync,
  spaceId: string,
  ctx: WorkbenchJobContext,
  expected: ModelSyncSummary | undefined,
): Promise<WorkbenchJob["result"]> {
  const log = currentDiagnosticLogger();
  const { snapshot } = prepared;
  let preview: LiveModelSyncPreview | undefined;
  let steps: Step[] = [];
  const publish = () => ctx.result({ spaceId, ...(preview ? { modelsSync: preview.summary } : {}), steps: publicSteps(steps) });
  let current: Step | undefined;
  ctx.cancellable(false);
  ctx.phase("models-sync");
  try {
    preview = await previewLiveModelSync(client, prepared, spaceId, ctx.signal);
    assertLiveModelSyncPreview(preview.summary, expected);
    steps = preview.stepNames.map(name => ({ step: name, name, status: "not-run" as const }));
    const { cleanup, namespaces } = preview;
    for (const step of steps) {
      current = step;
      ctx.message(`Writing ${step.name} inside the running space.`);
      if (step.name.startsWith("credential:")) {
        const ref = step.name.slice("credential:".length);
        const value = snapshot.refs[ref];
        if (value === undefined) throw new ControlPublicError("control/failed", `Credential ${ref} is absent from the prepared snapshot.`);
        await client.call("credentials/set", { ref, value }, ctx.signal);
        const readback = credentialsView(await client.call("credentials/describe", { refs: [ref] }, ctx.signal));
        if (readback[ref]?.configured !== true) throw new ControlPublicError("control/failed", `Credential ${ref} was not read back as configured.`);
      } else if (step.name === `settings:${PI_AI_ROW}`) {
        const before = namespaces.get(PI_AI_ROW);
        if (!before) throw new ControlPublicError("control/failed", `The namespace ${PI_AI_ROW} was not prepared.`);
        // Replace each selected route in one atomic settings edit. A deep
        // merge would retain stale per-route headers or model mappings.
        const ops = [
          ...Object.entries(snapshot.providers).map(([route, value]) => ({ op: "set", path: ["providers", route], value })),
          ...cleanup.removedRoutes.map(route => ({ op: "unset", path: ["providers", route] })),
        ];
        await client.call("settings/mutate", { ns: PI_AI_ROW, ops, expectedRevision: before.revision }, ctx.signal);
        verifySettings(settingsView(await client.call("settings/describe", {}, ctx.signal)), PI_AI_ROW, snapshot, cleanup, prepared.provenance);
      } else if (step.name === `settings:${DEEPSEEK_ROW}`) {
        const before = namespaces.get(DEEPSEEK_ROW);
        if (!before) throw new ControlPublicError("control/failed", `The namespace ${DEEPSEEK_ROW} was not prepared.`);
        const actual = before.ns;
        const removals = cleanup.removedDefaults.filter(name => name.startsWith(`${DEEPSEEK_ROW}.`));
        if (Object.keys(snapshot.deepseekConfig ?? {}).length && removals.length) {
          await client.call("settings/mutate", {
            ns: actual,
            ops: [
              ...Object.entries(snapshot.deepseekConfig ?? {}).map(([key, value]) => ({ op: "set", path: [key], value })),
              ...removals.map(name => ({ op: "unset", path: [name.slice(DEEPSEEK_ROW.length + 1)] })),
            ],
            expectedRevision: before.revision,
          }, ctx.signal);
        } else if (snapshot.deepseekConfig && Object.keys(snapshot.deepseekConfig).length) {
          await client.call("settings/update", { ns: actual, patch: snapshot.deepseekConfig, expectedRevision: before.revision }, ctx.signal);
        } else if (removals.length) {
          await client.call("settings/mutate", {
            ns: actual,
            ops: removals.map(name => ({ op: "unset", path: [name.slice(DEEPSEEK_ROW.length + 1)] })),
            expectedRevision: before.revision,
          }, ctx.signal);
        }
        verifySettings(settingsView(await client.call("settings/describe", {}, ctx.signal)), actual, snapshot, cleanup, prepared.provenance);
      } else if (step.name === `settings:${DEFAULT_MODEL_ROW}` || step.name === `settings-unset:${DEFAULT_MODEL_ROW}`) {
        const before = namespaces.get(DEFAULT_MODEL_ROW);
        if (!before) throw new ControlPublicError("control/failed", `The namespace ${DEFAULT_MODEL_ROW} was not prepared.`);
        const selection = snapshot.defaultModel ?? {};
        await client.call("settings/replace", { ns: DEFAULT_MODEL_ROW, section: selection, expectedRevision: before.revision }, ctx.signal);
        verifySettings(settingsView(await client.call("settings/describe", {}, ctx.signal)), DEFAULT_MODEL_ROW, snapshot, cleanup, prepared.provenance);
      } else {
        throw new ControlPublicError("control/unsupported", `The running model sync cannot execute ${step.name}.`);
      }
      step.status = "done";
      publish();
      log?.info("models.live-step", "A running-space model sync step was written and verified.", { space: spaceId, step: step.name });
    }
    const next = mergeModelSyncProvenance(buildModelSyncProvenance(spaceId, preview.summary.mainProfile, snapshot), prepared.provenance, cleanup);
    prepared.writeProvenance(next);
    ctx.message(describeModelSync(preview.summary));
    return { spaceId, modelsSync: preview.summary, steps: publicSteps(steps) };
  } catch (error) {
    if (current) current.status = "failed";
    publish();
    const reason = safeReason(error, snapshot);
    const written = steps.filter((step) => step.status === "done").map((step) => step.name);
    const unwritten = steps.filter((step) => step.status !== "done").map((step) => step.name);
    const message = `Model sync failed at ${current?.name ?? "preflight"}; written: ${written.join(", ") || "none"}; not written: ${unwritten.join(", ") || "none"}; reason: ${reason}`;
    ctx.message(message);
    log?.error("models.live-failed", "Running-space model synchronization failed; no further writes are attempted.", new Error(reason), { space: spaceId, step: current?.name ?? "preflight", written: written.join(","), notWritten: unwritten.join(",") });
    const code = error instanceof ControlPublicError ? error.code
      : error instanceof WorkbenchPublicError && error.code === "workbench/unsupported" ? "control/unsupported"
      : error instanceof WorkbenchPublicError && error.code === "workbench/conflict" ? "control/conflict"
      : "control/failed";
    throw new ControlPublicError(code, message);
  }
}
