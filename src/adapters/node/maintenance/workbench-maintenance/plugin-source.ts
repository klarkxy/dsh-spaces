import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isGitSpec, isInstallableEntry, isSafeSpec, pluginAliases, pluginDisplayName } from "../../../../shared/plugin";
import { isExactRuntimeVersion } from "../../../../shared/runtime";
import type { PluginCatalogEntry, PluginLibraryEntry } from "../../../../shared/types";
import type { WorkbenchPlugin } from "../../../../shared/workbench";
import { atomicWrite } from "../../atomic";
import { CATALOG_CACHE_FILE, lookupCatalogEntry, parseAnyCatalog, seedCatalog } from "../../products/plugin-catalog";
import {
  archiveAbsPath,
  archiveRelPath,
  isHubPluginArchive,
  lookupLibraryEntry,
  upsertLibraryEntry,
} from "../../products/plugin-library";
import {
  listAllProfilePlugins,
  listProfilePlugins,
  resolveInstallSpec,
} from "../../products/plugin-ops";
import { npmPackumentUrl } from "../../products/package-source";
import { WORKBENCH_CONTROL_DIR_NAME } from "../workbench-jobs";
import { WORKBENCH_PLUGIN_REGISTRY_FILE } from "./constants";
import { WorkbenchMaintenanceError } from "./errors";
import {
  assertVersionInPackument,
  npmCatalogEntry,
  rewriteTarballUrl,
  writeAtomicBin,
} from "./npm-catalog";
import {
  publicPlugin,
  spacesUsing,
  versionFromSpec,
} from "./projections";
import type { Packument } from "./types";
import { isGuardedPackage, isNpmPackageId, rejectRawSpec, requirePackageName } from "./validation";
import type { MaintenanceContext } from "./context";

/**
 * Catalog, library, npm, and installed-plugin resolution for maintenance.
 */
export class MaintenancePluginSource {
  constructor(private readonly ctx: MaintenanceContext) {}

  private registryPath(): string {
    return join(this.ctx.ports.home, WORKBENCH_CONTROL_DIR_NAME, WORKBENCH_PLUGIN_REGISTRY_FILE);
  }

  async resolveNpmCatalog(catalogId: string, version: string, register: boolean): Promise<PluginCatalogEntry> {
    rejectRawSpec(catalogId);
    let entry = this.findCatalog(catalogId);
    if (!entry && isNpmPackageId(catalogId)) {
      const packument = await this.fetchPackument(catalogId);
      const name = typeof packument.name === "string" && packument.name ? packument.name : catalogId;
      assertVersionInPackument(packument, version);
      entry = npmCatalogEntry(name);
      if (register) this.registerCatalogEntry(entry);
    }
    if (!entry) throw new WorkbenchMaintenanceError("workbench/not-found");
    if (entry.installMethod !== "npm" || isGitSpec(entry.installSpec ?? "") || !isInstallableEntry(entry)) {
      throw new WorkbenchMaintenanceError("workbench/forbidden");
    }
    const packageName = requirePackageName(entry);
    if (!isSafeSpec(packageName) || isGitSpec(packageName)) {
      throw new WorkbenchMaintenanceError("workbench/invalid-input");
    }
    if (lookupCatalogEntry(this.ctx.ports.home, entry.id)) {
      try {
        await resolveInstallSpec(this.ctx.ports.home, { catalogId: entry.id });
      } catch (error) {
        throw this.ctx.fail(error, "resolveInstallSpec");
      }
    }
    const packument = await this.fetchPackument(packageName);
    assertVersionInPackument(packument, version);
    return entry;
  }

  async ensureExactNpmLibrary(catalogId: string, packageName: string, version: string): Promise<string> {
    const id = `${packageName}@${version}`.toLowerCase();
    const existing = lookupLibraryEntry(this.ctx.ports.home, id) ?? lookupLibraryEntry(this.ctx.ports.home, packageName);
    if (existing?.tarball && existing.spec === `${packageName}@${version}`) {
      const abs = resolve(this.ctx.ports.home, existing.tarball);
      if (isHubPluginArchive(this.ctx.ports.home, abs)) return abs;
    }
    const packument = await this.fetchPackument(packageName);
    const tarball = packument.versions?.[version]?.dist?.tarball;
    if (!tarball || !/^https:\/\//i.test(tarball)) {
      throw new WorkbenchMaintenanceError("workbench/not-found");
    }
    const dest = archiveAbsPath(this.ctx.ports.home, id);
    const packed = await this.ctx.fetchImpl(rewriteTarballUrl(tarball, this.ctx.source()));
    if (!packed.ok) throw new WorkbenchMaintenanceError("workbench/failed");
    const bytes = Buffer.from(await packed.arrayBuffer());
    if (bytes.length === 0) throw new WorkbenchMaintenanceError("workbench/failed");
    writeAtomicBin(dest, bytes);
    const entry: PluginLibraryEntry = {
      id,
      spec: `${packageName}@${version}`,
      packageName,
      title: packageName,
      catalogId,
      tarball: archiveRelPath(id),
      source: "catalog",
      downloadedAt: this.ctx.now().toISOString(),
    };
    upsertLibraryEntry(this.ctx.ports.home, entry);
    return dest;
  }

  async lookupNpmPackage(name: string): Promise<WorkbenchPlugin | undefined> {
    try {
      const packument = await this.fetchPackument(name);
      const packageName = typeof packument.name === "string" && packument.name ? packument.name : name;
      const description =
        (typeof packument.description === "string" && packument.description) ||
        "";
      return publicPlugin({
        id: packageName,
        title: packageName,
        packageName,
        description,
        version: null,
        installedIn: [],
        protected: isGuardedPackage(packageName),
      });
    } catch (error) {
      this.ctx.log("npm lookup", error);
      return undefined;
    }
  }

  private async fetchPackument(name: string): Promise<Packument> {
    const url = npmPackumentUrl(this.ctx.source(), name);
    const response = await this.ctx.fetchImpl(url, { headers: { accept: "application/json" } });
    if (!response.ok) throw new WorkbenchMaintenanceError("workbench/not-found");
    const json = await response.json();
    if (!json || typeof json !== "object") throw new WorkbenchMaintenanceError("workbench/failed");
    if (!("name" in json) || json.name !== name) throw new WorkbenchMaintenanceError("workbench/failed", "The npm registry returned a different package identity.");
    return json as Packument;
  }

  catalogEntries(): PluginCatalogEntry[] {
    const unique = new Map<string, PluginCatalogEntry>();
    for (const entry of seedCatalog().entries) unique.set(entry.id, entry);
    for (const entry of this.readJsonCatalog(join(this.ctx.ports.home, "hub", CATALOG_CACHE_FILE))) {
      unique.set(entry.id, entry);
    }
    for (const entry of this.registeredCatalog()) unique.set(entry.id, entry);
    return [...unique.values()];
  }

  private registeredCatalog(): PluginCatalogEntry[] {
    return this.readJsonCatalog(this.registryPath());
  }

  private findCatalog(id: string): PluginCatalogEntry | undefined {
    const key = id.trim().toLowerCase();
    const registered = this.registeredCatalog();
    const hit =
      registered.find((entry) => entry.id === key || entry.packageName?.toLowerCase() === key) ??
      lookupCatalogEntry(this.ctx.ports.home, id) ??
      this.catalogEntries().find((entry) => entry.id === key || entry.packageName?.toLowerCase() === key);
    return hit;
  }

  private registerCatalogEntry(entry: PluginCatalogEntry): void {
    const current = this.registeredCatalog().filter((item) => item.id !== entry.id);
    current.push(entry);
    atomicWrite(
      this.registryPath(),
      `${JSON.stringify({ meta: { schemaVersion: 1, generatedAt: this.ctx.now().toISOString(), count: current.length, contentHash: "workbench-registry" }, entries: current }, null, 2)}\n`,
    );
  }

  private readJsonCatalog(path: string): PluginCatalogEntry[] {
    if (!existsSync(path)) return [];
    try {
      return parseAnyCatalog(JSON.parse(readFileSync(path, "utf8"))).entries;
    } catch (error) {
      this.ctx.log(`catalog ${path}`, error);
      return [];
    }
  }

  pluginFromCatalog(entry: PluginCatalogEntry, installed: Record<string, ReturnType<typeof listProfilePlugins>>): WorkbenchPlugin {
    const packageName = entry.packageName || entry.installSpec || entry.id;
    return {
      id: entry.id,
      title: pluginDisplayName(entry),
      packageName,
      description: entry.summaryEn || entry.summary || entry.description,
      version: null,
      installedIn: spacesUsing(installed, packageName, entry.installSpec),
      protected: isGuardedPackage(packageName),
    };
  }

  pluginFromLibrary(entry: PluginLibraryEntry, installed: Record<string, ReturnType<typeof listProfilePlugins>>): WorkbenchPlugin {
    return {
      id: entry.id,
      title: entry.title || entry.packageName,
      packageName: entry.packageName,
      description: "",
      version: versionFromSpec(entry.spec),
      installedIn: spacesUsing(installed, entry.packageName, entry.spec),
      protected: isGuardedPackage(entry.packageName),
    };
  }

  installedBySpace(): Record<string, ReturnType<typeof listProfilePlugins>> {
    return listAllProfilePlugins(this.ctx.ports.home, this.ctx.owned());
  }

  resolveTogglePackage(spaceId: string, pluginId: string, enabled: boolean): string {
    rejectRawSpec(pluginId);
    const library = lookupLibraryEntry(this.ctx.ports.home, pluginId);
    if (library) return library.packageName;
    const catalog = this.findCatalog(pluginId);
    if (catalog?.packageName) return catalog.packageName;
    const installed = listProfilePlugins(this.ctx.ports.home, spaceId).find(
      (item) => item.name === pluginId || item.name.toLowerCase() === pluginId.toLowerCase(),
    );
    if (installed) return installed.name;
    if (!enabled) return pluginId;
    throw new WorkbenchMaintenanceError("workbench/not-found");
  }

  resolveToggleLiveSpec(pluginId: string, packageName: string): string {
    const library = lookupLibraryEntry(this.ctx.ports.home, pluginId) ?? lookupLibraryEntry(this.ctx.ports.home, packageName);
    if (library) {
      if (library.tarball) {
        const abs = resolve(this.ctx.ports.home, library.tarball);
        if (isHubPluginArchive(this.ctx.ports.home, abs)) return abs;
      }
      return library.spec;
    }
    const installed = this.installedBySpace();
    for (const list of Object.values(installed)) {
      const hit = list.find((item) => item.name === packageName && item.version && isExactRuntimeVersion(item.version));
      if (hit?.version) return `${packageName}@${hit.version}`;
    }
    const catalog = this.findCatalog(pluginId);
    if (catalog?.installSpec) return catalog.installSpec;
    return packageName;
  }

  spaceHasPlugin(spaceId: string, packageName: string): boolean {
    return listProfilePlugins(this.ctx.ports.home, spaceId).some(
      (item) => item.name === packageName || pluginAliases({ spec: packageName, packageName }).includes(item.name),
    );
  }
}
