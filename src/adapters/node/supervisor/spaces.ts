import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { redactPublicReason } from "../../../shared/public-reason";
import type { SpaceDetail } from "../../../shared/spaces-control";
import type { ProfileStatus } from "../../../shared/types";
import type { SpaceAttention, SpaceWorking } from "../../../shared/space-attention";
import type { WorkbenchSpace } from "../../../shared/workbench";
import { sanitizeLogText } from "../diagnostics/diagnostics";
import type { ProfileRegistry } from "../profile/profile-registry";
import type { ProcessManager } from "../runtime/process-manager";
import { WorkbenchPublicError } from "./errors";
import { parseSpaceName } from "./input";
import type { SupervisorLifecycle } from "./lifecycle";
import { publicPluginVersion } from "./profile-probe";
import type { SpaceRunRegistry } from "./space-runs";

export interface SupervisorSpacesHost {
  home: string;
  registry: ProfileRegistry;
  lifecycle: SupervisorLifecycle;
  runs: SpaceRunRegistry;
  processes: () => ProcessManager | undefined;
  managerId: () => string | null;
  workbenchSurfaceReady: () => boolean;
  /** Presentation-only attention read; never consulted for authority. */
  attentionOf?: (id: string) => SpaceAttention;
  /** Presentation-only working read; never consulted for authority. */
  workingOf?: (id: string) => SpaceWorking;
}

/**
 * The registry-backed space inventory: what exists, what runs, and which
 * entries the supervisor may act on. Every read that can fail on a damaged
 * registry reports the same failure the composition root reported before.
 */
export class SupervisorSpaces {
  private readonly pluginListCache = new Map<
    string,
    { mtimeMs: number; ctimeMs: number; size: number; ino: number; plugins: SpaceDetail["plugins"] }
  >();

  constructor(private readonly host: SupervisorSpacesHost) {}

  listSpaces(): WorkbenchSpace[] {
    let records: ReturnType<ProfileRegistry["scan"]> = [];
    try {
      records = this.host.registry.scan();
    } catch (error) {
      throw this.registryReadFailure(error);
    }
    const managerId = this.host.managerId();
    const rows = records
      .filter((row) => row.name !== managerId)
      .map((row) => {
        const leftover = this.host.runs.unmanaged.has(row.name);
        const status = leftover ? "unknown" : this.publicStatus(row.name);
        const view = this.host.runs.views.get(row.name);
        return {
          id: row.name,
          displayName: row.meta.displayName || row.name,
          isHost: false,
          hasWebApp: row.hasWebApp,
          icon: row.meta.icon ?? "",
          base: row.meta.base,
          baseVersion: row.meta.baseVersion,
          startWithDesktop: row.meta.startWithDesktop === true,
          status,
          generation: view?.generation ?? this.host.runs.generation(row.name),
          managed: Boolean(this.host.lifecycle.handle) && !leftover,
          attention: status === "running" ? this.host.attentionOf?.(row.name) ?? "unknown" : "unknown",
          working: status === "running" ? this.host.workingOf?.(row.name) ?? "unknown" : "unknown",
          dshVersion: row.meta.dshVersion ?? null,
        } satisfies WorkbenchSpace;
      });
    if (!managerId) return rows;
    return [{
      id: managerId,
      displayName: "Spaces",
      isHost: true,
      hasWebApp: true,
      icon: "",
      startWithDesktop: false,
      status: this.host.workbenchSurfaceReady() ? "running" as const : "stopped" as const,
      generation: this.host.runs.generation(managerId),
      managed: true,
      attention: "unknown" as const,
      working: "unknown" as const,
      dshVersion: null,
    }, ...rows];
  }

  assertRegistryReadable(): void {
    try {
      this.host.registry.readSpaces();
    } catch (error) {
      throw this.registryReadFailure(error);
    }
  }

  registryReadFailure(error: unknown): WorkbenchPublicError {
    const detail = error instanceof Error ? error.message : "Unknown read failure.";
    const lifecycle = this.host.lifecycle;
    lifecycle.registryFailure ??= `Space registry could not be read: ${redactPublicReason(sanitizeLogText(detail))} Further changes are blocked.`;
    lifecycle.blocked = true;
    lifecycle.addReason(lifecycle.registryFailure);
    return new WorkbenchPublicError("workbench/unavailable", lifecycle.registryFailure);
  }

  publicStatus(name: string): WorkbenchSpace["status"] {
    if (name === this.host.managerId()) return this.host.workbenchSurfaceReady() ? "running" : "stopped";
    const processes = this.host.processes();
    if (!processes) return "stopped";
    const status = processes.statusOf(name);
    if (status === "starting") return "starting";
    if (status === "stopping") return "stopping";
    if (status === "running") return "running";
    if (status === "crashed") return "crashed";
    return "stopped";
  }

  statusOf(name: string): ProfileStatus {
    if (name === this.host.managerId()) return this.host.workbenchSurfaceReady() ? "running" : "stopped";
    return this.host.processes()?.statusOf(name) ?? "stopped";
  }

  ownedSpaceIds(): string[] {
    return this.listSpaces()
      .filter((row) => row.managed && row.id !== this.host.managerId() && !this.host.runs.unmanaged.has(row.id))
      .map((row) => row.id);
  }

  homeProfileNames(): string[] {
    const names = this.host.registry.scan().map((row) => row.name);
    const managerId = this.host.managerId();
    if (managerId && !names.includes(managerId)) names.unshift(managerId);
    if (existsSync(join(this.host.home, "profiles", "web")) && !names.includes("web")) names.unshift("web");
    return names;
  }

  requireSpace(spaceId: string): string {
    const id = parseSpaceName(spaceId);
    const hit = this.listSpaces().find((row) => row.id === id) || (id === this.host.managerId() ? { id } : null);
    if (!hit) throw new WorkbenchPublicError("workbench/not-found");
    return id;
  }

  requireManaged(spaceId: string): string {
    const id = this.requireSpace(spaceId);
    if (!this.host.processes()) throw new WorkbenchPublicError("workbench/unmanaged");
    return id;
  }

  validateSpace(spaceId: string, allowManager = false): void {
    const id = this.requireSpace(spaceId);
    this.protectSpecial(id, { allowManager });
  }

  protectSpecial(id: string, options: { allowManager: boolean }): void {
    if (id === "web" || id === "desktop") throw new WorkbenchPublicError("workbench/protected");
    if (!options.allowManager && id === this.host.managerId()) throw new WorkbenchPublicError("workbench/protected");
  }

  readPlugins(name: string): SpaceDetail["plugins"] {
    const pkgPath = join(this.host.home, "profiles", name, "package.json");
    try {
      const st = statSync(pkgPath);
      const hit = this.pluginListCache.get(pkgPath);
      if (
        hit
        && hit.mtimeMs === st.mtimeMs
        && hit.ctimeMs === st.ctimeMs
        && hit.size === st.size
        && hit.ino === st.ino
      ) {
        return hit.plugins.map((entry) => ({ ...entry }));
      }
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        dependencies?: Record<string, string>;
      };
      const plugins = Object.entries(pkg.dependencies ?? {}).map(([pluginName, version]) => ({
        name: pluginName,
        version: publicPluginVersion(version),
      }));
      if (this.pluginListCache.size >= 64) this.pluginListCache.clear();
      this.pluginListCache.set(pkgPath, {
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        size: st.size,
        ino: st.ino,
        plugins,
      });
      return plugins.map((entry) => ({ ...entry }));
    } catch {
      this.pluginListCache.delete(pkgPath);
      return [];
    }
  }
}
