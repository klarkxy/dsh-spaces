import {
  WORKBENCH_API,
  WORKBENCH_API_METHODS,
  type WorkbenchApi,
  type WorkbenchApiArgs,
  type WorkbenchApiMethod,
  type WorkbenchApiResult,
} from "../../../../src/shared/workbench";
import { publicWorkbenchErrorMessage } from "../../../../src/shared/workbench-errors";
import { WorkbenchRemoteError } from "./remote-error";
export type { WorkbenchRemoteErrorMeta, WorkbenchRemoteFailureKind } from "./remote-error";
export { WorkbenchRemoteError } from "./remote-error";

const GENERIC_ERROR_MESSAGE = "The workbench request failed.";
const API_PREFIX = "/api/workbench/";

function invalidResponse(endpoint: string): WorkbenchRemoteError {
  return new WorkbenchRemoteError(null, GENERIC_ERROR_MESSAGE, { endpoint, failureKind: "invalid-response" });
}

function backendError(error: unknown, endpoint: string): WorkbenchRemoteError {
  if (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string") {
    const code = (error as { code: string }).code;
    const message = publicWorkbenchErrorMessage(code, (error as { message?: unknown }).message);
    if (message !== null) return new WorkbenchRemoteError(code, message, { endpoint, failureKind: "backend-error" });
  }
  return new WorkbenchRemoteError(null, GENERIC_ERROR_MESSAGE, { endpoint, failureKind: "backend-error" });
}

export function workbenchPayload<K extends WorkbenchApiMethod>(method: K, args: WorkbenchApiArgs<K>): Record<string, unknown> {
  const spec: { args: readonly { name: string }[] } = WORKBENCH_API[method];
  const values = args as unknown as readonly unknown[];
  const payload: Record<string, unknown> = {};
  spec.args.forEach((arg, index) => {
    payload[arg.name] = values[index];
  });
  return payload;
}

async function callHttp<K extends WorkbenchApiMethod>(
  method: K,
  args: WorkbenchApiArgs<K>,
  fetchImpl: typeof fetch,
): Promise<WorkbenchApiResult<K>> {
  const endpoint = `${API_PREFIX}${method}`;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(workbenchPayload(method, args)),
    });
  } catch {
    throw new WorkbenchRemoteError(null, GENERIC_ERROR_MESSAGE, { endpoint, failureKind: "rpc-transport" });
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw invalidResponse(endpoint);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalidResponse(endpoint);
  const row = body as { ok?: unknown; value?: unknown; error?: unknown };
  if (row.ok === true && Object.hasOwn(row, "value")) return row.value as WorkbenchApiResult<K>;
  if (row.ok === false) throw backendError(row.error, endpoint);
  throw invalidResponse(endpoint);
}

export function createHttpWorkbenchApi(fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)): WorkbenchApi {
  const api = {} as WorkbenchApi;
  for (const method of WORKBENCH_API_METHODS) {
    (api as Record<string, unknown>)[method] = (...args: readonly unknown[]) =>
      callHttp(method, args as never, fetchImpl);
  }
  return api;
}
