import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { currentDiagnosticLogger } from "../diagnostics/operation-log";

export interface BoundProfileEntry {
  id?: unknown;
  name?: unknown;
  disabled?: unknown;
  group?: unknown;
  config?: unknown;
}

interface BundleDeclaration {
  platforms?: unknown;
}

interface ProfileManifest {
  dsh?: {
    profile?: { bundles?: string[] };
    bundle?: BundleDeclaration;
  };
}

type BoundCompatibilityIssue = { exempted: boolean } & (
  { requirements: Record<string, string> } | { peers: Record<string, string> }
);

/** The @deepseek-ai/dsh-app-boot surface consumers need, stable across the supported host runtimes. */
export interface BoundAppBoot {
  PROFILE_PATCH_FILENAME: string;
  resolveBundleDir: (binName: string, packageName: string, installAnchor: string, profileDir: string) => string;
  resolveProfileDir: (name: string, home?: string) => string;
  loadOverlayPatches: (binName: string, path: string) => unknown[];
  loadOptionalPatches: (binName: string, path: string) => unknown[] | undefined;
  readProfileManifest: (binName: string, dir: string) => ProfileManifest;
  readProfileVersionExemptions: (dir: string) => Record<string, string[]>;
  assertBundlePlatform?: (platforms: unknown, platform: string) => void;
  bundlePatchPaths: (packageDir: string, bundle: BundleDeclaration) => string[];
  pluginCompatibilityWarning: (issue: BoundCompatibilityIssue) => string;
  composeEntries: (layers: unknown[][], warn?: (line: string) => void) => BoundProfileEntry[];
  renderConfigDump: (
    binName: string,
    absoluteConfigPath: string,
    layers: Array<{ label: string; patches: unknown[] }>,
    warn?: (line: string) => void,
  ) => string;
  getDshRuntimeVersion: () => string;
  evaluatePluginCompatibility: (
    manifest: unknown,
    exemptions: Record<string, string[]>,
    runtimeVersion: string,
  ) => BoundCompatibilityIssue | undefined;
}

/**
 * Resolve the bound Host's @deepseek-ai/dsh-app-boot module and the owning
 * @deepseek-ai/dsh install anchor (its package.json) from the bound CLI bin.
 */
export async function loadBoundAppBoot(bin: string): Promise<{ appBoot: BoundAppBoot; appBootPath: string; installAnchor: string }> {
  const appBootPath = createRequire(bin).resolve("@deepseek-ai/dsh-app-boot");
  const appBoot = (await import(pathToFileURL(appBootPath).href)) as BoundAppBoot;
  let dir = dirname(bin);
  for (;;) {
    const path = join(dir, "package.json");
    if (existsSync(path) && JSON.parse(readFileSync(path, "utf8")).name === "@deepseek-ai/dsh") {
      return { appBoot, appBootPath, installAnchor: path };
    }
    if (dirname(dir) === dir) throw new Error("The bound CLI installation manifest is missing.");
    dir = dirname(dir);
  }
}

const PROFILE_ROOT_FILENAME = "cordis.yml";
const HOME_PATCH_FILENAME = "cordis.patch.yml";
const DUMP_BIN_NAME = "dsh";

export async function hasBoundDotenvCredential(home: string, bin: string, ref: string): Promise<boolean> {
  if (!existsSync(join(process.cwd(), ".env")) && !existsSync(join(home, ".env"))) return false;
  const appBoot = pathToFileURL(createRequire(bin).resolve("@deepseek-ai/dsh-app-boot")).href;
  return new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.appBoot).then(({ loadLayeredEnv }) => {
        const env = loadLayeredEnv("dsh", process.cwd(), () => {});
        const value = env.getFrom(workerData.ref, ["project-env", "user-env"])?.value;
        parentPort.postMessage(Boolean(value?.trim()));
      });
    `, {
      eval: true, execArgv: [], workerData: { appBoot, ref },
      env: { ...process.env, DSH_HOME: home }, stdout: true, stderr: true,
    });
    const fail = () => reject(new Error("The target space launch environment could not be read."));
    worker.once("message", (present: boolean) => resolve(present));
    worker.once("error", fail);
    worker.once("exit", fail);
  });
}

async function readRetiredBundles(appBootPath: string, runtimeVersion: string): Promise<ReadonlySet<string>> {
  const [release] = runtimeVersion.split("-", 1);
  if (release === "0.2.0") return new Set();
  if (release === "0.2.1") return new Set(["@deepseek-ai/dsh-experimental-schedule-bundle"]);
  const path = createRequire(appBootPath).resolve("@deepseek-ai/dsh-official-bundles");
  const { RETIRED_BUNDLES } = (await import(pathToFileURL(path).href)) as { RETIRED_BUNDLES: ReadonlySet<string> };
  return RETIRED_BUNDLES;
}

function readBundleLayers(
  appBoot: BoundAppBoot,
  dir: string,
  installAnchor: string,
  runtimeVersion: string,
  retiredBundles: ReadonlySet<string>,
  warnings: string[],
): Array<{ label: string; patches: unknown[] }> {
  const manifest = appBoot.readProfileManifest(DUMP_BIN_NAME, dir);
  const bundles = (manifest.dsh?.profile?.bundles ?? []).filter((name) => !retiredBundles.has(name));
  const exemptions = bundles.length ? appBoot.readProfileVersionExemptions(dir) : {};
  const layers: Array<{ label: string; patches: unknown[] }> = [];
  for (const name of bundles) {
    try {
      const packageDir = appBoot.resolveBundleDir(DUMP_BIN_NAME, name, installAnchor, dir);
      const pkg = appBoot.readProfileManifest(DUMP_BIN_NAME, packageDir);
      const bundle = pkg.dsh?.bundle;
      if (bundle === undefined) throw new Error(`dsh: profile bundle ${JSON.stringify(name)} declares no dsh.bundle in its package.json`);
      appBoot.assertBundlePlatform?.(bundle.platforms, process.platform);
      const issue = appBoot.evaluatePluginCompatibility(pkg, exemptions, runtimeVersion);
      if (issue !== undefined && !issue.exempted) throw new Error(appBoot.pluginCompatibilityWarning(issue));
      const patches = appBoot.bundlePatchPaths(packageDir, bundle)
        .flatMap((path) => appBoot.loadOverlayPatches(DUMP_BIN_NAME, path));
      layers.push({ label: name, patches });
    } catch (error) {
      warnings.push(`skipping profile bundle ${JSON.stringify(name)}: ${String(error)}`);
    }
  }
  return layers;
}

/**
 * Compose a main profile's configuration dump in process. This mirrors the
 * official `dsh --profile <name> --dump-config` layer order — bundle layers,
 * the profile patch layer, then the Home patch layer — minus everything the
 * CLI does besides reading: no profile initialization, no cordis.yml root
 * rewrite, no manifest rewrite for retired bundles, no stderr output. The CLI arg
 * parser also refuses the Electron-owned "desktop" profile outright, which is
 * why the bound app-boot composes the dump here instead.
 */
export async function composeMainProfileDump(input: { home: string; profile: string; bin: string }): Promise<string> {
  const { appBoot, appBootPath, installAnchor } = await loadBoundAppBoot(input.bin);
  const dir = appBoot.resolveProfileDir(input.profile, input.home);
  if (!existsSync(join(dir, "package.json"))) {
    throw new Error(`The main space profile ${JSON.stringify(input.profile)} is not installed.`);
  }
  const runtimeVersion = appBoot.getDshRuntimeVersion();
  const retiredBundles = await readRetiredBundles(appBootPath, runtimeVersion);
  const warnings: string[] = [];
  const layers = readBundleLayers(appBoot, dir, installAnchor, runtimeVersion, retiredBundles, warnings);
  const profilePatchFile = join(dir, appBoot.PROFILE_PATCH_FILENAME);
  if (existsSync(profilePatchFile)) {
    layers.push({ label: profilePatchFile, patches: appBoot.loadOverlayPatches(DUMP_BIN_NAME, profilePatchFile) });
  }
  const homePatchFile = join(input.home, HOME_PATCH_FILENAME);
  const homePatches = appBoot.loadOptionalPatches(DUMP_BIN_NAME, homePatchFile);
  if (homePatches !== undefined) layers.push({ label: homePatchFile, patches: homePatches });
  const root = join(dir, PROFILE_ROOT_FILENAME);
  if (!existsSync(root)) {
    throw new Error(`The main space profile ${JSON.stringify(input.profile)} has no ${PROFILE_ROOT_FILENAME}.`);
  }
  const dump = appBoot.renderConfigDump(DUMP_BIN_NAME, root, layers, (line) => warnings.push(line));
  if (warnings.length) {
    currentDiagnosticLogger()?.debug("models.main-dump-warnings", "The main space profile dump reported skipped input.", {
      profile: input.profile,
      warnings: warnings.join("; "),
    });
  }
  return dump;
}
