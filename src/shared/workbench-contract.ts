/**
 * Zero-dependency runtime decoders for Workbench HTTP/SSE responses.
 *
 * Shared by the browser Workbench client (`packages/plugin/src/workbench/http-api.ts`)
 * without pulling `zod` into the standalone browser bundle, keeping both client
 * paths aligned on rejecting incomplete or malformed payloads at the boundary.
 */
import type {
  WorkbenchApiMethod,
  WorkbenchApiResult,
  WorkbenchJob,
  WorkbenchSpace,
  WorkbenchState,
} from "./workbench";

const AVAILABILITIES = new Set(["ready", "limited", "unavailable"]);
const ROLES = new Set(["manager", "workspace", "uninitialized"]);
const SPACE_STATUSES = new Set(["running", "starting", "stopping", "stopped", "crashed", "unknown"]);
const JOB_STATUSES = new Set(["queued", "running", "succeeded", "failed", "cancelled"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isWorkbenchSpace(value: unknown): value is WorkbenchSpace {
  return (
    isRecord(value)
    && typeof value.id === "string"
    && typeof value.displayName === "string"
    && typeof value.isHost === "boolean"
    && typeof value.hasWebApp === "boolean"
    && typeof value.icon === "string"
    && (value.startWithDesktop === undefined || typeof value.startWithDesktop === "boolean")
    && typeof value.status === "string"
    && SPACE_STATUSES.has(value.status)
    && typeof value.generation === "number"
    && Number.isInteger(value.generation)
    && typeof value.managed === "boolean"
    && (value.dshVersion === null || typeof value.dshVersion === "string")
  );
}

function isWorkbenchJob(value: unknown): value is WorkbenchJob {
  return (
    isRecord(value)
    && typeof value.id === "string"
    && typeof value.kind === "string"
    && typeof value.status === "string"
    && JOB_STATUSES.has(value.status)
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
  );
}

function isAutoResume(value: unknown): boolean {
  return (
    isRecord(value)
    && typeof value.active === "boolean"
    && typeof value.total === "number"
    && typeof value.completed === "number"
    && isStringArray(value.failedSpaceIds)
    && (value.inProgressSpaceId === undefined || typeof value.inProgressSpaceId === "string")
    && (value.error === undefined || typeof value.error === "string")
  );
}

export function parseWorkbenchState(value: unknown): WorkbenchState | null {
  if (!isRecord(value)) return null;
  if (value.protocolVersion !== 2) return null;
  if (typeof value.serviceEpoch !== "string" || typeof value.revision !== "string") return null;
  if (typeof value.availability !== "string" || !AVAILABILITIES.has(value.availability)) return null;
  if (typeof value.role !== "string" || !ROLES.has(value.role)) return null;
  if (value.managerId !== null && typeof value.managerId !== "string") return null;
  if (value.owner !== null) {
    if (!isRecord(value.owner)) return null;
    if (value.owner.kind !== "web" && value.owner.kind !== "desktop") return null;
    if (typeof value.owner.since !== "string") return null;
  }
  if (typeof value.writable !== "boolean" || typeof value.mode !== "string") return null;
  if (value.dshVersion !== null && typeof value.dshVersion !== "string") return null;
  if (typeof value.maintenance !== "boolean") return null;
  if (!isStringArray(value.reasons)) return null;
  if (!Array.isArray(value.spaces) || !value.spaces.every(isWorkbenchSpace)) return null;
  if (!Array.isArray(value.jobs) || !value.jobs.every(isWorkbenchJob)) return null;
  if (value.autoResume !== undefined && !isAutoResume(value.autoResume)) return null;
  return value as unknown as WorkbenchState;
}

function isWorkbenchView(value: unknown): boolean {
  return (
    isRecord(value)
    && typeof value.serviceEpoch === "string"
    && typeof value.spaceId === "string"
    && typeof value.generation === "number"
    && Number.isInteger(value.generation)
    && typeof value.origin === "string"
    && typeof value.entryOrigin === "string"
    && typeof value.entryPath === "string"
    && typeof value.channel === "string"
  );
}

function isWorkbenchPlan(value: unknown): boolean {
  return (
    isRecord(value)
    && typeof value.id === "string"
    && typeof value.kind === "string"
    && typeof value.title === "string"
    && typeof value.scope === "string"
    && isStringArray(value.affectedSpaceIds)
    && isStringArray(value.runningSpaceIds)
    && isStringArray(value.changes)
    && typeof value.destructive === "boolean"
    && typeof value.expiresAt === "string"
    && typeof value.serviceEpoch === "string"
    && typeof value.stateRevision === "string"
  );
}

function isWorkbenchProductResult(value: unknown): boolean {
  return (
    isRecord(value)
    && typeof value.method === "string"
    && isRecord(value.observation)
    && typeof value.observation.serviceEpoch === "string"
    && typeof value.observation.expectedRevision === "string"
  );
}

export function parseWorkbenchApiResult<K extends WorkbenchApiMethod>(
  method: K,
  value: unknown,
): WorkbenchApiResult<K> | null {
  switch (method) {
    case "state":
      return parseWorkbenchState(value) as WorkbenchApiResult<K> | null;
    case "startupStatus":
      return isRecord(value) && typeof value.phase === "string" ? (value as WorkbenchApiResult<K>) : null;
    case "detail":
      return isRecord(value) && typeof value.id === "string" ? (value as WorkbenchApiResult<K>) : null;
    case "submit":
    case "job":
    case "cancel":
      return isWorkbenchJob(value) ? (value as WorkbenchApiResult<K>) : null;
    case "view":
      return isWorkbenchView(value) ? (value as WorkbenchApiResult<K>) : null;
    case "preview":
      return isWorkbenchPlan(value) ? (value as WorkbenchApiResult<K>) : null;
    case "product":
      return isWorkbenchProductResult(value) ? (value as WorkbenchApiResult<K>) : null;
    case "plugins":
      return Array.isArray(value)
        && value.every((row) => isRecord(row) && typeof row.id === "string" && typeof row.packageName === "string")
        ? (value as WorkbenchApiResult<K>)
        : null;
    case "runtimes":
      return Array.isArray(value)
        && value.every((row) => isRecord(row) && typeof row.version === "string" && typeof row.installed === "boolean")
        ? (value as WorkbenchApiResult<K>)
        : null;
    case "backups":
      return Array.isArray(value)
        && value.every((row) => isRecord(row) && typeof row.id === "string" && typeof row.createdAt === "string")
        ? (value as WorkbenchApiResult<K>)
        : null;
    default: {
      const unhandled: never = method;
      return unhandled;
    }
  }
}
