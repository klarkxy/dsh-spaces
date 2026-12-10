import assert from "node:assert/strict";
import { test } from "node:test";
import { createHttpWorkbenchApi, WorkbenchRemoteError } from "../../packages/plugin/src/workbench/http-api.ts";
import { workbenchStateSchema } from "../../packages/plugin/src/host/workbench-schemas.ts";
import { parseWorkbenchState } from "../../src/shared/workbench-contract.ts";
import type { WorkbenchState } from "../../src/shared/workbench.ts";

function validState(): WorkbenchState {
  return {
    protocolVersion: 2,
    serviceEpoch: "a".repeat(64),
    revision: "b".repeat(64),
    availability: "ready",
    role: "manager",
    managerId: "web",
    owner: { kind: "web", since: "2026-12-10T00:00:00.000Z" },
    writable: true,
    mode: "verified-full",
    dshVersion: "0.2.2-rc.5",
    maintenance: false,
    reasons: [],
    spaces: [
      {
        id: "web",
        displayName: "Spaces",
        isHost: true,
        hasWebApp: true,
        icon: "",
        startWithDesktop: false,
        status: "running",
        generation: 1,
        managed: true,
        dshVersion: null,
      },
    ],
    jobs: [],
  };
}

function sseResponse(payload: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("browser SSE client and host schema agree on valid WorkbenchState frames", async () => {
  const fixture = validState();
  assert.ok(workbenchStateSchema.safeParse(fixture).success);
  assert.ok(parseWorkbenchState(fixture));
  const api = createHttpWorkbenchApi(async () => sseResponse(`event: state\ndata: ${JSON.stringify(fixture)}\n\n`));
  const received = [];
  for await (const ev of api.stateEvents(new AbortController().signal)) {
    received.push(ev);
  }
  assert.equal(received.length, 1);
  assert.equal(received[0]?.type, "state");
  if (received[0]?.type === "state") {
    assert.equal(received[0].state.serviceEpoch, fixture.serviceEpoch);
  }
});

test("browser SSE client rejects missing-field state frames identically to host schema", async () => {
  assert.equal(workbenchStateSchema.safeParse({}).success, false);
  assert.equal(parseWorkbenchState({}), null);
  const api = createHttpWorkbenchApi(async () => sseResponse("event: state\ndata: {}\n\n"));
  await assert.rejects(
    async () => {
      for await (const _ev of api.stateEvents(new AbortController().signal)) {
        assert.fail("must not yield invalid state frame");
      }
    },
    (error: unknown) =>
      error instanceof WorkbenchRemoteError && error.meta.failureKind === "invalid-response",
  );
});

test("browser SSE client rejects unknown event types as invalid-response", async () => {
  const api = createHttpWorkbenchApi(async () => sseResponse("event: bogus\ndata: {}\n\n"));
  await assert.rejects(
    async () => {
      for await (const _ev of api.stateEvents(new AbortController().signal)) {
        assert.fail("must not yield unknown SSE event");
      }
    },
    (error: unknown) =>
      error instanceof WorkbenchRemoteError && error.meta.failureKind === "invalid-response",
  );
});

test("browser POST client rejects malformed state and backups payloads as invalid-response", async () => {
  const badStateApi = createHttpWorkbenchApi(async () =>
    new Response(JSON.stringify({ ok: true, value: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await assert.rejects(
    () => badStateApi.state(),
    (error: unknown) =>
      error instanceof WorkbenchRemoteError && error.meta.failureKind === "invalid-response",
  );

  const badBackupsApi = createHttpWorkbenchApi(async () =>
    new Response(JSON.stringify({ ok: true, value: "not-an-array" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await assert.rejects(
    () => badBackupsApi.backups("alpha"),
    (error: unknown) =>
      error instanceof WorkbenchRemoteError && error.meta.failureKind === "invalid-response",
  );
});
