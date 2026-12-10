import {
  WORKBENCH_API,
  WORKBENCH_API_METHODS,
  type WorkbenchApi,
  type WorkbenchApiArgs,
  type WorkbenchApiMethod,
  type WorkbenchApiResult,
  type WorkbenchState,
} from "../../../../src/shared/workbench";
import { parseWorkbenchApiResult, parseWorkbenchState } from "../../../../src/shared/workbench-contract";
import { readWorkbenchEventFrames } from "../../../../src/shared/workbench-events";
import { publicWorkbenchErrorMessage } from "../../../../src/shared/workbench-errors";
import { WorkbenchRemoteError } from "./remote-error";
export type { WorkbenchRemoteErrorMeta, WorkbenchRemoteFailureKind } from "./remote-error";
export { WorkbenchRemoteError } from "./remote-error";

const GENERIC_ERROR_MESSAGE = "The workbench request failed.";
const API_PREFIX = "/api/workbench/";
const EVENTS_ENDPOINT = "/api/workbench/events";

function invalidResponse(endpoint: string): WorkbenchRemoteError {
  return new WorkbenchRemoteError(null, GENERIC_ERROR_MESSAGE, { endpoint, failureKind: "invalid-response" });
}

function transportError(endpoint: string): WorkbenchRemoteError {
  return new WorkbenchRemoteError(null, GENERIC_ERROR_MESSAGE, { endpoint, failureKind: "rpc-transport" });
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
  if (response.ok && row.ok === true && Object.hasOwn(row, "value")) {
    const parsed = parseWorkbenchApiResult(method, row.value);
    if (parsed === null) throw invalidResponse(endpoint);
    return parsed;
  }
  if (row.ok === false) throw backendError(row.error, endpoint);
  throw invalidResponse(endpoint);
}

export type WorkbenchStateEvent =
  | { type: "state"; state: WorkbenchState }
  | { type: "ping" };

export type WorkbenchClientApi = WorkbenchApi & {
  stateEvents(signal: AbortSignal): AsyncIterable<WorkbenchStateEvent>;
};

async function eventStreamRequestError(response: Response): Promise<never> {
  try {
    const body = await response.json();
    if (body && typeof body === "object" && !Array.isArray(body) && (body as { ok?: unknown }).ok === false) {
      throw backendError((body as { error?: unknown }).error, EVENTS_ENDPOINT);
    }
  } catch (error) {
    if (error instanceof WorkbenchRemoteError) throw error;
  }
  throw invalidResponse(EVENTS_ENDPOINT);
}

async function* stateEvents(fetchImpl: typeof fetch, signal: AbortSignal): AsyncGenerator<WorkbenchStateEvent> {
  let response: Response;
  try {
    response = await fetchImpl(EVENTS_ENDPOINT, {
      method: "GET",
      credentials: "same-origin",
      signal,
      headers: { accept: "text/event-stream" },
    });
  } catch (error) {
    if (signal.aborted) return;
    throw transportError(EVENTS_ENDPOINT);
  }
  if (!response.ok) await eventStreamRequestError(response);
  if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
    await eventStreamRequestError(response);
  }
  try {
    for await (const frame of readWorkbenchEventFrames(response)) {
      if (signal.aborted) return;
      if (frame.event === "ping") {
        yield { type: "ping" };
      } else if (frame.event === "state") {
        const state = parseWorkbenchState(frame.data);
        if (!state) throw invalidResponse(EVENTS_ENDPOINT);
        yield { type: "state", state };
      } else if (frame.event === "error") {
        throw backendError(frame.data, EVENTS_ENDPOINT);
      } else {
        throw invalidResponse(EVENTS_ENDPOINT);
      }
    }
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof WorkbenchRemoteError) throw error;
    if (error instanceof Error && error.name === "WorkbenchEventsInvalid") throw invalidResponse(EVENTS_ENDPOINT);
    throw transportError(EVENTS_ENDPOINT);
  }
}

export function createHttpWorkbenchApi(fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)): WorkbenchClientApi {
  const api = {} as WorkbenchClientApi;
  for (const method of WORKBENCH_API_METHODS) {
    (api as Record<string, unknown>)[method] = (...args: readonly unknown[]) =>
      callHttp(method, args as never, fetchImpl);
  }
  api.stateEvents = (signal) => stateEvents(fetchImpl, signal);
  return api;
}
