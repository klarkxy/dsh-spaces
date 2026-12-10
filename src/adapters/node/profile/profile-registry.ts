import { lstatSync, removeTreeNoFollow } from "../../../shared/node/filesystem";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { t } from "../../../shared/i18n";
import { SPACE_ID_RE, type ProfileRecord, type SpaceMeta, type SpacesFile } from "../../../shared/types";
import {
  applyMetaPatch,
  applyWorkbenchReorder,
  assertValidProfileName,
  compareScannedProfiles,
  completeWorkbenchOrder,
  emptySpacesFile,
  normalizeSpacesFile,
  packageHasWebApp,
  removeSpaceMeta,
} from "../../../core/domain/registry";
import { atomicWrite } from "../atomic";
import { statFingerprint } from "../stat-fingerprint";
import { assertNotRealHome } from "../home/home-guard";

const MAX_WEB_APP_CACHE_ENTRIES = 64;

export class ProfileRegistry {
  private spacesCache: { key: string; value: SpacesFile } | null = null;
  private readonly webAppCache = new Map<string, { key: string; value: boolean }>();

  constructor(private readonly dshHome: string, options: { allowRealHome?: boolean } = {}) {
    if (!options.allowRealHome) assertNotRealHome(dshHome);
  }

  profilesDir(): string {
    return join(this.dshHome, "profiles");
  }

  spacesPath(): string {
    return join(this.dshHome, "hub", "spaces.json");
  }

  hubDataDir(name: string): string {
    return join(this.dshHome, "hub", name);
  }

  private readSpacesCached(): SpacesFile {
    const path = this.spacesPath();
    const key = statFingerprint(path);
    if (!key) {
      this.spacesCache = null;
      return emptySpacesFile();
    }
    if (this.spacesCache && this.spacesCache.key === key) {
      return this.spacesCache.value;
    }
    try {
      const parsed = normalizeSpacesFile(JSON.parse(readFileSync(path, "utf8")) as SpacesFile);
      this.spacesCache = { key, value: parsed };
      return parsed;
    } catch (error) {
      this.spacesCache = null;
      throw error;
    }
  }

  readSpaces(): SpacesFile {
    return structuredClone(this.readSpacesCached());
  }

  writeSpaces(file: SpacesFile): void {
    this.spacesCache = null;
    atomicWrite(this.spacesPath(), `${JSON.stringify(file, null, 2)}\n`);
  }

  /** Registered spaces only: a space exists iff hub/spaces.json registered it at creation. */
  scan(): ProfileRecord[] {
    const dir = this.profilesDir();
    const spaces = this.readSpacesCached();
    const records: ProfileRecord[] = [];
    for (const [name, meta] of Object.entries(spaces.meta)) {
      if (!SPACE_ID_RE.test(name) || typeof meta.createdAt !== "string" || !meta.createdAt) continue;
      const path = join(dir, name);
      try {
        if (!lstatSync(path).isDirectory()) continue;
      } catch {
        continue;
      }
      records.push({
        name,
        path,
        hasWebApp: this.hasWebApp(path),
        meta: structuredClone(meta),
        status: "stopped",
      });
    }
    records.sort((a, b) => compareScannedProfiles(a, b, spaces.order));
    return records;
  }

  updateMeta(name: string, patch: Partial<SpaceMeta>): SpaceMeta {
    const spaces = this.readSpaces();
    const next = applyMetaPatch(spaces, name, patch);
    this.writeSpaces(spaces);
    return next;
  }

  reorder(names: string[]): void {
    const spaces = this.readSpaces();
    const visible = this.scan().map((p) => p.name);
    applyWorkbenchReorder(spaces, completeWorkbenchOrder(visible, names));
    this.writeSpaces(spaces);
  }

  removeMeta(name: string): void {
    const spaces = this.readSpaces();
    removeSpaceMeta(spaces, name);
    this.writeSpaces(spaces);
  }

  removeHubData(name: string): void {
    if (name === "desktop") throw new Error(t("errors.nameReserved", { name }));
    if (name === "web") {
      throw new Error(t("errors.refuseDeleteWebHub"));
    }
    const dir = this.hubDataDir(name);
    if (existsSync(dir)) {
      removeTreeNoFollow(dir);
    }
  }

  removeOfficialProfile(name: string): void {
    if (name === "desktop") throw new Error(t("errors.nameReserved", { name }));
    if (name === "web") {
      throw new Error(t("errors.refuseDeleteWebProfile"));
    }
    const dir = join(this.profilesDir(), name);
    this.webAppCache.delete(join(dir, "package.json"));
    if (existsSync(dir)) {
      removeTreeNoFollow(dir);
    }
  }

  has(name: string): boolean {
    return existsSync(join(this.profilesDir(), name));
  }

  validateNewName(name: string): void {
    assertValidProfileName(name);
    if (this.has(name)) {
      throw new Error(t("errors.profileExists", { name }));
    }
  }

  hasWebApp(profilePath: string): boolean {
    const pkgPath = join(profilePath, "package.json");
    const key = statFingerprint(pkgPath);
    if (!key) {
      this.webAppCache.delete(pkgPath);
      return false;
    }
    const hit = this.webAppCache.get(pkgPath);
    if (hit && hit.key === key) return hit.value;
    try {
      const value = packageHasWebApp(JSON.parse(readFileSync(pkgPath, "utf8")));
      if (this.webAppCache.size >= MAX_WEB_APP_CACHE_ENTRIES) this.webAppCache.clear();
      this.webAppCache.set(pkgPath, { key, value });
      return value;
    } catch {
      this.webAppCache.delete(pkgPath);
      return false;
    }
  }

  ensureHubDir(): void {
    mkdirSync(join(this.dshHome, "hub"), { recursive: true });
  }
}
