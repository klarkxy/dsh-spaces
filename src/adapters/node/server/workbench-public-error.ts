import { redactPublicReason } from "../../../shared/public-reason";
import { sanitizeLogText } from "../diagnostics/diagnostics";

export function publicWorkbenchHttpError(error: unknown): { code: string; message: string; details?: Record<string, string | number> } {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    const code = String((error as { code: unknown }).code);
    if (code.startsWith("workbench/") || code.startsWith("spaces/") || code.startsWith("LLM_")) {
      const details = "details" in error ? safeLlmDetails((error as { details?: unknown }).details) : undefined;
      const message = exposeFailureMessage(error);
      return details ? { code, message, details } : { code, message };
    }
  }
  return { code: "workbench/failed", message: exposeFailureMessage(error) };
}

function exposeFailureMessage(error: unknown): string {
  const fallback = "The workbench request failed.";
  if (!(error instanceof Error) || !error.message.trim()) return fallback;
  const cleaned = redactPublicReason(sanitizeLogText(error.message));
  if (!cleaned || cleaned === "[omitted credential material]" || cleaned === "[omitted chat payload]") return fallback;
  return cleaned;
}

const SAFE_LLM_DETAIL_KEYS = new Set([
  "connectionId",
  "spaceId",
  "expected",
  "actual",
  "leftoverRecordId",
  "count",
  "recordId",
  "field",
  "api",
  "modelId",
  "succeeded",
  "skipped",
  "operationId",
  "status",
]);

function safeLlmDetails(value: unknown): Record<string, string | number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string | number> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (!SAFE_LLM_DETAIL_KEYS.has(key)) continue;
    if (typeof nested === "string" || typeof nested === "number") out[key] = nested;
  }
  return Object.keys(out).length ? out : undefined;
}
