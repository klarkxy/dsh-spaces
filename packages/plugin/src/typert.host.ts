/* Host FaceModel descriptors for the guide Remote. */
import { z } from "zod";
import { parseSpaceHostAudience, parsePortalSnapshot } from "../../../src/shared/space-host";
import { validDesktopSpaceAction } from "./types";
import {
  clientFailureRecordedSchema,
  clientFailureReportSchema,
  hostActivityProjectionSchema,
  spaceIdSchema,
  desktopLaunchStateSchema,
  workbenchBootstrapResultSchema,
  serviceRestartPreviewSchema,
  workbenchGuideRoleSchema,
  workbenchInitializeResultSchema,
  workbenchReturnTargetSchema,
} from "./host/workbench-schemas";

export {
  backupsResultSchema,
  clientFailureRecordedSchema,
  clientFailureReportSchema,
  jobIdSchema,
  pluginsQuerySchema,
  requestIdSchema,
  spaceIdSchema,
  spaceSummarySchema,
  workbenchBootstrapResultSchema,
  workbenchCommandSchema,
  workbenchGuideRoleSchema,
  workbenchInitializeResultSchema,
  workbenchJobSchema,
  workbenchPlanRequestSchema,
  workbenchPlanSchema,
  workbenchPluginListSchema,
  workbenchReturnTargetSchema,
  workbenchRuntimeListSchema,
  workbenchStateSchema,
  workbenchViewSchema,
} from "./host/workbench-schemas";

const source = (file: string) => ({ file, line: 1, column: 1 });

function param(name: string, schema: z.ZodType, typeSymbol: string, acceptsUndefined = false) {
  return {
    name,
    wire: name,
    source: "json" as const,
    ...(acceptsUndefined ? { acceptsUndefined: true as const } : {}),
    codec: {
      mode: "strict" as const,
      typeSymbol,
      create: () => schema,
    },
  };
}

function result(typeSymbol: string, schema: z.ZodType) {
  return {
    mode: "strict" as const,
    typeSymbol,
    create: () => schema,
  };
}

function invocation(
  service: string,
  method: string,
  file: string,
  parameters: ReturnType<typeof param>[],
  resultSpec: ReturnType<typeof result>,
  stream = false,
) {
  return {
    id: `dsh-spaces#${service}/${method}`,
    service,
    namespace: service,
    method,
    ...(stream ? { mode: "stream" as const, cancellation: { parameter: "signal" as const } } : {}),
    invocation: { kind: "direct" as const },
    parameters,
    result: resultSpec,
    sourceLocation: source(file),
  };
}

const presentationStreamItemSchema = z.union([
  z.object({ type: z.literal("snapshot"), snapshot: z.unknown().refine(value => parsePortalSnapshot(value) !== null) }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
]);

const resumeModeSchema = z.enum(["running-and-policy", "policy-only", "none"]);
const guideFile = "packages/plugin/src/host/workbench-guide.ts";
export const TYPERT = {
  package: "dsh-spaces",
  face: "host",
  schemas: [],
  invocations: [
    invocation("workbenchGuide", "role", guideFile, [], result("dsh-spaces/types#WorkbenchGuideRole", workbenchGuideRoleSchema)),
    invocation("workbenchGuide", "presentationSnapshot", guideFile, [], result("dsh-spaces#PortalSnapshot", z.unknown().refine(value => parsePortalSnapshot(value) !== null))),
    invocation("workbenchGuide", "spaceActivity", guideFile, [param("spaceId", spaceIdSchema, "string"), param("serviceEpoch", z.string().regex(/^[a-f0-9]{64}$/), "string")], result("dsh-spaces#SpaceActivity", z.object({ activity: z.enum(["idle", "busy", "unknown"]), generation: z.number().int().nonnegative() }).strict())),
    invocation("workbenchGuide", "spaceAction", guideFile, [param("request", z.unknown().refine(validDesktopSpaceAction), "dsh-spaces/types#DesktopSpaceAction")], result("dsh-spaces#PortalSnapshot", z.unknown().refine(value => parsePortalSnapshot(value) !== null))),
    invocation("workbenchGuide", "observePresentation", guideFile, [], result("dsh-spaces#PresentationStreamItem", presentationStreamItemSchema), true),
    invocation("workbenchGuide", "bootstrap", guideFile, [], result("dsh-spaces/types#WorkbenchBootstrapResult", workbenchBootstrapResultSchema)),
    invocation("workbenchGuide", "returnTarget", guideFile, [], result("dsh-spaces/types#WorkbenchReturnTarget", workbenchReturnTargetSchema)),
    invocation("workbenchGuide", "portalTarget", guideFile, [param("audience", z.object({ parentOrigin: z.string().max(128), channel: z.string().regex(/^[a-f0-9]{32}$/) }).strict().refine(value => parseSpaceHostAudience(value) !== null), "dsh-spaces#SpaceHostAudience")], result("dsh-spaces/types#WorkbenchReturnTarget", workbenchReturnTargetSchema)),
    invocation("workbenchGuide", "initialize", guideFile, [], result("dsh-spaces/types#WorkbenchInitializeResult", workbenchInitializeResultSchema)),
    invocation("workbenchGuide", "previewServiceRestart", guideFile, [], result("dsh-spaces/types#WorkbenchServiceRestartPreview", serviceRestartPreviewSchema)),
    invocation("workbenchGuide", "previewServiceStop", guideFile, [], result("dsh-spaces/types#WorkbenchServiceRestartPreview", serviceRestartPreviewSchema)),
    invocation("workbenchGuide", "stopService", guideFile, [param("confirmationId", z.string().regex(/^[a-f0-9]{64}$/), "string")], result("dsh-spaces/types#WorkbenchBootstrapResult", workbenchBootstrapResultSchema)),
    invocation("workbenchGuide", "restartService", guideFile, [param("confirmationId", z.string().regex(/^[a-f0-9]{64}$/), "string"), param("resumeMode", resumeModeSchema, "dsh-spaces/types#ResumeSpacesMode", true)], result("dsh-spaces/types#WorkbenchBootstrapResult", workbenchBootstrapResultSchema)),
    invocation("workbenchGuide", "beginDesktopLaunch", guideFile, [], result("dsh-spaces/types#DesktopLaunchState", desktopLaunchStateSchema)),
    invocation("workbenchGuide", "desktopLaunchState", guideFile, [], result("dsh-spaces/types#DesktopLaunchState", desktopLaunchStateSchema)),
    invocation("workbenchGuide", "hostActivity", guideFile, [], result("dsh-spaces#HostActivityProjection", hostActivityProjectionSchema)),
    invocation("workbenchGuide", "reportClientFailure", guideFile, [param("report", clientFailureReportSchema, "dsh-spaces/types#ClientFailureReport")], result("dsh-spaces#ClientFailureRecorded", clientFailureRecordedSchema)),
  ],
  model: {
    services: [],
    events: [],
    objects: [],
  },
};
