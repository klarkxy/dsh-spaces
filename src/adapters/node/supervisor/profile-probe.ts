import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isExactRuntimeVersion } from "../../../shared/runtime";

export function publicPluginVersion(spec: unknown): string | null {
  if (typeof spec !== "string") return null;
  if (/[\\/]|file:|git\+|github:|:\/\/|token|password|login/i.test(spec)) return null;
  return isExactRuntimeVersion(spec) ? spec : null;
}

export function profileHasViewBridge(home: string, profileId: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(home, "profiles", profileId, "package.json"), "utf8")) as {
      dependencies?: Record<string, unknown>;
      dsh?: { profile?: { bundles?: unknown } };
    };
    const names = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...(Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []),
    ];
    return names.some((name) => typeof name === "string" && /view-bridge/i.test(name));
  } catch {
    return false;
  }
}
