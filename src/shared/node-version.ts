import { satisfies } from "semver";

// The floor matches the official DSH host engines (>=24.9.0); official Desktop ships Node 24.21.0.
export const SUPPORTED_NODE_RANGE = ">=24.9.0";

export function isSupportedNodeVersion(version: string): boolean {
  return satisfies(version, SUPPORTED_NODE_RANGE);
}

export function assertSupportedNode(version = process.versions.node): void {
  if (!isSupportedNodeVersion(version)) {
    throw new Error(`DSH Spaces requires Node.js 24.9.0 or later; the current runtime is ${version}.`);
  }
}
