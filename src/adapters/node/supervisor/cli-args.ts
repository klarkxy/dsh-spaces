import { isAbsolute, resolve } from "node:path";
import { WorkbenchPublicError } from "./errors";
import type { ResumeSpacesMode } from "../../../shared/types";
import type { SupervisorCliOptions } from "./types";

export function parseSupervisorArgs(argv: string[]): SupervisorCliOptions {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--allow-real-home") { flags.allowRealHome = "1"; continue; }
    if (token === "--exit-with-host") { flags.exitWithHost = "1"; continue; }
    if (token === "--start-desktop-spaces") { flags.startDesktopSpaces = "1"; continue; }
    const mapped = flagName(token);
    if (!mapped) throw new WorkbenchPublicError("workbench/invalid-input", `Unknown flag: ${token}`);
    const value = argv[i + 1];
    if (!value || value.startsWith("-")) {
      throw new WorkbenchPublicError("workbench/invalid-input", `Missing value for ${token}`);
    }
    flags[mapped] = value;
    i += 1;
  }
  const home = requirePath(flags.home, "--home");
  const binFlag = flags.bin ? "--bin" : flags.cli ? "--cli" : "--bin";
  const bin = requirePath(flags.bin ?? flags.cli, binFlag);
  const options: SupervisorCliOptions = { home, bin };
  if (flags.allowRealHome === "1") options.allowRealHome = true;
  if (flags.exitWithHost === "1") options.exitWithHost = true;
  if (flags.startDesktopSpaces === "1") options.startDesktopSpaces = true;
  if (flags["resume-mode"]) {
    if (!["running-and-policy", "policy-only", "none"].includes(flags["resume-mode"])) {
      throw new WorkbenchPublicError("workbench/invalid-input", "Resume mode must be running-and-policy, policy-only, or none.");
    }
    options.resumeMode = flags["resume-mode"] as ResumeSpacesMode;
  }
  if (flags["main-profile"]) {
    if (!["web", "desktop"].includes(flags["main-profile"])) throw new WorkbenchPublicError("workbench/invalid-input", "Main profile must be web or desktop.");
    options.mainProfile = flags["main-profile"];
  }
  if (flags.node) options.nodeExe = requirePath(flags.node, "--node");
  if (flags.port) {
    const port = Number(flags.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new WorkbenchPublicError("workbench/invalid-input", "Port must be an integer 0-65535.");
    }
    options.port = port;
  }
  if (flags["control-tool-root"]) options.controlToolRoot = requirePath(flags["control-tool-root"], "--control-tool-root");
  if (flags["supervisor-asset-root"]) {
    options.supervisorAssetRoot = requirePath(flags["supervisor-asset-root"], "--supervisor-asset-root");
  }
  if (flags["view-bridge-artifact"]) {
    options.viewBridgeArtifact = requirePath(flags["view-bridge-artifact"], "--view-bridge-artifact");
  }
  if (flags["runtime-install-worker"]) options.runtimeInstallWorkerFile = requirePath(flags["runtime-install-worker"], "--runtime-install-worker");
  if (flags["component-payload"]) {
    options.componentPayloadRoot = requirePath(flags["component-payload"], "--component-payload");
  }
  if (flags["dev-checkout"]) options.devCheckoutRoot = requirePath(flags["dev-checkout"], "--dev-checkout");
  return options;
}

export function supervisorCliArgs(options: SupervisorCliOptions): string[] {
  const args = ["--home", options.home, "--bin", options.bin];
  if (options.allowRealHome) args.push("--allow-real-home");
  if (options.exitWithHost) args.push("--exit-with-host");
  if (options.startDesktopSpaces) args.push("--start-desktop-spaces");
  if (options.resumeMode) args.push("--resume-mode", options.resumeMode);
  if (options.mainProfile) args.push("--main-profile", options.mainProfile);
  if (options.nodeExe) args.push("--node", options.nodeExe);
  if (options.port !== undefined) args.push("--port", String(options.port));
  if (options.controlToolRoot) args.push("--control-tool-root", options.controlToolRoot);
  if (options.supervisorAssetRoot) args.push("--supervisor-asset-root", options.supervisorAssetRoot);
  if (options.viewBridgeArtifact) args.push("--view-bridge-artifact", options.viewBridgeArtifact);
  if (options.runtimeInstallWorkerFile) args.push("--runtime-install-worker", options.runtimeInstallWorkerFile);
  if (options.componentPayloadRoot) args.push("--component-payload", options.componentPayloadRoot);
  if (options.devCheckoutRoot) args.push("--dev-checkout", options.devCheckoutRoot);
  return args;
}

function flagName(token: string): string | undefined {
  const names: Record<string, string> = {
    "--home": "home",
    "--bin": "bin",
    "--cli": "cli",
    "--node": "node",
    "--port": "port",
    "--control-tool-root": "control-tool-root",
    "--supervisor-asset-root": "supervisor-asset-root",
    "--view-bridge-artifact": "view-bridge-artifact",
    "--runtime-install-worker": "runtime-install-worker",
    "--component-payload": "component-payload",
    "--dev-checkout": "dev-checkout",
    "--resume-mode": "resume-mode",
    "--main-profile": "main-profile",
  };
  return names[token];
}

function requirePath(value: string | undefined, flag: string): string {
  if (!value?.trim()) throw new WorkbenchPublicError("workbench/invalid-input", `${flag} is required.`);
  const resolved = resolve(value);
  if (!isAbsolute(resolved)) throw new WorkbenchPublicError("workbench/invalid-input", `${flag} must be a filesystem path.`);
  return resolved;
}
