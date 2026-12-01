import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import type { SupervisorEndpoint } from "../../src/adapters/node/home/supervisor-endpoint.ts";
import { WORKBENCH_API, WORKBENCH_API_METHODS } from "../../src/shared/workbench.ts";
import { createHttpWorkbenchApi, WorkbenchRemoteError } from "../../packages/plugin/src/workbench/http-api.ts";
import { WORKBENCH_API_CODECS } from "../../packages/plugin/src/host/workbench-api.ts";
import { createWorkbenchHttpClient, WORKBENCH_HTTP_METHODS } from "../../packages/plugin/src/host/workbench-http.ts";
import { workbenchStartupStatusSchema } from "../../packages/plugin/src/host/workbench-schemas.ts";
import { TYPERT } from "../../packages/plugin/src/typert.host.ts";
import { TYPERT_REMOTE } from "../../packages/plugin/src/typert.remote-client.ts";
import type { WorkbenchStartupStatus } from "../../packages/plugin/src/types.ts";

const EPOCH = "ab".repeat(32);
const ORIGIN = "http://127.0.0.1:9";
const BEARER = "B".repeat(32);

const endpoint: SupervisorEndpoint = {
  origin: ORIGIN,
  bearer: BEARER,
  protocolVersion: 2,
  homeId: EPOCH,
  serviceEpoch: EPOCH,
};

const preparing: WorkbenchStartupStatus = {
  serviceEpoch: "",
  managerId: null,
  phase: "preparing",
  reasons: [],
  failure: null,
};

const failed: WorkbenchStartupStatus = {
  serviceEpoch: EPOCH,
  managerId: "spaces-hub",
  phase: "failed",
  reasons: ["PRIMARY_START_FAILURE", "Cleanup: SECOND_STOP_FAILURE"],
  failure: {
    stage: "start",
    primaryReason: "PRIMARY_START_FAILURE",
    cleanupReason: "SECOND_STOP_FAILURE",
    instanceRetained: true,
  },
};

test("startupStatus is a readonly canonical method", () => {
  assert.equal("optional" in WORKBENCH_API.startupStatus, false);
  assert.equal(WORKBENCH_API.startupStatus.args.length, 0);
  const methods = WORKBENCH_API_METHODS as readonly string[];
  assert.equal(methods[methods.indexOf("state") + 1], "startupStatus");
  assert.deepEqual(WORKBENCH_HTTP_METHODS, WORKBENCH_API_METHODS);
  assert.deepEqual(WORKBENCH_API_CODECS.startupStatus.params, {});
  assert.equal(
    WORKBENCH_API_CODECS.startupStatus.result.typeSymbol,
    "dsh-spaces/types#WorkbenchStartupStatus",
  );
  const names = TYPERT.invocations.map((row) => `${row.namespace}/${row.method}`);
  assert.equal(names.some((name) => name.startsWith("workbench/")), false);
  assert.equal(names.includes("workbenchGuide/bootstrap"), true);
  const observe = TYPERT.invocations.find((row) => row.namespace === "workbenchGuide" && row.method === "observePresentation");
  assert.ok(observe);
  assert.equal(observe.mode, "stream");
  assert.deepEqual(observe.cancellation, { parameter: "signal" });
  assert.deepEqual(observe.parameters, []);
  const remoteObserve = TYPERT_REMOTE.descriptors.find((row) => row.namespace === "workbenchGuide" && row.method === "observePresentation");
  assert.ok(remoteObserve);
  assert.equal(remoteObserve.mode, "stream");
  assert.deepEqual(remoteObserve.cancellation, { parameter: "signal" });
  const snapshot = TYPERT.invocations.find((row) => row.namespace === "workbenchGuide" && row.method === "presentationSnapshot");
  assert.ok(snapshot);
  assert.equal(snapshot.mode, undefined);
  assert.equal(snapshot.cancellation, undefined);
});

test("startup status codec accepts published bounds and rejects extras", () => {
  assert.deepEqual(workbenchStartupStatusSchema.parse(preparing), preparing);
  assert.deepEqual(workbenchStartupStatusSchema.parse(failed), failed);
  const rejected = [
    { ...failed, paths: ["C:/secret"] },
    { ...failed, cause: { message: "raw" } },
    { ...failed, failure: { ...failed.failure, cause: new Error("raw") } },
    { ...failed, failure: { ...failed.failure, stage: "s".repeat(65) } },
    { ...failed, failure: { ...failed.failure, primaryReason: "p".repeat(221) } },
    { ...failed, failure: { ...failed.failure, cleanupReason: "c".repeat(221) } },
    { ...failed, phase: "crashed" },
    { ...failed, managerId: "../web" },
    { ...failed, serviceEpoch: "abc" },
    { ...failed, reasons: ["x".repeat(501)] },
    { ...failed, reasons: Array.from({ length: 33 }, (_unused, index) => `reason-${index}`) },
    { serviceEpoch: "", managerId: null, phase: "preparing", reasons: [] },
  ];
  for (const value of rejected) {
    assert.equal(workbenchStartupStatusSchema.safeParse(value).success, false, JSON.stringify(value));
  }
});

test("host client calls startupStatus with no arguments", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const api = createWorkbenchHttpClient({
    endpoint,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ ok: true, value: preparing }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.deepEqual(await api.startupStatus(), preparing);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${ORIGIN}/api/workbench/startupStatus`);
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal(calls[0]?.init.body, "{}");
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${BEARER}`);
});

test("host client rejects a startup status that carries a raw field", async () => {
  const api = createWorkbenchHttpClient({
    endpoint,
    fetch: async () => new Response(JSON.stringify({ ok: true, value: { ...failed, paths: ["C:/secret"] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  });
  await assert.rejects(
    () => api.startupStatus(),
    (error: unknown) => error instanceof RemoteError && error.code === "workbench/unavailable",
  );
});

test("standalone HTTP API calls startupStatus with an empty payload", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const remote = createHttpWorkbenchApi(async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Response.json({ ok: true, value: failed });
  });
  assert.deepEqual(await remote.startupStatus(), failed);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "/api/workbench/startupStatus");
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal(calls[0]?.init.credentials, "same-origin");
  assert.equal(calls[0]?.init.body, "{}");
});

test("standalone HTTP API maps success, backend failure, transport failure, and invalid responses", async () => {
  const ok = createHttpWorkbenchApi(async () => Response.json({ ok: true, value: failed }));
  assert.deepEqual(await ok.startupStatus(), failed);

  const backend = createHttpWorkbenchApi(async () => Response.json({
    ok: false,
    error: { code: "workbench/forbidden", message: "secret details" },
  }));
  await assert.rejects(() => backend.startupStatus(), (error: unknown) => {
    assert.ok(error instanceof WorkbenchRemoteError);
    assert.equal(error.failureKind, "backend-error");
    assert.equal(error.code, "workbench/forbidden");
    assert.equal(error.message, "secret details");
    return true;
  });

  const transport = createHttpWorkbenchApi(async () => { throw new Error("socket secret"); });
  await assert.rejects(() => transport.startupStatus(), (error: unknown) => {
    assert.ok(error instanceof WorkbenchRemoteError);
    assert.equal(error.failureKind, "rpc-transport");
    assert.equal(error.code, null);
    assert.equal(error.message, "The workbench request failed.");
    return true;
  });

  const invalid = createHttpWorkbenchApi(async () => Response.json({ ok: true }));
  await assert.rejects(() => invalid.startupStatus(), (error: unknown) => {
    assert.ok(error instanceof WorkbenchRemoteError);
    assert.equal(error.failureKind, "invalid-response");
    return true;
  });
});


function eventsResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    ...init,
    headers: { "content-type": "text/event-stream; charset=utf-8", ...(init.headers as Record<string, string> | undefined) },
  });
}

test("standalone stateEvents opens the SSE endpoint and yields state and ping frames", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const state = { protocolVersion: 2, serviceEpoch: EPOCH, marker: "state" };
  const remote = createHttpWorkbenchApi(async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return eventsResponse([
      "event: state",
      "data: " + JSON.stringify(state),
      "",
      "event: ping",
      "data: {}",
      "",
      "",
    ].join(String.fromCharCode(10)));
  });
  const items = [];
  for await (const item of remote.stateEvents(new AbortController().signal)) items.push(item);
  assert.deepEqual(items, [{ type: "state", state }, { type: "ping" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "/api/workbench/events");
  assert.equal(calls[0]?.init.method, "GET");
  assert.equal(calls[0]?.init.credentials, "same-origin");
  assert.equal((calls[0]?.init.headers as Record<string, string>).accept, "text/event-stream");
});

test("standalone stateEvents maps backend, error-event, transport, and malformed responses", async () => {
  const backend = createHttpWorkbenchApi(async () => Response.json({
    ok: false,
    error: { code: "workbench/unavailable", message: "backend unavailable" },
  }, { status: 503 }));
  await assert.rejects(async () => {
    for await (const item of backend.stateEvents(new AbortController().signal)) void item;
  }, (error: unknown) => {
    assert.ok(error instanceof WorkbenchRemoteError);
    assert.equal(error.failureKind, "backend-error");
    assert.equal(error.code, "workbench/unavailable");
    assert.equal(error.message, "backend unavailable");
    assert.equal(error.endpoint, "/api/workbench/events");
    return true;
  });

  const eventFailure = createHttpWorkbenchApi(async () => eventsResponse([
    "event: error",
    "data: " + JSON.stringify({ code: "workbench/forbidden", message: "event forbidden" }),
    "",
    "",
  ].join(String.fromCharCode(10))));
  await assert.rejects(async () => {
    for await (const item of eventFailure.stateEvents(new AbortController().signal)) void item;
  }, (error: unknown) => {
    assert.ok(error instanceof WorkbenchRemoteError);
    assert.equal(error.failureKind, "backend-error");
    assert.equal(error.code, "workbench/forbidden");
    assert.equal(error.message, "event forbidden");
    return true;
  });

  const transport = createHttpWorkbenchApi(async () => { throw new Error("socket secret"); });
  await assert.rejects(async () => {
    for await (const item of transport.stateEvents(new AbortController().signal)) void item;
  }, (error: unknown) => {
    assert.ok(error instanceof WorkbenchRemoteError);
    assert.equal(error.failureKind, "rpc-transport");
    assert.equal(error.code, null);
    assert.equal(error.message, "The workbench request failed.");
    return true;
  });

  for (const response of [
    eventsResponse(["event: state", "data: {broken", "", ""].join(String.fromCharCode(10))),
    new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
  ]) {
    const invalid = createHttpWorkbenchApi(async () => response.clone());
    await assert.rejects(async () => {
      for await (const item of invalid.stateEvents(new AbortController().signal)) void item;
    }, (error: unknown) => {
      assert.ok(error instanceof WorkbenchRemoteError);
      assert.equal(error.failureKind, "invalid-response");
      assert.equal(error.code, null);
      return true;
    });
  }
});


function hostV2State(epoch: string) {
  return {
    protocolVersion: 2 as const,
    serviceEpoch: epoch,
    revision: "cd".repeat(32),
    availability: "ready" as const,
    role: "manager" as const,
    managerId: "spaces-hub",
    owner: { kind: "web" as const, since: "2026-11-01T00:00:00.000Z" },
    writable: true,
    mode: "verified-full" as const,
    dshVersion: "0.2.0-rc.2",
    maintenance: false,
    reasons: [],
    spaces: [{
      id: "spaces-hub",
      displayName: "Manager",
      isHost: true,
      hasWebApp: true,
      icon: "",
      status: "running" as const,
      generation: 1,
      managed: true,
      dshVersion: null,
      startWithDesktop: false,
    }],
    jobs: [],
  };
}

test("host stateEvents uses the bearer SSE endpoint and validates state frames", async () => {
  const state = hostV2State(EPOCH);
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const api = createWorkbenchHttpClient({
    endpoint,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return eventsResponse([
        "event: state",
        "data: " + JSON.stringify(state),
        "",
        "event: ping",
        "data: {}",
        "",
        "",
      ].join(String.fromCharCode(10)));
    },
  });
  const items = [];
  for await (const item of api.stateEvents(new AbortController().signal)) items.push(item);
  assert.deepEqual(items, [{ type: "state", state }, { type: "ping" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${ORIGIN}/api/workbench/events`);
  assert.equal(calls[0]?.init.method, "GET");
  assert.equal(calls[0]?.init.redirect, "error");
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${BEARER}`);
  assert.equal(headers.accept, "text/event-stream");
  assert.equal(headers.origin, ORIGIN);
});

test("host stateEvents maps schema-invalid, error-event, non-200 and malformed frames", async () => {
  const invalidState = createWorkbenchHttpClient({
    endpoint,
    fetch: async () => eventsResponse([
      "event: state",
      "data: " + JSON.stringify({ ...hostV2State(EPOCH), extra: true }),
      "",
      "",
    ].join(String.fromCharCode(10))),
  });
  await assert.rejects(async () => {
    for await (const item of invalidState.stateEvents(new AbortController().signal)) void item;
  }, (error: unknown) => error instanceof RemoteError && error.code === "workbench/unavailable" && /expected result/.test(error.message));

  const eventFailure = createWorkbenchHttpClient({
    endpoint,
    fetch: async () => eventsResponse([
      "event: error",
      "data: " + JSON.stringify({ code: "workbench/forbidden", message: "event forbidden" }),
      "",
      "",
    ].join(String.fromCharCode(10))),
  });
  await assert.rejects(async () => {
    for await (const item of eventFailure.stateEvents(new AbortController().signal)) void item;
  }, (error: unknown) => error instanceof RemoteError && error.code === "workbench/forbidden" && error.message === "event forbidden");

  const nonOk = createWorkbenchHttpClient({
    endpoint,
    fetch: async () => Response.json({ ok: false, error: { code: "workbench/unavailable", message: "stream unavailable" } }, { status: 503 }),
  });
  await assert.rejects(async () => {
    for await (const item of nonOk.stateEvents(new AbortController().signal)) void item;
  }, (error: unknown) => error instanceof RemoteError && error.code === "workbench/unavailable" && error.message === "stream unavailable");

  const malformed = createWorkbenchHttpClient({
    endpoint,
    fetch: async () => eventsResponse(["event: state", "data: {broken", "", ""].join(String.fromCharCode(10))),
  });
  await assert.rejects(async () => {
    for await (const item of malformed.stateEvents(new AbortController().signal)) void item;
  }, (error: unknown) => error instanceof RemoteError && error.code === "workbench/unavailable");
});

test("host stateEvents ends quietly when its own signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const api = createWorkbenchHttpClient({
    endpoint,
    fetch: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); },
  });
  const items = [];
  for await (const item of api.stateEvents(controller.signal)) items.push(item);
  assert.deepEqual(items, []);
});
