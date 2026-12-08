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
import { stateEventsFromState } from "../helpers/workbench-state-events.ts";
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
