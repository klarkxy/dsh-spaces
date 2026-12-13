/** Strict model-sync DTO validators shared by the Supervisor and plugin wire schemas. */
import { z } from "zod";

const SPACE_ID_RE = /^(?:web|[a-z0-9][a-z0-9-]{0,38})$/;
const spaceIdSchema = z.string().regex(SPACE_ID_RE, "invalid space id");

const modelSyncRetentionReasonSchema = z.enum(["changed", "referenced", "live-value-unverifiable", "unsupported"]);
const modelSyncRetainedItemSchema = z.object({
  name: z.string().min(1).max(200),
  reason: modelSyncRetentionReasonSchema,
}).strict();
/** Written by 0.5.x job records; accepted on read and dropped. */
const modelSyncCleanupSchema = z.object({
  removedRoutes: z.array(z.string().min(1).max(200)).max(256),
  removedCredentials: z.array(z.string().min(1).max(200)).max(256),
  removedDefaults: z.array(z.string().min(1).max(200)).max(256),
  retainedRoutes: z.array(modelSyncRetainedItemSchema).max(256),
  retainedCredentials: z.array(modelSyncRetainedItemSchema).max(256),
  retainedDefaults: z.array(modelSyncRetainedItemSchema).max(256),
  unsupportedRecords: z.array(z.string().min(1).max(200)).max(256),
}).strict();

export const modelSyncSummarySchema = z.object({
  mainProfile: spaceIdSchema,
  routes: z.array(z.string().max(200)).max(256),
  deepseek: z.boolean(),
  defaultModel: z.string().max(500).optional(),
  defaultModelSkipped: z.string().max(200).optional(),
  defaultModelSkipReason: z.enum(["route-not-copied", "target-route-unavailable", "target-route-disabled"]).optional(),
  credentials: z.array(z.string().max(200)).max(256),
  skipped: z.array(z.object({
    route: z.string().max(200),
    reason: z.enum(["login-grant", "expression", "unsupported", "standalone-provider"]),
  }).strict()).max(256),
  missingCredentials: z.array(z.string().max(200)).max(256),
  cleanup: modelSyncCleanupSchema.optional(),
}).strict().transform(({ cleanup: _cleanup, ...summary }) => summary);
