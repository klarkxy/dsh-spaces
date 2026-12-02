import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createRequire } from "node:module";
import * as esbuild from "esbuild";
import type { Page } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const playwrightRoot = process.env.DSH_TEST_PLAYWRIGHT || join(root, "node_modules/playwright");
const EPOCH = "ab".repeat(32);
const REVISION = "cd".repeat(32);
const CHANNEL = "ef".repeat(16);

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("no address"));
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done, fail) => { server.closeAllConnections(); server.close(error => error ? fail(error) : done()); }),
      });
    });
  });
}

function workbenchState() {
  return {
    protocolVersion: 2,
    serviceEpoch: EPOCH,
    revision: REVISION,
    availability: "ready",
    role: "manager",
    managerId: "spaces-hub",
    owner: { kind: "web", since: "2026-11-28T00:00:00.000Z" },
    writable: true,
    mode: "verified-full",
    dshVersion: "0.2.0-rc.2",
    maintenance: false,
    reasons: [],
    spaces: [{
      id: "spaces-hub",
      displayName: "Spaces",
      isHost: true,
      hasWebApp: true,
      icon: "",
      status: "running",
      generation: 1,
      managed: true,
      attention: "unknown",
      working: "unknown",
      dshVersion: null,
      startWithDesktop: false,
    }],
    jobs: [],
  };
}

let fixtureStateMode: "ready" | "unavailable" | "error" = "ready";

function apiBody(method: string): unknown {
  if (method === "state") {
    if (fixtureStateMode === "error") throw new Error("controlled state read failure");
    const state = workbenchState();
    if (fixtureStateMode === "unavailable") {
      state.availability = "unavailable";
      state.spaces[0]!.status = "stopped";
    }
    return state;
  }
  if (method === "startupStatus") {
    if (fixtureStateMode !== "ready") return { serviceEpoch: EPOCH, managerId: "spaces-hub", phase: "failed", reasons: ["A compatible DSH CLI is required before the workbench can start."], failure: { stage: "cli", primaryReason: "A compatible DSH CLI is required before the workbench can start.", instanceRetained: false } };
    return { serviceEpoch: EPOCH, managerId: "spaces-hub", phase: "ready", reasons: [], failure: null };
  }
  if (method === "product") return {
    method: "settings",
    settings: { portStart: 3100, portEnd: 3199, packageSource: "official", catalogUrl: "", restoreRunningSpacesOnLaunch: true },
    clientDefaults: { locale: "zh", theme: "system" },
    observation: { serviceEpoch: EPOCH, expectedRevision: REVISION },
  };
  throw new Error(`unsupported fixture method ${method}`);
}

test("DOM: standalone workbench renders, posts ready, and reposts it after a matching ping", { timeout: 120_000 }, async (t) => {
  const bundled = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [join(root, "packages/plugin/src/workbench/standalone.tsx")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
  });
  const appJs = bundled.outputFiles[0]?.text ?? "";
  assert.ok(appJs.length > 1000);
  let origin = "";
  const apiMethods: string[] = [];
  const server = await listen((req, res) => {
    const url = new URL(req.url ?? "/", origin || "http://127.0.0.1");
    if (url.pathname === "/app.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(appJs);
      return;
    }
    if (url.pathname === "/api/workbench/events") {
      if (fixtureStateMode === "error") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" });
        res.end(["event: error", "data: " + JSON.stringify({ code: "workbench/failed", message: "controlled state read failure" }), "", ""].join(String.fromCharCode(10)));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" });
      res.write(["event: state", "data: " + JSON.stringify(apiBody("state")), "", ""].join(String.fromCharCode(10)));
      req.on("close", () => res.end());
      return;
    }
    if (url.pathname.startsWith("/api/workbench/")) {
      const method = url.pathname.slice("/api/workbench/".length);
      apiMethods.push(method);
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        try {
          const value = apiBody(method);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, value }));
        } catch {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: { code: "workbench/failed", message: "fixture does not implement this method" } }));
        }
      });
      return;
    }
    if (url.pathname === "/workbench") {
      const generation = Number(url.searchParams.get("generation") ?? "1");
      const channel = url.searchParams.get("channel") ?? CHANNEL;
      const serviceEpoch = url.searchParams.get("epoch") ?? EPOCH;
      const hiddenShim = url.searchParams.get("hidden") === "1"
        ? `<script>Object.defineProperty(document,"hidden",{configurable:true,get:()=>true});Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"hidden"});</script>`
        : "";
      const surface = { parentOrigin: origin, serviceEpoch, spaceId: "spaces-hub", generation, channel };
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}body{overflow:hidden}#root{min-height:0}</style>${hiddenShim}<script type="application/json" id="dsh-spaces-workbench-config">${JSON.stringify({ surface, contained: true, native: false, system: url.searchParams.get("system") === "1" }).replaceAll("<", "\u003c")}</script><script src="/app.js" defer></script></head><body><div id="root"></div></body></html>`);
      return;
    }
    if (url.pathname === "/direct") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><style>html,body,#root{height:100%;margin:0}body{overflow:hidden}#root{min-height:0}</style><script type="application/json" id="dsh-spaces-workbench-config">${JSON.stringify({ surface: null, contained: false, native: false }).replaceAll("<", "<")}</script><script src="/app.js" defer></script></head><body><div id="root"></div></body></html>`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body><script>window.__READY_MESSAGES=[];window.__SURFACE_MESSAGES=[];window.addEventListener("message",event=>{if(event.data&&event.data.source==="dsh-spaces-view")window.__READY_MESSAGES.push(event.data);if(event.data&&event.data.source==="dsh-spaces-surface")window.__SURFACE_MESSAGES.push(event.data)});</script><iframe id="workbench" src="/workbench" style="width:1280px;height:800px;border:0"></iframe></body></html>`);
  });
  origin = server.url;
  t.after(() => server.close());
  const require = createRequire(join(playwrightRoot, "index.js"));
  const { chromium } = require("playwright") as { chromium: { launch: (opts?: { headless?: boolean; channel?: string; executablePath?: string }) => Promise<{ close: () => Promise<void>; newPage: (options?: { locale?: string }) => Promise<Page> }> } };
  const browser = await (process.env.DSH_TEST_CHROMIUM
    ? chromium.launch({ headless: true, executablePath: process.env.DSH_TEST_CHROMIUM })
    : chromium.launch({ headless: true, channel: "chrome" }).catch(() => chromium.launch({ headless: true })));
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN" });
  await page.goto(server.url, { waitUntil: "load" });
  const frame = page.frameLocator("#workbench");
  await frame.locator("#root > *").first().waitFor({ state: "attached", timeout: 20_000 });
  const workbench = frame.locator(".dsh-workbench");
  await workbench.waitFor({ state: "visible", timeout: 20_000 });
  const box = await workbench.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, JSON.stringify(box));
  await frame.getByRole("button", { name: "新建空间", exact: true }).waitFor({ state: "visible", timeout: 20_000 });
  await frame.getByRole("button", { name: "设置", exact: true }).waitFor({ state: "visible", timeout: 20_000 });
  mkdirSync(join(root, ".sandbox"), { recursive: true });
  await page.screenshot({ path: join(root, ".sandbox", "workbench-standalone-dom.png"), fullPage: true });
  await page.waitForFunction(() => (window as unknown as { __READY_MESSAGES: unknown[] }).__READY_MESSAGES.length === 1);
  const expected = { source: "dsh-spaces-view", serviceEpoch: EPOCH, spaceId: "spaces-hub", generation: 1, channel: CHANNEL, state: "ready" };
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __READY_MESSAGES: unknown[] }).__READY_MESSAGES), [expected]);
  await page.evaluate((message) => {
    const target = document.querySelector<HTMLIFrameElement>("#workbench")?.contentWindow;
    target?.postMessage(message, location.origin);
  }, { source: "dsh-spaces-view-parent", type: "ping", serviceEpoch: EPOCH, spaceId: "spaces-hub", generation: 1, channel: CHANNEL });
  await page.waitForFunction(() => (window as unknown as { __READY_MESSAGES: unknown[] }).__READY_MESSAGES.length === 2);
  await page.evaluate((message) => {
    const target = document.querySelector<HTMLIFrameElement>("#workbench")?.contentWindow;
    target?.postMessage(message, location.origin);
  }, { source: "dsh-spaces-view-parent", type: "ping", serviceEpoch: EPOCH, spaceId: "forged", generation: 1, channel: CHANNEL });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(await page.evaluate(() => (window as unknown as { __READY_MESSAGES: unknown[] }).__READY_MESSAGES.length), 2);

  const mismatchedChannel = "12".repeat(16);
  await page.evaluate(([channel]) => {
    const iframe = document.createElement("iframe");
    iframe.id = "bad-generation";
    iframe.src = `/workbench?generation=2&channel=${channel}`;
    iframe.style.cssText = "width:1280px;height:800px;border:0";
    document.body.appendChild(iframe);
  }, [mismatchedChannel]);
  const mismatchedFrame = page.frameLocator("#bad-generation");
  const mismatchedWorkbench = mismatchedFrame.locator(".dsh-workbench");
  await mismatchedWorkbench.waitFor({ state: "visible", timeout: 20_000 });
  const mismatchedBox = await mismatchedWorkbench.boundingBox();
  assert.ok(mismatchedBox && mismatchedBox.width > 0 && mismatchedBox.height > 0, JSON.stringify(mismatchedBox));
  await page.evaluate(([channel]) => {
    document.querySelector<HTMLIFrameElement>("#bad-generation")?.contentWindow?.postMessage({
      source: "dsh-spaces-view-parent", type: "ping", serviceEpoch: "ab".repeat(32), spaceId: "spaces-hub", generation: 2, channel,
    }, location.origin);
  }, [mismatchedChannel]);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(await page.evaluate((channel) =>
    (window as unknown as { __READY_MESSAGES: Array<{ channel?: string }> }).__READY_MESSAGES.some(message => message.channel === channel),
  mismatchedChannel), false);

  const mismatchedEpochChannel = "56".repeat(16);
  const mismatchedEpoch = "cd".repeat(32);
  await page.evaluate(([channel, epoch]) => {
    const iframe = document.createElement("iframe");
    iframe.id = "bad-epoch";
    iframe.src = `/workbench?epoch=${epoch}&channel=${channel}`;
    iframe.style.cssText = "width:1280px;height:800px;border:0";
    document.body.appendChild(iframe);
  }, [mismatchedEpochChannel, mismatchedEpoch]);
  const mismatchedEpochFrame = page.frameLocator("#bad-epoch");
  const mismatchedEpochWorkbench = mismatchedEpochFrame.locator(".dsh-workbench");
  await mismatchedEpochWorkbench.waitFor({ state: "visible", timeout: 20_000 });
  const mismatchedEpochBox = await mismatchedEpochWorkbench.boundingBox();
  assert.ok(mismatchedEpochBox && mismatchedEpochBox.width > 0 && mismatchedEpochBox.height > 0, JSON.stringify(mismatchedEpochBox));
  await page.evaluate(([channel, epoch]) => {
    document.querySelector<HTMLIFrameElement>("#bad-epoch")?.contentWindow?.postMessage({
      source: "dsh-spaces-view-parent", type: "ping", serviceEpoch: epoch, spaceId: "spaces-hub", generation: 1, channel,
    }, location.origin);
  }, [mismatchedEpochChannel, mismatchedEpoch]);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(await page.evaluate((channel) =>
    (window as unknown as { __READY_MESSAGES: Array<{ channel?: string }> }).__READY_MESSAGES.some(message => message.channel === channel),
  mismatchedEpochChannel), false);

  const systemChannel = "78".repeat(16);
  await page.evaluate(([channel]) => {
    const iframe = document.createElement("iframe");
    iframe.id = "system-surface";
    iframe.src = `/workbench?system=1&channel=${channel}`;
    iframe.style.cssText = "width:1280px;height:800px;border:0";
    document.body.appendChild(iframe);
  }, [systemChannel]);
  const systemFrame = page.frameLocator("#system-surface");
  await systemFrame.locator(".dsh-workbench[data-native-surface='true']").waitFor({ state: "visible", timeout: 20_000 });
  await page.evaluate(([channel]) => {
    document.querySelector<HTMLIFrameElement>("#system-surface")?.contentWindow?.postMessage({
      source: "dsh-spaces-surface-parent", type: "select", requestId: 1, target: "@settings",
      serviceEpoch: "ab".repeat(32), spaceId: "spaces-hub", generation: 1, channel,
    }, location.origin);
  }, [systemChannel]);
  await systemFrame.locator(".dsh-wb-settings-page").waitFor({ state: "visible", timeout: 20_000 });
  await systemFrame.locator("#settings-tab-overview").click();
  await systemFrame.locator("#maintenance-tab-advanced").click();
  const previewsBefore = apiMethods.filter(method => method === "preview").length;
  await systemFrame.getByRole("button", { name: "停止整个服务", exact: true }).click();
  for (let attempt = 0; attempt < 20 && apiMethods.filter(method => method === "preview").length < previewsBefore + 1; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(apiMethods.filter(method => method === "preview").length, previewsBefore + 1, "the system surface uses the ordinary shutdown preview flow");
  assert.equal(await page.evaluate(channel =>
    (window as unknown as { __SURFACE_MESSAGES: Array<{ channel?: string; type?: string }> }).__SURFACE_MESSAGES
      .some(message => message.channel === channel && message.type === "service-stop-preview"),
  systemChannel), false, "the web system surface never relays the Desktop-only service-stop preview");

  const hiddenChannel = "9a".repeat(16);
  await page.evaluate(([channel]) => {
    const iframe = document.createElement("iframe");
    iframe.id = "hidden-surface";
    iframe.src = `/workbench?hidden=1&system=1&channel=${channel}`;
    iframe.style.cssText = "width:1280px;height:800px;border:0";
    document.body.appendChild(iframe);
  }, [hiddenChannel]);
  await page.waitForFunction((channel) =>
    (window as unknown as { __READY_MESSAGES: Array<{ channel?: string; state?: string }> }).__READY_MESSAGES
      .some(message => message.channel === channel && message.state === "ready"),
  hiddenChannel, { timeout: 20_000 });
  await page.evaluate(([channel]) => {
    document.querySelector<HTMLIFrameElement>("#hidden-surface")?.contentWindow?.postMessage({
      source: "dsh-spaces-surface-parent", type: "select", requestId: 1, target: "@settings",
      serviceEpoch: "ab".repeat(32), spaceId: "spaces-hub", generation: 1, channel,
    }, location.origin);
  }, [hiddenChannel]);
  await page.waitForFunction((channel) =>
    (window as unknown as { __SURFACE_MESSAGES: Array<{ channel?: string; type?: string; target?: string }> }).__SURFACE_MESSAGES
      .some(message => message.channel === channel && message.type === "selected" && message.target === "@settings"),
  hiddenChannel, { timeout: 20_000 });

  fixtureStateMode = "unavailable";
  const unavailableChannel = "34".repeat(16);
  await page.evaluate(([channel]) => {
    const iframe = document.createElement("iframe");
    iframe.id = "unavailable-state";
    iframe.src = `/workbench?channel=${channel}`;
    iframe.style.cssText = "width:1280px;height:800px;border:0";
    document.body.appendChild(iframe);
  }, [unavailableChannel]);
  const unavailableFrame = page.frameLocator("#unavailable-state");
  const unavailableWorkbench = unavailableFrame.locator(".dsh-workbench");
  await unavailableWorkbench.waitFor({ state: "visible", timeout: 20_000 });
  const unavailableBox = await unavailableWorkbench.boundingBox();
  assert.ok(unavailableBox && unavailableBox.width > 0 && unavailableBox.height > 0, JSON.stringify(unavailableBox));
  await page.evaluate(([channel]) => {
    document.querySelector<HTMLIFrameElement>("#unavailable-state")?.contentWindow?.postMessage({
      source: "dsh-spaces-view-parent", type: "ping", serviceEpoch: "ab".repeat(32), spaceId: "spaces-hub", generation: 1, channel,
    }, location.origin);
  }, [unavailableChannel]);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(await page.evaluate((channel) =>
    (window as unknown as { __READY_MESSAGES: Array<{ channel?: string }> }).__READY_MESSAGES.some(message => message.channel === channel),
  unavailableChannel), false);

  const direct = await browser.newPage({ locale: "zh-CN" });
  await direct.goto(`${server.url}/direct`, { waitUntil: "load" });
  await direct.locator("[data-standalone-failure]").waitFor({ state: "visible", timeout: 20_000 });
  await direct.getByText("A compatible DSH CLI is required before the workbench can start.", { exact: false }).waitFor({ state: "visible", timeout: 20_000 });
  await direct.locator("[data-startup-failure-stage='cli']").waitFor({ state: "visible", timeout: 20_000 });
  assert.equal(await direct.locator("[data-startup-phase='failed']").count(), 1);

  fixtureStateMode = "error";
  const failedRead = await browser.newPage({ locale: "zh-CN" });
  await failedRead.goto(`${server.url}/direct`, { waitUntil: "load" });
  await failedRead.locator("[data-standalone-failure]").waitFor({ state: "visible", timeout: 20_000 });
  await failedRead.getByText("workbench/failed", { exact: false }).waitFor({ state: "visible", timeout: 20_000 });
  await failedRead.getByText("A compatible DSH CLI is required before the workbench can start.", { exact: false }).waitFor({ state: "visible", timeout: 20_000 });
});
