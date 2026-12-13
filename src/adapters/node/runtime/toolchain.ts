import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { rm as rmAsync } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { type ChildProcess } from "node:child_process";
import { spawnObserved } from "./owned-process-record";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { extract as extractTarArchive } from "tar";
import { satisfies, validRange } from "semver";
import { t } from "../../../shared/i18n";
import type { PackageSource } from "../../../shared/types";
import { inferPackageSource } from "../../../shared/types";
import { isSupportedNodeVersion, SUPPORTED_NODE_RANGE } from "../../../shared/node-version";
import { realpathSync } from "../../../shared/node/filesystem";
import { atomicWrite, renameDirectoryAsync } from "../atomic";
import { ProcessTerminationError, terminateProcessTree } from "./terminate-process";
import {
  NODE_VERSION,
  nodeArchiveName,
  nodeDownloadUrl,
  npmRegistry,
  sourceEnv,
} from "../products/package-source";

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

export interface ToolchainConfig {
  packageSource: PackageSource;
  nodeVersion?: string;
  pnpmVersion?: string;
}

let rootOverride: string | undefined;
let sourceOverride: PackageSource | undefined;

export function setToolchainRoot(root: string): void {
  rootOverride = resolve(root);
}

// Windows worker threads copy process.env as a plain case-sensitive object,
// so a parent launched from Git Bash/MSYS can present SYSTEMROOT/Path casing
// that the main thread's case-insensitive lookup would still find. Read Windows
// environment names case-insensitively everywhere the install worker reaches.
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  if (process.platform !== "win32") return undefined;
  const lowered = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === lowered);
  return key === undefined ? undefined : env[key];
}

export function toolchainRoot(): string {
  if (process.env.DSH_SPACES_TOOLCHAIN) return resolve(process.env.DSH_SPACES_TOOLCHAIN);
  if (rootOverride) return rootOverride;
  const appData = envValue(process.env, "APPDATA");
  if (appData) return join(appData, "dsh-spaces", "toolchain");
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "dsh-spaces", "toolchain");
  }
  return join(homedir(), ".config", "dsh-spaces", "toolchain");
}

function configPath(): string {
  return join(toolchainRoot(), "config.json");
}

export function readToolchainConfig(): ToolchainConfig {
  const path = configPath();
  if (!existsSync(path)) {
    return { packageSource: sourceOverride ?? inferPackageSource() };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ToolchainConfig>;
    const packageSource: PackageSource =
      parsed.packageSource === "china" || parsed.packageSource === "official"
        ? parsed.packageSource
        : (sourceOverride ?? inferPackageSource());
    return {
      packageSource,
      nodeVersion: parsed.nodeVersion,
      pnpmVersion: parsed.pnpmVersion,
    };
  } catch {
    return { packageSource: sourceOverride ?? inferPackageSource() };
  }
}

export function writeToolchainConfig(patch: Partial<ToolchainConfig>): ToolchainConfig {
  const current = readToolchainConfig();
  const next: ToolchainConfig = {
    packageSource: patch.packageSource ?? current.packageSource,
    nodeVersion: patch.nodeVersion ?? current.nodeVersion,
    pnpmVersion: patch.pnpmVersion ?? current.pnpmVersion,
  };
  atomicWrite(configPath(), `${JSON.stringify(next, null, 2)}\n`);
  sourceOverride = next.packageSource;
  return next;
}

export function setPackageSource(source: PackageSource): void {
  sourceOverride = source;
  writeToolchainConfig({ packageSource: source });
  writeNpmrc(source);
}

export function currentPackageSource(): PackageSource {
  return sourceOverride ?? readToolchainConfig().packageSource;
}

function writeNpmrc(source: PackageSource): void {
  const root = toolchainRoot();
  mkdirSync(root, { recursive: true });
  atomicWrite(join(root, ".npmrc"), `registry=${npmRegistry(source)}\n`);
}

export function findNodeDir(root = toolchainRoot(), range = SUPPORTED_NODE_RANGE): string | undefined {
  const preferred = join(root, "node", nodeArchiveName().replace(/\.(zip|tar\.gz)$/, ""));
  if (satisfies(NODE_VERSION, range) && (existsSync(join(preferred, "node.exe")) || existsSync(join(preferred, "bin", "node")))) return preferred;
  const directWin = join(root, "node", "node.exe");
  const directUnix = join(root, "node", "bin", "node");
  // Legacy unversioned distributions are only candidates for the old host floor.
  if (range === SUPPORTED_NODE_RANGE && (existsSync(directWin) || existsSync(directUnix))) return join(root, "node");
  const nested = join(root, "node");
  if (!existsSync(nested)) return undefined;
  for (const name of readdirSync(nested)) {
    const version = /^node-v(\d+\.\d+\.\d+)-/.exec(name)?.[1];
    if (!version || !satisfies(version, range)) continue;
    const dir = join(nested, name);
    if (existsSync(join(dir, "node.exe")) || existsSync(join(dir, "bin", "node"))) return dir;
  }
  return undefined;
}

export function nodeExecutable(range = SUPPORTED_NODE_RANGE): string | undefined {
  const dir = findNodeDir(toolchainRoot(), range);
  if (!dir) return undefined;
  const win = join(dir, "node.exe");
  const unix = join(dir, "bin", "node");
  if (existsSync(win)) return win;
  if (existsSync(unix)) return unix;
  return undefined;
}

export function npmCliJs(range = SUPPORTED_NODE_RANGE): string | undefined {
  const dir = findNodeDir(toolchainRoot(), range);
  if (!dir) return undefined;
  const candidates = [
    join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(dir, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  return candidates.find((path) => existsSync(path));
}

export function pnpmCjs(): string | undefined {
  const path = join(toolchainRoot(), "pnpm", "node_modules", "pnpm", "bin", "pnpm.cjs");
  return existsSync(path) ? path : undefined;
}

export function shimDir(): string {
  return join(toolchainRoot(), "bin");
}

export function toolchainEnv(extra: Record<string, string | undefined> = {}, selectedNode?: string): NodeJS.ProcessEnv {
  const source = currentPackageSource();
  const nodeDir = findNodeDir();
  const pathParts = [selectedNode ? dirname(selectedNode) : undefined, shimDir(), nodeDir, nodeDir ? join(nodeDir, "bin") : undefined, extra.PATH ?? extra.Path ?? envValue(process.env, "PATH")]
    .filter((part): part is string => Boolean(part));
  const path = pathParts.join(process.platform === "win32" ? ";" : ":");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...sourceEnv(source),
    ...extra,
    PATH: path,
    npm_config_ignore_workspace_root_check: extra.npm_config_ignore_workspace_root_check ?? "true",
  };
  if (process.platform === "win32") env.Path = path;
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "npm_config_node_linker") delete env[key];
  }
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function lastUsefulLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? "";
}

export function runProcess(
  command: string,
  args: string[],
  options: {
    onLine?: (line: string) => void;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    shell?: boolean;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? INSTALL_TIMEOUT_MS;
  return new Promise((resolveRun, reject) => {
    const child: ChildProcess = spawnObserved(command, args, {
      windowsHide: true,
      shell: options.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: options.env ?? toolchainEnv(),
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcessTree(child).then(
        () => reject(new Error(`${command} timed out after ${timeoutMs}ms`)), reject,
      );
    }, timeoutMs);
    const take = (chunk: Buffer, which: "stdout" | "stderr") => {
      const text = chunk.toString("utf8");
      if (which === "stdout") stdout += text;
      else stderr += text;
      const line = lastUsefulLine(text.replace(/\r/g, "\n"));
      if (line) options.onLine?.(line);
    };
    child.stdout?.on("data", (chunk: Buffer) => take(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => take(chunk, "stderr"));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      resolveRun({ stdout, stderr, code: code ?? 1 });
    });
  });
}

async function downloadFile(url: string, dest: string, onLine?: (line: string) => void): Promise<void> {
  mkdirSync(dirname(dest), { recursive: true });
  const result = await runProcess(
    "curl",
    ["-L", "--fail", "-o", dest, url],
    { onLine, timeoutMs: DOWNLOAD_TIMEOUT_MS, env: process.env },
  );
  if (result.code !== 0) {
    throw new Error(
      t("errors.downloadFailed", {
        code: result.code,
        detail: (result.stderr || result.stdout).slice(0, 400),
        url,
      }),
    );
  }
  if (!existsSync(dest)) throw new Error(t("errors.downloadEmpty", { url }));
}

export async function extractArchiveAsync(archive: string, dest: string): Promise<void> {
  mkdirSync(dest, { recursive: true });
  // Windows node distributions are .zip; the npm tar package only reads tar archives.
  if (archive.toLowerCase().endsWith(".zip")) {
    const systemRoot = envValue(process.env, "SystemRoot");
    if (!systemRoot || !/^[a-z]:\\[^:]+$/i.test(systemRoot)) {
      throw new Error("Windows system directory is unavailable for ZIP extraction");
    }
    const quoted = (path: string) => `'${path.replaceAll("'", "''")}'`;
    // Load the Windows .NET Framework assembly directly: inherited PowerShell 7
    // module paths can make Windows PowerShell's Archive module unloadable.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "[void][System.Reflection.Assembly]::Load('System.IO.Compression.FileSystem, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089')",
      `[System.IO.Compression.ZipFile]::ExtractToDirectory(${quoted(resolve(archive))}, ${quoted(resolve(dest))})`,
    ].join("\n");
    const result = await runProcess(
      join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { timeoutMs: 120_000, env: process.env, shell: false },
    );
    if (result.code !== 0) {
      throw new Error(
        t("errors.extractFailed", {
          code: result.code,
          detail: (result.stderr || result.stdout).slice(0, 400),
        }),
      );
    }
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      extractTarArchive({ file: archive, cwd: dest }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("archive extraction timed out")), 120_000);
      }),
    ]);
  } catch (error) {
    throw new Error(
      t("errors.extractFailed", {
        code: 1,
        detail: (error instanceof Error ? error.message : String(error)).slice(0, 400),
      }),
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function ensureNode(onLine?: (line: string) => void, range = SUPPORTED_NODE_RANGE): Promise<string> {
  const existing = nodeExecutable(range);
  if (existing) {
    if (!await supportsCliEntry(existing, range)) throw new Error(`The managed runtime is unavailable or unsupported. This DSH CLI requires Node.js ${range}.`);
    return existing;
  }
  if (!satisfies(NODE_VERSION, range)) {
    throw new Error(`This DSH CLI requires Node.js ${range}; the Spaces-managed version is ${NODE_VERSION}.`);
  }
  const source = currentPackageSource();
  const root = toolchainRoot();
  const archive = nodeArchiveName();
  const url = nodeDownloadUrl(source);
  const zip = join(tmpdir(), archive);
  onLine?.(t("cli.downloadingNode", { version: NODE_VERSION }));
  if (!existsSync(zip)) {
    await downloadFile(url, zip, onLine);
  }
  const dest = join(root, "node");
  mkdirSync(dest, { recursive: true });
  const staging = join(dest, `.install-${randomUUID()}`);
  const distribution = archive.replace(/\.(zip|tar\.gz)$/, "");
  const published = join(dest, distribution);
  const previous = join(dest, `.previous-${randomUUID()}`);
  onLine?.(t("cli.extractingNode"));
  try {
    await extractArchiveAsync(zip, staging);
    const extracted = join(staging, distribution);
    const executable = process.platform === "win32" ? "node.exe" : join("bin", "node");
    if (!await supportsCliEntry(join(extracted, executable), range)) {
      throw new Error(t("errors.nodeExtractFailed", { dest: staging }));
    }
    // Retain older distributions: a running space may still own their executable.
    if (existsSync(published)) await renameDirectoryAsync(published, previous);
    try { await renameDirectoryAsync(extracted, published); }
    catch (error) {
      if (existsSync(previous)) await renameDirectoryAsync(previous, published);
      throw error;
    }
  } finally { await rmAsync(staging, { recursive: true, force: true }); }
  const node = nodeExecutable(range)!;
  writeToolchainConfig({ nodeVersion: NODE_VERSION, packageSource: source });
  writeNpmrc(source);
  return node;
}

/** Use the engine range declared by the actual CLI, not by the Spaces host.
 * Electron may run an old host while an ordinary space pins a newer CLI. */
export async function nodeForDshCli(bin: string, preferred = process.execPath): Promise<string> {
  const manifest = join(dirname(existsSync(bin) ? realpathSync(bin) : bin), "..", "package.json");
  if (!existsSync(manifest)) return preferred;
  const pkg: { name?: string; engines?: { node?: string } } = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.name !== "@deepseek-ai/dsh" || pkg.engines?.node === undefined) return preferred;
  const range = pkg.engines.node;
  if (typeof range !== "string" || !range.trim() || !validRange(range)) {
    throw new Error("The selected DSH CLI declares an invalid Node.js engine range.");
  }
  if (resolve(preferred) === resolve(process.execPath)
    ? satisfies(process.versions.node, range)
    : await supportsCliEntry(preferred, range)) return preferred;
  return ensureNode(undefined, range);
}

/** Validate the selected distribution; unsupported installations are not repaired. */
async function supportsCliEntry(node: string, range = SUPPORTED_NODE_RANGE): Promise<boolean> {
  if (!existsSync(node)) return false;
  try {
    const result = await runProcess(node, ["--version"], { timeoutMs: 10_000 });
    return result.code === 0 && isSupportedNodeVersion(result.stdout.trim()) && satisfies(result.stdout.trim(), range);
  } catch (error) {
    if (error instanceof ProcessTerminationError) throw error;
    return false;
  }
}


