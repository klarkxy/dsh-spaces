import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { lt as semverLt, valid as semverValid } from "semver";
import { t } from "../../../shared/i18n";
import { formatWorkbenchFailure } from "../../../shared/workbench";
import { DSH_RUNTIME_PACKAGE, isExactRuntimeVersion } from "../../../shared/runtime";
import {
  PROTECTED_PLUGIN_PACKAGES,
  type InstalledPlugin,
  type PluginInstallResult,
} from "../../../shared/types";
import { enqueuePlugin, findDshBin, runDsh } from "../runtime/dsh-cli";
import { sanitizeLogText } from "../diagnostics/diagnostics";
import { currentDiagnosticLogger } from "../diagnostics/operation-log";
import { assertNotRealHome } from "../home/home-guard";
import { isBareNpmPackageName, isGitSpec, isSafeSpec } from "../../../shared/plugin";
import { isExactGithubInstallSpec } from "../../../shared/plugin-source";
import { isHubPluginArchive } from "./plugin-library";

const PROTECTED = new Set<string>(PROTECTED_PLUGIN_PACKAGES);
const PLUGIN_TIMEOUT_MS = 180_000;
/** Headers plus body. Git pack reuses this bound; HTTP tests may inject a shorter value. */
export const DOWNLOAD_TIMEOUT_MS = 180_000;
/** npm packuments stay small; 32 MiB stops a never-ending JSON stream without blocking a real registry document. */
export const DOWNLOAD_METADATA_MAX_BYTES = 32 * 1024 * 1024;
/** Workbench plugin tarballs are tens of MiB; 256 MiB is a hard RAM cap, not an expected size. */
export const DOWNLOAD_ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;
/** How many exact versions one catalog entry reports. */
export const DEFAULT_PLUGIN_VERSION_LIMIT = 50;

export type PluginFetcher = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  json(): Promise<unknown>;
}>;

export type GitPacker = (spec: string, destFile: string) => Promise<void>;

export type PluginDownloadOptions = {
  fetchImpl?: PluginFetcher;
  packGit?: GitPacker;
  signal?: AbortSignal;
  timeoutMs?: number;
  metadataMaxBytes?: number;
  archiveMaxBytes?: number;
};

function profileDir(dshHome: string, name: string): string {
  return join(dshHome, "profiles", name);
}

function readManifest(dshHome: string, name: string): {
  dependencies?: Record<string, string>;
  dsh?: { profile?: { bundles?: string[] } };
} {
  const pkgPath = join(profileDir(dshHome, name), "package.json");
  if (!existsSync(pkgPath)) {
    throw new Error(t("errors.unknownProfile", { name }));
  }
  try {
    return JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      dsh?: { profile?: { bundles?: string[] } };
    };
  } catch {
    throw new Error(t("errors.unknownProfile", { name }));
  }
}

function assertProfile(dshHome: string, name: string): void {
  assertNotRealHome(dshHome);
  if (!existsSync(profileDir(dshHome, name))) {
    throw new Error(t("errors.unknownProfile", { name }));
  }
}

export function isProtectedPlugin(packageName: string): boolean {
  return PROTECTED.has(packageName);
}

export function listAllProfilePlugins(
  dshHome: string,
  names: string[],
): Record<string, InstalledPlugin[]> {
  const result: Record<string, InstalledPlugin[]> = {};
  for (const name of names) {
    try {
      result[name] = listProfilePlugins(dshHome, name);
    } catch {
      result[name] = [];
    }
  }
  return result;
}

function readResolvedVersion(dshHome: string, space: string, packageName: string): string | null {
  const pkg = join(profileDir(dshHome, space), "node_modules", ...packageName.split("/"), "package.json");
  try {
    const parsed = JSON.parse(readFileSync(pkg, "utf8")) as { version?: unknown };
    const version = typeof parsed.version === "string" ? parsed.version : "";
    return isExactRuntimeVersion(version) ? version : null;
  } catch {
    return null;
  }
}

export function listProfilePlugins(dshHome: string, name: string): InstalledPlugin[] {
  assertProfile(dshHome, name);
  const manifest = readManifest(dshHome, name);
  const deps = manifest.dependencies ?? {};
  const bundles = manifest.dsh?.profile?.bundles ?? [];
  const seen = new Set<string>();
  const list: InstalledPlugin[] = [];
  for (const bundle of bundles) {
    if (seen.has(bundle)) continue;
    seen.add(bundle);
    const requestedSpec = deps[bundle];
    const resolvedVersion = readResolvedVersion(dshHome, name, bundle);
    list.push({
      name: bundle,
      requestedSpec,
      resolvedVersion,
      version: resolvedVersion,
      protected: isProtectedPlugin(bundle),
    });
  }
  return list;
}

function pluginError(spaceId: string, spec: string, code: number, stdout: string, stderr: string): Error {
  const detail = boundedProcessDetail(stdout, stderr);
  return new Error(
    formatWorkbenchFailure({
      spaceId,
      stage: "install",
      packageName: spec,
      pluginAttribution: "known",
      reason: t("errors.pluginAddFailed", { spec, code, detail }),
      exitCode: code,
      verb: "插件操作失败",
    }),
  );
}

/** Official `dsh` stderr is often only "pnpm failed"; the useful pnpm text is on stdout. */
function boundedProcessDetail(stdout: string, stderr: string): string {
  const err = String(stderr ?? "");
  const errPart = err.length <= 800 ? err : `${err.slice(0, 300)}\n…\n${err.slice(-500)}`;
  const outTail = String(stdout ?? "").slice(-1600);
  const parts = [errPart, outTail].filter((part) => part.trim());
  let detail = parts.join("\n");
  if (parts.length === 2 && errPart.includes(outTail)) detail = errPart;
  if (detail.length > 2400) detail = `${detail.slice(0, 400)}\n…\n${detail.slice(-1800)}`;
  return sanitizeLogText(detail);
}

function addableSpec(dshHome: string, spec: string): string {
  if (isHubPluginArchive(dshHome, spec)) return spec;
  if (isSafeSpec(spec) || isExactGithubInstallSpec(spec)) return spec;
  throw new Error(t("errors.pluginSpecInvalid", { spec }));
}

/**
 * 0.1.7-alpha.1 forwards pnpm with execa and keeps each argument intact.
 * Older Windows builds use `shell: true`, which concatenates argv for cmd.exe
 * and splits a Home path at the first space.
 */
const ARGV_PRESERVING_CLI = "0.1.7-alpha.1";

function selectedCliVersion(profile?: string): string | undefined {
  const bin = findDshBin(profile);
  if (!bin) return undefined;
  for (const path of [join(dirname(bin), "package.json"), join(dirname(bin), "..", "package.json")]) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { name?: unknown; version?: unknown };
      if (parsed.name === DSH_RUNTIME_PACKAGE && typeof parsed.version === "string") return parsed.version;
    } catch {
      // The binary layout varies; the other candidate is the package root.
    }
  }
  return undefined;
}

function archiveAddArgument(dshHome: string, profile: string, target: string): string {
  if (process.platform !== "win32" || !isHubPluginArchive(dshHome, target)) return target;
  const version = selectedCliVersion(profile);
  if (!version || !semverValid(version) || !semverLt(version, ARGV_PRESERVING_CLI)) return target;
  const spec = relative(profileDir(dshHome, profile), target).replaceAll("\\", "/");
  return `"file:${spec}"`;
}

/**
 * On Windows, a `github:…&path:/…` spec only reaches `plugin add` intact when
 * the selected CLI preserves argv; older builds join arguments through
 * cmd.exe, where "&" splits the command. The selected version is the only
 * evidence — unknown means the bound runtime is current enough to check.
 */
function assertArgvSafeSpec(profile: string, target: string): void {
  if (process.platform !== "win32" || !isExactGithubInstallSpec(target)) return;
  const version = selectedCliVersion(profile);
  if (version && semverValid(version) && semverLt(version, ARGV_PRESERVING_CLI)) {
    throw new Error(t("errors.pluginSpecInvalid", { spec: target }));
  }
}

export async function pluginAdd(dshHome: string, name: string, spec: string, options: { force?: boolean } = {}): Promise<void> {
  assertProfile(dshHome, name);
  const target = addableSpec(dshHome, spec);
  assertArgvSafeSpec(name, target);
  const cliTarget = archiveAddArgument(dshHome, name, target);
  await enqueuePlugin(async () => {
    const log = currentDiagnosticLogger();
    const started = Date.now();
    log?.info("plugin.install.started", "Plugin installation started.", { space: name, package: publicPluginSpec(spec), force: options.force === true });
    const { stdout, stderr, code } = await runDsh(
      dshHome,
      ["plugin", "--profile", name, "add", cliTarget, ...(options.force ? ["--force"] : [])],
      { timeoutMs: PLUGIN_TIMEOUT_MS, profile: name },
    );
    log?.write({ level: code === 0 ? "info" : "error", event: "plugin.install.finished", message: "Plugin installer exited.", context: { space: name, package: publicPluginSpec(spec), exitCode: code, durationMs: Date.now() - started, stdout, stderr } });
    if (code !== 0) throw pluginError(name, target, code, stdout, stderr);
  });
}

/**
 * Dev-checkout install: `dsh plugin add` of a verified package directory so
 * the profile records a `link:` spec. Unlike pluginAdd this accepts a bare
 * directory, but only an absolute readable package outside Home whose
 * package.json name matches the expected component.
 */
export async function pluginLinkDirectory(
  dshHome: string,
  name: string,
  dir: string,
  expectedName: string,
): Promise<void> {
  assertProfile(dshHome, name);
  const invalid = (): Error => new Error(t("errors.pluginSpecInvalid", { spec: dir }));
  const inside = relative(resolve(dshHome), dir);
  const insideHome = inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
  let valid = isAbsolute(dir) && !insideHome;
  if (valid) {
    try {
      valid = statSync(dir).isDirectory()
        && (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown }).name === expectedName;
    } catch {
      valid = false;
    }
  }
  if (!valid) throw invalid();
  await enqueuePlugin(async () => {
    const log = currentDiagnosticLogger();
    const started = Date.now();
    log?.info("plugin.link.started", "Linked plugin installation started.", { space: name, package: expectedName });
    const { stdout, stderr, code } = await runDsh(
      dshHome,
      ["plugin", "--profile", name, "add", dir],
      { timeoutMs: PLUGIN_TIMEOUT_MS, profile: name },
    );
    log?.write({ level: code === 0 ? "info" : "error", event: "plugin.link.finished", message: "Linked plugin installer exited.", context: { space: name, package: expectedName, exitCode: code, durationMs: Date.now() - started, stdout, stderr } });
    if (code !== 0) throw pluginError(name, dir, code, stdout, stderr);
  });
}

export async function pluginRemove(dshHome: string, name: string, packageName: string): Promise<void> {
  assertProfile(dshHome, name);
  if (!isSafeSpec(packageName)) {
    throw new Error(t("errors.pluginSpecInvalid", { spec: packageName }));
  }
  if (isProtectedPlugin(packageName)) {
    throw new Error(t("errors.pluginProtected", { name: packageName }));
  }
  await enqueuePlugin(async () => {
    const log = currentDiagnosticLogger();
    const started = Date.now();
    log?.info("plugin.remove.started", "Plugin removal started.", { space: name, package: packageName });
    const { stdout, stderr, code } = await runDsh(
      dshHome,
      ["plugin", "--profile", name, "remove", packageName],
      { timeoutMs: PLUGIN_TIMEOUT_MS, profile: name },
    );
    log?.write({ level: code === 0 ? "info" : "error", event: "plugin.remove.finished", message: "Plugin remover exited.", context: { space: name, package: packageName, exitCode: code, durationMs: Date.now() - started, stdout, stderr } });
    if (code !== 0) {
      throw new Error(
        formatWorkbenchFailure({
          spaceId: name,
          stage: "remove",
          packageName,
          pluginAttribution: "known",
          reason: t("errors.pluginRemoveFailed", {
            spec: packageName,
            code,
            detail: (stderr || stdout).slice(0, 800),
          }),
          exitCode: code,
          verb: "插件操作失败",
        }),
      );
    }
  });
}

export async function setSpacePlugin(
  _dshHome: string,
  _profile: string,
  _id: string,
  _enabled: boolean,
  _runningOf: (name: string) => boolean,
): Promise<PluginInstallResult> {
  throw new Error("Plugin toggle via hub library is retired.");
}

function publicPluginSpec(spec: string): string {
  if (isGitSpec(spec)) return spec.replace(/#.*$/, "#[pinned]");
  if (isBareNpmPackageName(spec) || isSafeSpec(spec)) return spec;
  return "[local archive]";
}
