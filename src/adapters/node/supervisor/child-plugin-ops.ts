/**
 * Shared low-level operations for a running child's official pluginManager
 * Remote surface. These primitives perform one requested mutation and its
 * read-back verification only; authentication, plan authorization, job
 * ownership and entry-specific error classes stay at the caller boundary.
 */
import { randomUUID } from "node:crypto";
import { publicPendingBuildKeys, type ExactPluginSource } from "../../../shared/plugin-source";
import { parseGitDependencySource } from "../products/plugin-exact-source";

export type ChildPluginRemoteMethod =
  | "pluginManager/listBundles"
  | "pluginManager/installBundle"
  | "pluginManager/waitForInstall"
  | "pluginManager/updateBundle"
  | "pluginManager/removeBundle";

export interface ChildPluginRemoteCaller {
  call(method: ChildPluginRemoteMethod, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export interface ChildPluginStep {
  step: string;
  status: "done" | "failed" | "not-run";
  packageName?: string;
  detail?: string;
}

export interface ChildPluginChangeResult {
  changed?: boolean;
  application?: string;
  restartReason?: string;
  stage?: string;
  target?: string;
  enabled?: boolean;
  error?: { code?: string; diagnostic?: string };
  warnings?: string[];
  pendingBuilds?: string[];
  approvedBuilds?: string[];
  bundle?: string;
  version?: string;
  failedAt?: string;
  [key: string]: unknown;
}

export interface ChildPluginUpdateResult {
  from?: string;
  to?: string;
  step?: string;
  result?: ChildPluginChangeResult;
  restore?: ChildPluginChangeResult;
}

export interface ChildPluginBundleRow {
  name: string;
  enabled: boolean;
  installed: boolean;
  version?: string;
  official?: boolean;
  updatable?: boolean;
  removable?: boolean;
  source?: string;
  error?: { code?: string; diagnostic?: string };
  [key: string]: unknown;
}

export type ChildPluginErrorFactory = (message: string) => Error;

function trimText(value: unknown, max = 512): string | undefined {
  return typeof value === "string" && value ? value.slice(0, max) : undefined;
}

export function childPluginManagementReason(change: ChildPluginChangeResult): string {
  const code = change.error?.code ? ` (${change.error.code})` : "";
  const diagnostic = change.error?.diagnostic ? `: ${trimText(change.error.diagnostic)}` : "";
  return `The child plugin manager reported application=${change.application ?? "?"}${code}${diagnostic}`;
}

function readChangeResult(
  value: unknown,
  what: string,
  fail: ChildPluginErrorFactory,
): ChildPluginChangeResult {
  const row = value as ChildPluginChangeResult;
  if (!row || typeof row !== "object" || typeof row.changed !== "boolean" || typeof row.application !== "string") {
    throw fail(`${what} returned a malformed result.`);
  }
  return row;
}

function isBundleRow(row: unknown): row is ChildPluginBundleRow {
  const value = row as ChildPluginBundleRow;
  return Boolean(value && typeof value === "object" && typeof value.name === "string");
}

export async function listInstalledChildBundles(
  remote: ChildPluginRemoteCaller,
  fail: ChildPluginErrorFactory,
): Promise<ChildPluginBundleRow[]> {
  const rows = await remote.call("pluginManager/listBundles", {});
  if (!Array.isArray(rows)) throw fail("pluginManager/listBundles returned a malformed result.");
  return rows.filter(isBundleRow).filter((row) => row.installed === true || row.enabled === true || row.source !== undefined);
}

export interface SettleChildPluginInstallOptions {
  remote: ChildPluginRemoteCaller;
  spec: string;
  packageName: string;
  approvedBuilds: readonly string[];
  signal: AbortSignal;
  steps: ChildPluginStep[];
  requestIdPrefix: string;
  fail: ChildPluginErrorFactory;
  pendingBuildsError?: (pending: readonly string[]) => Error;
  onWriteDispatched?: () => void;
}

/**
 * One exact-source install through the child, settled through the official
 * waitForInstall request. Null wait results carry no verdict and do not
 * replace the install answer; non-null results do.
 */
export async function installChildPluginBundle(options: SettleChildPluginInstallOptions): Promise<ChildPluginChangeResult> {
  const requestId = `${options.requestIdPrefix}-${randomUUID()}`;
  const wireOptions: Record<string, unknown> = {
    saveExact: true,
    requestId,
    ...(options.approvedBuilds.length ? { approvedBuilds: [...options.approvedBuilds] } : {}),
  };
  const installRaw = await options.remote.call("pluginManager/installBundle", { spec: options.spec, options: wireOptions }, options.signal);
  options.onWriteDispatched?.();
  let change = readChangeResult(installRaw, "installBundle", options.fail);
  const settled = await options.remote.call("pluginManager/waitForInstall", { requestId }, options.signal);
  if (settled !== null && settled !== undefined) {
    change = readChangeResult(settled, "waitForInstall", options.fail);
  }
  options.steps.push({
    step: "install",
    status: change.error || change.application === "failed" || change.application === "cancelled" ? "failed" : "done",
    packageName: options.packageName,
    detail: `application=${change.application ?? "?"}`,
  });
  if (Array.isArray(change.pendingBuilds) && change.pendingBuilds.length) {
    const pending = publicPendingBuildKeys(change.pendingBuilds);
    throw options.pendingBuildsError?.(pending) ?? options.fail(pending.length
      ? `Pending builds awaiting approval: ${pending.join(", ")}`
      : "The install failed because build scripts were blocked. No approvable keys were reported.");
  }
  if (change.error || change.application === "failed" || change.application === "cancelled" || change.changed !== true) {
    throw options.fail(`The install did not apply: ${childPluginManagementReason(change)}`);
  }
  return change;
}

async function readInstalledBundle(
  remote: ChildPluginRemoteCaller,
  packageName: string,
  fail: ChildPluginErrorFactory,
): Promise<ChildPluginBundleRow | undefined> {
  const bundles = await listInstalledChildBundles(remote, fail);
  return bundles.find((item) => item.name.toLowerCase() === packageName.toLowerCase());
}

export interface VerifyChildPluginVersionOptions {
  remote: ChildPluginRemoteCaller;
  packageName: string;
  version: string;
  fail: ChildPluginErrorFactory;
}

export async function verifyChildPluginVersion(options: VerifyChildPluginVersionOptions): Promise<ChildPluginBundleRow> {
  const row = await readInstalledBundle(options.remote, options.packageName, options.fail);
  if (!row || row.installed !== true || row.version !== options.version) {
    throw options.fail(`Plugin ${options.packageName} read back version ${row?.version ?? "?"} instead of ${options.version}.`);
  }
  return row;
}

export interface VerifyExactChildPluginInstallOptions {
  remote: ChildPluginRemoteCaller;
  plugin: ExactPluginSource;
  fail: ChildPluginErrorFactory;
}

/** Read back an exact npm or GitHub source without weakening commit/path pins. */
export async function verifyExactChildPluginInstall(options: VerifyExactChildPluginInstallOptions): Promise<ChildPluginBundleRow> {
  const plugin = options.plugin;
  const row = await readInstalledBundle(options.remote, plugin.packageName, options.fail);
  if (!row || row.installed !== true) {
    throw options.fail(`Plugin ${plugin.packageName} was not read back as installed after the live install.`);
  }
  if (plugin.kind === "npm" && row.version !== plugin.version) {
    throw options.fail(`Plugin ${plugin.packageName} read back version ${row.version ?? "?"} instead of ${plugin.version}.`);
  }
  if (plugin.kind === "github") {
    const declared = parseGitDependencySource(row.source ?? "");
    const expectedRepo = `${plugin.owner}/${plugin.repo}`;
    const expectedPath = plugin.path ? `/${plugin.path}` : undefined;
    if (!declared || declared.repo !== expectedRepo || declared.commit !== plugin.commit || declared.path !== expectedPath) {
      throw options.fail(
        `Plugin ${plugin.packageName} was not read back from the pinned source ${expectedRepo}${expectedPath ?? ""}#${plugin.commit}.`,
      );
    }
  }
  return row;
}

export interface UpdateChildPluginBundleOptions {
  remote: ChildPluginRemoteCaller;
  packageName: string;
  version: string;
  signal: AbortSignal;
  steps: ChildPluginStep[];
  requestIdPrefix: string;
  fail: ChildPluginErrorFactory;
  onWriteDispatched?: () => void;
}

/** One updateBundle mutation. A child restore or non-install step is failure evidence, never success. */
export async function updateChildPluginBundle(options: UpdateChildPluginBundleOptions): Promise<ChildPluginChangeResult> {
  const requestId = `${options.requestIdPrefix}-${randomUUID()}`;
  const updated = await options.remote.call(
    "pluginManager/updateBundle",
    { name: options.packageName, version: options.version, options: { requestId } },
    options.signal,
  );
  options.onWriteDispatched?.();
  const outcome = updated as ChildPluginUpdateResult;
  const change = outcome?.result;
  if (
    !outcome ||
    typeof outcome !== "object" ||
    !change ||
    typeof change !== "object" ||
    typeof change.changed !== "boolean" ||
    typeof change.application !== "string"
  ) {
    throw options.fail("updateBundle returned a malformed result.");
  }
  const failed =
    change.error ||
    outcome.restore !== undefined ||
    change.application === "failed" ||
    change.application === "cancelled" ||
    outcome.step !== "install" ||
    change.changed !== true;
  options.steps.push({
    step: outcome.step === "check" ? "update-check" : "update",
    status: failed ? "failed" : "done",
    packageName: options.packageName,
    detail: outcome.restore
      ? `restored: ${childPluginManagementReason(outcome.restore as ChildPluginChangeResult)}`
      : `application=${change.application ?? "?"}`,
  });
  if (failed) {
    throw options.fail(
      `The update did not apply (step=${outcome.step ?? "?"}): ${childPluginManagementReason(change)}${outcome.restore ? "; the child reinstalled the previous version." : ""}`,
    );
  }
  return change;
}

export interface RemoveChildPluginBundleOptions {
  remote: ChildPluginRemoteCaller;
  packageName: string;
  signal: AbortSignal;
  steps: ChildPluginStep[];
  fail: ChildPluginErrorFactory;
  onWriteDispatched?: () => void;
}

/** One removeBundle mutation, with cancelled/failed/unchanged all treated as failure evidence. */
export async function removeChildPluginBundle(options: RemoveChildPluginBundleOptions): Promise<ChildPluginChangeResult> {
  const removeRaw = await options.remote.call("pluginManager/removeBundle", { name: options.packageName }, options.signal);
  options.onWriteDispatched?.();
  const change = readChangeResult(removeRaw, "removeBundle", options.fail);
  options.steps.push({
    step: "remove",
    status: change.error || change.application === "failed" || change.application === "cancelled" ? "failed" : "done",
    packageName: options.packageName,
    detail: `application=${change.application ?? "?"}`,
  });
  if (change.error || change.application === "failed" || change.application === "cancelled" || change.changed !== true) {
    throw options.fail(`The removal did not apply: ${childPluginManagementReason(change)}`);
  }
  return change;
}

export interface VerifyChildPluginRemovedOptions {
  remote: ChildPluginRemoteCaller;
  packageName: string;
  fail: ChildPluginErrorFactory;
}

export async function verifyChildPluginRemoved(options: VerifyChildPluginRemovedOptions): Promise<void> {
  const still = await readInstalledBundle(options.remote, options.packageName, options.fail);
  if (still && still.installed === true) {
    throw options.fail(`Plugin ${options.packageName} is still installed after the live removal.`);
  }
}
