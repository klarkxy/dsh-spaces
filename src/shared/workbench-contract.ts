/**
 * Zero-dependency runtime decoders for Workbench HTTP/SSE responses.
 *
 * Shared by the browser Workbench client (`packages/plugin/src/workbench/http-api.ts`)
 * without pulling `zod` into the standalone browser bundle, keeping browser and
 * host client paths aligned on rejecting incomplete or malformed payloads at the boundary.
 */
import type {
  WorkbenchApiMethod,
  WorkbenchApiResult,
  WorkbenchJob,
  WorkbenchSpace,
  WorkbenchState,
} from "./workbench";

const HEX64_RE = /^[a-f0-9]{64}$/;
const STARTUP_EPOCH_RE = /^(?:[a-f0-9]{64})?$/;

const AVAILABILITIES = new Set(["ready", "limited", "unavailable"]);
const ROLES = new Set(["manager", "workspace", "uninitialized"]);
const MODES = new Set(["verified-full", "verified-limited", "unknown-readonly", "recovery-only"]);
const SPACE_STATUSES = new Set(["running", "starting", "stopping", "stopped", "crashed", "unknown"]);
const SPACE_SUMMARY_STATUSES = new Set(["running", "stopped", "unknown"]);
const SPACE_BASES = new Set(["web", "browser"]);
const ATTENTION_STATES = new Set(["required", "none", "unknown"]);
const WORKING_STATES = new Set(["busy", "idle", "unknown"]);
const JOB_STATUSES = new Set(["queued", "running", "succeeded", "failed", "cancelled"]);
const STARTUP_PHASES = new Set(["preparing", "starting", "ready", "failed"]);
const MODEL_STATUSES = new Set(["configured", "incomplete", "unconfigured"]);
const DIAGNOSTIC_LEVELS = new Set(["info", "warning", "error"]);
const PLAN_SCOPES = new Set(["space", "home", "controller"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64_RE.test(value);
}

function isWorkbenchSpace(value: unknown): value is WorkbenchSpace {
  return (
    isRecord(value)
    && typeof value.id === "string"
    && value.id.length > 0
    && typeof value.displayName === "string"
    && typeof value.isHost === "boolean"
    && typeof value.hasWebApp === "boolean"
    && typeof value.icon === "string"
    && (value.startWithDesktop === undefined || typeof value.startWithDesktop === "boolean")
    && typeof value.status === "string"
    && SPACE_STATUSES.has(value.status)
    && isNonNegativeInt(value.generation)
    && typeof value.managed === "boolean"
    && (value.dshVersion === null || typeof value.dshVersion === "string")
    && (value.base === undefined || (typeof value.base === "string" && SPACE_BASES.has(value.base)))
    && (value.baseVersion === undefined || typeof value.baseVersion === "string")
    && (value.attention === undefined || (typeof value.attention === "string" && ATTENTION_STATES.has(value.attention)))
    && (value.working === undefined || (typeof value.working === "string" && WORKING_STATES.has(value.working)))
  );
}

function isWorkbenchJob(value: unknown): value is WorkbenchJob {
  if (
    !isRecord(value)
    || typeof value.id !== "string"
    || value.id.length === 0
    || typeof value.requestId !== "string"
    || value.requestId.length === 0
    || typeof value.kind !== "string"
    || value.kind.length === 0
    || typeof value.status !== "string"
    || !JOB_STATUSES.has(value.status)
    || typeof value.phase !== "string"
    || typeof value.message !== "string"
    || !isStringArray(value.affectedSpaceIds)
    || typeof value.createdAt !== "string"
    || value.createdAt.length === 0
    || typeof value.updatedAt !== "string"
    || value.updatedAt.length === 0
    || typeof value.canCancel !== "boolean"
  ) {
    return false;
  }
  if (value.result !== undefined && !isRecord(value.result)) return false;
  if (value.error !== undefined) {
    if (
      !isRecord(value.error)
      || typeof value.error.code !== "string"
      || value.error.code.length === 0
      || typeof value.error.message !== "string"
    ) {
      return false;
    }
  }
  if (value.subject !== undefined) {
    if (
      !isRecord(value.subject)
      || typeof value.subject.displayName !== "string"
      || value.subject.displayName.length === 0
      || (value.subject.icon !== undefined && typeof value.subject.icon !== "string")
    ) {
      return false;
    }
  }
  return true;
}

function isAutoResume(value: unknown): boolean {
  return (
    isRecord(value)
    && typeof value.active === "boolean"
    && isNonNegativeInt(value.total)
    && isNonNegativeInt(value.completed)
    && isStringArray(value.failedSpaceIds)
    && (value.inProgressSpaceId === undefined || typeof value.inProgressSpaceId === "string")
    && (value.error === undefined || typeof value.error === "string")
  );
}

export function parseWorkbenchState(value: unknown): WorkbenchState | null {
  if (!isRecord(value)) return null;
  if (value.protocolVersion !== 2) return null;
  if (!isHex64(value.serviceEpoch) || !isHex64(value.revision)) return null;
  if (typeof value.availability !== "string" || !AVAILABILITIES.has(value.availability)) return null;
  if (typeof value.role !== "string" || !ROLES.has(value.role)) return null;
  if (value.managerId !== null && typeof value.managerId !== "string") return null;
  if (value.owner !== null) {
    if (!isRecord(value.owner)) return null;
    if (value.owner.kind !== "web" && value.owner.kind !== "desktop") return null;
    if (typeof value.owner.since !== "string" || value.owner.since.length === 0) return null;
  }
  if (typeof value.writable !== "boolean") return null;
  if (typeof value.mode !== "string" || !MODES.has(value.mode)) return null;
  if (value.dshVersion !== null && typeof value.dshVersion !== "string") return null;
  if (typeof value.maintenance !== "boolean") return null;
  if (!isStringArray(value.reasons)) return null;
  if (!Array.isArray(value.spaces) || !value.spaces.every(isWorkbenchSpace)) return null;
  if (!Array.isArray(value.jobs) || !value.jobs.every(isWorkbenchJob)) return null;
  if (value.autoResume !== undefined && !isAutoResume(value.autoResume)) return null;
  return value as unknown as WorkbenchState;
}

function isWorkbenchStartupStatus(value: unknown): boolean {
  if (
    !isRecord(value)
    || typeof value.serviceEpoch !== "string"
    || !STARTUP_EPOCH_RE.test(value.serviceEpoch)
    || (value.managerId !== null && typeof value.managerId !== "string")
    || typeof value.phase !== "string"
    || !STARTUP_PHASES.has(value.phase)
    || !isStringArray(value.reasons)
  ) {
    return false;
  }
  if (value.failure !== null) {
    if (
      !isRecord(value.failure)
      || typeof value.failure.stage !== "string"
      || typeof value.failure.primaryReason !== "string"
      || (value.failure.cleanupReason !== undefined && typeof value.failure.cleanupReason !== "string")
      || typeof value.failure.instanceRetained !== "boolean"
    ) {
      return false;
    }
  }
  return true;
}

function isSpaceDetail(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.space) || !isRecord(value.models)) return false;
  const { space, models, plugins, diagnostics } = value;
  if (
    typeof space.id !== "string"
    || space.id.length === 0
    || typeof space.displayName !== "string"
    || typeof space.isHost !== "boolean"
    || typeof space.hasWebApp !== "boolean"
    || typeof space.status !== "string"
    || !SPACE_SUMMARY_STATUSES.has(space.status)
  ) {
    return false;
  }
  if (
    typeof models.status !== "string"
    || !MODEL_STATUSES.has(models.status)
    || !isStringArray(models.routeNames)
    || (models.defaultModel !== null && typeof models.defaultModel !== "string")
    || !isStringArray(models.missingCredentials)
  ) {
    return false;
  }
  if (
    !Array.isArray(plugins)
    || !plugins.every(
      (item) => isRecord(item) && typeof item.name === "string" && (item.version === null || typeof item.version === "string"),
    )
  ) {
    return false;
  }
  if (
    !Array.isArray(diagnostics)
    || !diagnostics.every(
      (item) =>
        isRecord(item)
        && typeof item.level === "string"
        && DIAGNOSTIC_LEVELS.has(item.level)
        && typeof item.code === "string"
        && typeof item.message === "string",
    )
  ) {
    return false;
  }
  return true;
}

function isWorkbenchView(value: unknown): boolean {
  return (
    isRecord(value)
    && isHex64(value.serviceEpoch)
    && typeof value.spaceId === "string"
    && value.spaceId.length > 0
    && isNonNegativeInt(value.generation)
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
    && value.id.length > 0
    && typeof value.kind === "string"
    && value.kind.length > 0
    && typeof value.title === "string"
    && typeof value.scope === "string"
    && PLAN_SCOPES.has(value.scope)
    && isStringArray(value.affectedSpaceIds)
    && isStringArray(value.runningSpaceIds)
    && isStringArray(value.changes)
    && typeof value.destructive === "boolean"
    && typeof value.expiresAt === "string"
    && isHex64(value.serviceEpoch)
    && isHex64(value.stateRevision)
  );
}

function isWorkbenchProductResult(value: unknown): boolean {
  return (
    isRecord(value)
    && typeof value.method === "string"
    && value.method.length > 0
    && isRecord(value.observation)
    && isHex64(value.observation.serviceEpoch)
    && isHex64(value.observation.expectedRevision)
  );
}

function isWorkbenchPlugin(row: unknown): boolean {
  return (
    isRecord(row)
    && typeof row.id === "string"
    && row.id.length > 0
    && typeof row.title === "string"
    && typeof row.packageName === "string"
    && row.packageName.length > 0
    && typeof row.description === "string"
    && (row.version === null || typeof row.version === "string")
    && isStringArray(row.installedIn)
    && typeof row.protected === "boolean"
  );
}

function isWorkbenchRuntime(row: unknown): boolean {
  return (
    isRecord(row)
    && typeof row.version === "string"
    && row.version.length > 0
    && typeof row.installed === "boolean"
    && typeof row.host === "boolean"
    && isStringArray(row.pinnedBy)
    && typeof row.removable === "boolean"
    && typeof row.compatible === "boolean"
  );
}

function isWorkbenchBackup(row: unknown): boolean {
  return (
    isRecord(row)
    && typeof row.id === "string"
    && row.id.length > 0
    && typeof row.createdAt === "string"
    && typeof row.reason === "string"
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
      return isWorkbenchStartupStatus(value) ? (value as WorkbenchApiResult<K>) : null;
    case "detail":
      return isSpaceDetail(value) ? (value as WorkbenchApiResult<K>) : null;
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
      return Array.isArray(value) && value.every(isWorkbenchPlugin)
        ? (value as WorkbenchApiResult<K>)
        : null;
    case "runtimes":
      return Array.isArray(value) && value.every(isWorkbenchRuntime)
        ? (value as WorkbenchApiResult<K>)
        : null;
    case "backups":
      return Array.isArray(value) && value.every(isWorkbenchBackup)
        ? (value as WorkbenchApiResult<K>)
        : null;
    default: {
      const unhandled: never = method;
      return unhandled;
    }
  }
}
