import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const PLUGIN_LIBRARY_FILE = "plugin-library.json";
export const PLUGIN_ARCHIVE_DIR = "plugins";

export function pluginLibraryPath(dshHome: string): string {
  return join(dshHome, "hub", PLUGIN_LIBRARY_FILE);
}

export function pluginArchiveDir(dshHome: string): string {
  return join(dshHome, "hub", PLUGIN_ARCHIVE_DIR);
}

export function libraryFileId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "__").replace(/^_+|_+$/g, "").slice(0, 80) || "plugin";
}

export function archiveRelPath(id: string): string {
  return join("hub", PLUGIN_ARCHIVE_DIR, `${libraryFileId(id)}.tgz`).replaceAll("\\", "/");
}

export function archiveAbsPath(dshHome: string, id: string): string {
  return join(dshHome, archiveRelPath(id));
}

export function isHubPluginArchive(dshHome: string, spec: string): boolean {
  const lower = spec.toLowerCase();
  if (!lower.endsWith(".tgz") && !lower.endsWith(".tar.gz")) return false;
  const root = resolve(pluginArchiveDir(dshHome));
  const file = resolve(spec);
  const rel = relative(root, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && existsSync(file);
}
