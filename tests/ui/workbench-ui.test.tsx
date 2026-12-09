import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkbenchSpace, WorkbenchState } from "../../src/shared/workbench.ts";
import { WorkbenchView } from "../../packages/plugin/src/workbench/components.tsx";
import { WorkbenchController, pollDelayMs, type WorkbenchEnv } from "../../packages/plugin/src/workbench/store.ts";
import {
  authorizedViewSrc,
  isCleanLoopbackOrigin,
  isTrustedOrigin,
} from "../../packages/plugin/src/workbench/view-session.ts";
import { validateWorkbenchIcon } from "../../packages/plugin/src/workbench/icons.ts";
import {
  persistLooksSafe,
  readPersist,
  writePersist,
} from "../../packages/plugin/src/workbench/persistence.ts";
import { localizeError } from "../../packages/plugin/src/workbench/i18n.ts";
import type { WorkbenchClientApi } from "../../packages/plugin/src/workbench/http-api.ts";
import { controlledStateEvents, stateEventsFromState } from "../helpers/workbench-state-events.ts";
import "../support/static-assets";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function memoryStorage(): WorkbenchEnv["storage"] {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function space(partial: Partial<WorkbenchSpace> & Pick<WorkbenchSpace, "id">): WorkbenchSpace {
  return {
    displayName: partial.displayName ?? partial.id,
    isHost: false,
    hasWebApp: true,
    icon: "",
    status: "running",
    generation: 1,
    managed: true,
    dshVersion: null,
    startWithDesktop: false,
    ...partial,
  };
}

function minimalState(): WorkbenchState {
  return {
    protocolVersion: 2,
    serviceEpoch: "a".repeat(64),
    revision: "b".repeat(64),
    availability: "ready",
    role: "manager",
    managerId: "hub",
    owner: { kind: "web", since: "2026-12-08T00:00:00.000Z" },
    writable: true,
    mode: "verified-full",
    dshVersion: "0.2.2-rc.5",
    maintenance: false,
    reasons: [],
    spaces: [
      space({ id: "hub", displayName: "Hub", isHost: true, status: "running" }),
      space({ id: "alpha", displayName: "Alpha", status: "running" }),
      space({ id: "beta", displayName: "Beta", status: "stopped" }),
    ],
    jobs: [],
  };
}

test("view-session validates loopback origins and authorized entry paths", () => {
  const epoch = "a".repeat(64);
  assert.equal(isCleanLoopbackOrigin("http://127.0.0.1:4100"), true);
  assert.equal(isCleanLoopbackOrigin("http://[::1]:4100"), false);
  assert.equal(isCleanLoopbackOrigin("http://example.com:4100"), false);
  assert.equal(isCleanLoopbackOrigin("http://127.0.0.1:4100/path"), false);
  assert.equal(isTrustedOrigin("http://127.0.0.1:4100"), true);
  assert.equal(isTrustedOrigin("https://example.com"), false);
  const src = authorizedViewSrc({
    serviceEpoch: epoch,
    spaceId: "alpha",
    generation: 1,
    origin: "http://127.0.0.1:4101",
    entryOrigin: "http://127.0.0.1:4100",
    entryPath: "/_dsh_spaces/entry/token123",
    channel: "ch-1",
  });
  assert.equal(src, `http://127.0.0.1:4100/_dsh_spaces/entry/token123?epoch=${epoch}`);
});

test("icons, persistence, error localization, and poll backoff stay within bounds", () => {
  assert.deepEqual(validateWorkbenchIcon("code"), { ok: true, icon: "code" });
  assert.equal(validateWorkbenchIcon("javascript:alert(1)").ok, false);
  const storage = memoryStorage();
  const data = { selectedId: null, locale: "zh" as const, theme: "dark" as const };
  assert.equal(persistLooksSafe(JSON.stringify(data)), true);
  writePersist(storage, data);
  assert.equal(readPersist(storage).locale, "zh");
  assert.ok(localizeError("zh", { code: "workbench/unavailable" }).length > 0);
  assert.equal(pollDelayMs(true, false), 500);
  assert.equal(pollDelayMs(false, true), 4000);
});

test("WorkbenchController boots from state stream and WorkbenchView renders spaces", async () => {
  const initial = minimalState();
  const timerEnv = {
    setTimeout: (() => 0) as unknown as WorkbenchEnv["setTimeout"],
    clearTimeout: () => undefined,
  };
  const api: WorkbenchClientApi = {
    state: async () => initial,
    startupStatus: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    stateEvents: stateEventsFromState(async () => initial, timerEnv),
    detail: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    submit: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    job: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    cancel: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    view: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    preview: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    plugins: async () => [],
    runtimes: async () => [],
    backups: async () => [],
    product: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unsupported" });
    },
  };
  const controller = new WorkbenchController(api, {
    storage: memoryStorage(),
    disableAutoRestore: true,
    ...timerEnv,
  });
  controller.start();
  await flush();
  await flush();
  const ui = controller.getSnapshot();
  assert.equal(ui.boot, "ready");
  assert.equal(ui.state?.spaces.length, 3);
  const html = renderToStaticMarkup(<WorkbenchView ui={ui} controller={controller} />);
  assert.ok(html.includes("Alpha"));
  assert.ok(html.includes("Beta"));
  controller.stop();
});

test("a deleted open space returns to the list and does not reload a vanished detail", async () => {
  const initial = minimalState();
  const timerEnv = {
    setTimeout: (() => 0) as unknown as WorkbenchEnv["setTimeout"],
    clearTimeout: () => undefined,
  };
  const calls = { detail: 0, backups: 0, diagnostics: 0 };
  const events = controlledStateEvents();
  const api: WorkbenchClientApi = {
    state: async () => initial,
    startupStatus: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    stateEvents: events.stateEvents,
    detail: async (spaceId) => {
      if (spaceId === "beta") calls.detail += 1;
      return { space: space({ id: spaceId }), models: { status: "incomplete", routeNames: [], defaultModel: null, missingCredentials: [] }, plugins: [], diagnostics: [] } as never;
    },
    submit: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    job: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    cancel: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    view: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    preview: async () => {
      throw Object.assign(new Error("unused"), { code: "workbench/unavailable" });
    },
    plugins: async () => [],
    runtimes: async () => [],
    backups: async (spaceId) => {
      if (spaceId === "beta") calls.backups += 1;
      return [];
    },
    product: async (request) => {
      if (request.method === "diagnostics" && request.spaceId === "beta") calls.diagnostics += 1;
      if (request.method === "diagnostics") {
        return { method: "diagnostics", diagnostics: { lastError: null, logs: [], logError: null } } as never;
      }
      throw Object.assign(new Error("unused"), { code: "workbench/unsupported" });
    },
  };
  const controller = new WorkbenchController(api, {
    storage: memoryStorage(),
    disableAutoRestore: true,
    hidden: () => false,
    ...timerEnv,
  });
  controller.start();
  await flush();
  await flush();
  controller.openDetail("beta");
  await flush();
  assert.equal(controller.getSnapshot().detailSpaceId, "beta");
  calls.detail = 0;
  calls.backups = 0;
  calls.diagnostics = 0;
  const removed: WorkbenchState = {
    ...initial,
    spaces: initial.spaces.filter((item) => item.id !== "beta"),
    jobs: [{
      id: "job-delete-beta",
      requestId: "request-delete-beta",
      kind: "plan.execute",
      status: "succeeded",
      phase: "done",
      message: "",
      affectedSpaceIds: ["beta"],
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      canCancel: false,
      result: { spaceId: "beta" },
    }],
  };
  assert.equal(events.streams.length > 0, true);
  events.streams[0].push({ type: "state", state: initial });
  events.streams[0].push({ type: "state", state: removed });
  for (let index = 0; index < 10 && controller.getSnapshot().detailSpaceId !== null; index += 1) await flush();
  assert.equal(controller.getSnapshot().detailSpaceId, null);
  assert.deepEqual(calls, { detail: 0, backups: 0, diagnostics: 0 });
  controller.stop();
});
