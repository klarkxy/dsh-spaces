import { satisfies } from "semver";

// Keep accepting older official Desktop hosts. Managed subprocesses may require more.
export const SUPPORTED_NODE_RANGE = ">=24.9.0";
/** Baseline for new managed installs, separate from the plugin host floor. */
export const MANAGED_NODE_RANGE = "^24.22.3 || >=26.13.1";

export function isSupportedNodeVersion(version: string): boolean {
  return satisfies(version, SUPPORTED_NODE_RANGE);
}

export function assertSupportedNode(version = process.versions.node): void {
  if (!isSupportedNodeVersion(version)) {
    throw new Error(`DSH Spaces requires Node.js 24.9.0 or later; the current runtime is ${version}.`);
  }
}
