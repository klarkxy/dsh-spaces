import assert from "node:assert/strict";
import { test } from "node:test";
import { createHttpWorkbenchApi, WorkbenchRemoteError } from "../../packages/plugin/src/workbench/http-api.ts";
import {
  workbenchSpaceDetailSchema,
  workbenchStartupStatusSchema,
  workbenchStateSchema,
} from "../../packages/plugin/src/host/workbench-schemas.ts";
import { parseWorkbenchApiResult, parseWorkbenchState } from "../../src/shared/workbench-contract.ts";
import type { WorkbenchState } from "../../src/shared/workbench.ts";

const EPOCH = "a".repeat(64);
const REVISION = "b".repeat(64);

function validState(): WorkbenchState {
  return {
    protocolVersion: 2,
    serviceEpoch: EPOCH,
    revision: REVISION,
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

function validDetail() {
  return {
    space: {
      id: "alpha",
      displayName: "Alpha",
      isHost: false,
      hasWebApp: true,
      status: "stopped" as const,
    },
    models: {
      status: "configured" as const,
      routeNames: ["default"],
      defaultModel: "deepseek-chat",
      missingCredentials: [],
    },
    plugins: [{ name: "@deepseek-ai/dsh-spaces", version: "0.2.2" }],
    diagnostics: [],
  };
}

function validStartupStatus() {
  return {
    serviceEpoch: EPOCH,
    managerId: "web",
    phase: "ready" as const,
    reasons: [],
    failure: null,
  };
}

function validJob() {
  return {
    id: "job-1",
    requestId: "req-1",
    kind: "space.start",
    status: "running" as const,
    phase: "starting",
    message: "Starting space",
    affectedSpaceIds: ["alpha"],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:01.000Z",
    canCancel: true,
  };
}

function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function assertInvalidResponse(endpoint: string) {
  return (error: unknown): boolean =>
    error instanceof WorkbenchRemoteError
    && error.failureKind === "invalid-response"
    && error.endpoint === endpoint
    && error.code === null;
}

test("browser SSE client and host schema agree on valid WorkbenchState and ping frames", async () => {
  const fixture = validState();
  assert.ok(workbenchStateSchema.safeParse(fixture).success);
  assert.ok(parseWorkbenchState(fixture));
  const fullPayload = `event: ping\ndata: {}\n\nevent: state\ndata: ${JSON.stringify(fixture)}\n\n`;
  const splitIndex = Math.floor(fullPayload.length / 2);
  const api = createHttpWorkbenchApi(async () =>
    sseResponse([fullPayload.slice(0, splitIndex), fullPayload.slice(splitIndex)]),
  );
  const received = [];
  for await (const ev of api.stateEvents(new AbortController().signal)) {
    received.push(ev);
  }
  assert.equal(received.length, 2);
  assert.equal(received[0]?.type, "ping");
  assert.equal(received[1]?.type, "state");
  if (received[1]?.type === "state") {
    assert.equal(received[1].state.serviceEpoch, fixture.serviceEpoch);
  }
});

test("browser SSE client rejects missing-field state frames, unknown events, and truncated EOF", async () => {
  assert.equal(workbenchStateSchema.safeParse({}).success, false);
  assert.equal(parseWorkbenchState({}), null);

  const emptyStateApi = createHttpWorkbenchApi(async () => sseResponse(["event: state\ndata: {}\n\n"]));
  await assert.rejects(
    async () => {
      for await (const _ev of emptyStateApi.stateEvents(new AbortController().signal)) {
        assert.fail("must not yield invalid state frame");
      }
    },
    assertInvalidResponse("/api/workbench/events"),
  );

  const unknownEventApi = createHttpWorkbenchApi(async () => sseResponse(["event: bogus\ndata: {}\n\n"]));
  await assert.rejects(
    async () => {
      for await (const _ev of unknownEventApi.stateEvents(new AbortController().signal)) {
        assert.fail("must not yield unknown SSE event");
      }
    },
    assertInvalidResponse("/api/workbench/events"),
  );

  const truncatedApi = createHttpWorkbenchApi(async () => sseResponse(["event: state\ndata: {\"partial\":true"]));
  await assert.rejects(
    async () => {
      for await (const _ev of truncatedApi.stateEvents(new AbortController().signal)) {
        assert.fail("must not silently finish on truncated SSE frame");
      }
    },
    assertInvalidResponse("/api/workbench/events"),
  );
});

test("parseWorkbenchState rejects malformed epochs, negative counters, and shallow jobs", () => {
  const base = validState();
  assert.equal(parseWorkbenchState({ ...base, serviceEpoch: "" }), null);
  assert.equal(parseWorkbenchState({ ...base, spaces: [{ ...base.spaces[0], generation: -1 }] }), null);
  assert.equal(
    parseWorkbenchState({
      ...base,
      autoResume: { active: true, total: -1, completed: 0, failedSpaceIds: [] },
    }),
    null,
  );
  assert.equal(
    parseWorkbenchState({
      ...base,
      jobs: [{ id: "j1", kind: "space.start", status: "running", createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" }],
    }),
    null,
  );
  assert.ok(parseWorkbenchState({ ...base, jobs: [validJob()] }));
});

test("browser POST client validates detail, startupStatus, job, backups, and non-2xx envelopes", async () => {
  const detailFixture = validDetail();
  assert.ok(workbenchSpaceDetailSchema.safeParse(detailFixture).success);
  assert.ok(parseWorkbenchApiResult("detail", detailFixture));
  assert.equal(parseWorkbenchApiResult("detail", { id: "alpha" }), null);

  const startupFixture = validStartupStatus();
  assert.ok(workbenchStartupStatusSchema.safeParse(startupFixture).success);
  assert.ok(parseWorkbenchApiResult("startupStatus", startupFixture));
  assert.equal(parseWorkbenchApiResult("startupStatus", { phase: "ready" }), null);

  const detailApi = createHttpWorkbenchApi(async () => jsonResponse({ ok: true, value: detailFixture }));
  const detail = await detailApi.detail("alpha");
  assert.equal(detail.space.id, "alpha");

  const non2xxOkApi = createHttpWorkbenchApi(async () => jsonResponse({ ok: true, value: validState() }, 502));
  await assert.rejects(() => non2xxOkApi.state(), assertInvalidResponse("/api/workbench/state"));

  const badStateApi = createHttpWorkbenchApi(async () => jsonResponse({ ok: true, value: {} }));
  await assert.rejects(() => badStateApi.state(), assertInvalidResponse("/api/workbench/state"));

  const badBackupsApi = createHttpWorkbenchApi(async () => jsonResponse({ ok: true, value: "not-an-array" }));
  await assert.rejects(() => badBackupsApi.backups("alpha"), assertInvalidResponse("/api/workbench/backups"));
});
