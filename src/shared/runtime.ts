import type { PackageSource } from "./types";

export const DSH_RUNTIME_PACKAGE = "@deepseek-ai/dsh";
/**
 * Reference DSH version the distributed component manifests must admit
 * (engines.dsh / @deepseek-ai/dsh-* peer ranges). Not an install target —
 * Spaces never installs a DSH CLI on demand.
 */
export const DSH_DEFAULT_VERSION = "0.2.2-rc.5";
/** Official stable channel used when browsing the runtime catalog. */
export const DSH_DEFAULT_CHANNEL = "latest";
/** Oldest DSH runtime a space may be pinned to and still start. */
export const SPACES_MIN_DSH_VERSION = "0.2.0-rc.2";


/** Managed runtime tree layout: package root plus the CLI entry relative to it. */
export interface RuntimeLayout {
  version: string;
  root: string;
  binRelative: string;
}

export interface RuntimeRef {
  bin: string;
  version: string;
}

export interface InstalledRuntime {
  version: string;
  bin: string;
  dir: string;
}

export interface RuntimeInventory {
  installed: InstalledRuntime[];
}

export interface RuntimeCatalogEntry {
  version: string;
  publishedAt?: string;
}

export interface RuntimeCatalog {
  versions: RuntimeCatalogEntry[];
  distTags: Record<string, string>;
}

export type { PackageSource };

/** Exact npm version. Rejects tags, ranges, paths, and shell fragments. */
export function isExactRuntimeVersion(version: string): boolean {
  if (typeof version !== "string" || version.length === 0 || version.length > 64) return false;
  if (/[\\/]/.test(version) || version.includes("..")) return false;
  if (/[\s;|&$`<>(){}[\]!#?'"*]/.test(version)) return false;
  if (version === "latest" || version === "next") return false;
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z.-]+)?$/.test(version);
}

/** Exact version currently published as the official `latest` dist-tag. */
export function preferredTaggedVersion(catalog: RuntimeCatalog): string | undefined {
  const latest = catalog.distTags[DSH_DEFAULT_CHANNEL];
  return latest && isExactRuntimeVersion(latest) ? latest : undefined;
}
