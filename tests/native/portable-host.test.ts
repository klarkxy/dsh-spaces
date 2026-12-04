import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as tick } from "node:timers/promises";
import { WorkbenchPortalGrants, portalCsp, renderPortalPage } from "../../src/adapters/node/server/workbench-portal.ts";
import { Script } from "node:vm";
import { parseSpaceHostAudience, parsePortalSnapshot, parsePortalFailure, PORTAL_FAILURE_REASONS, portalMessage } from "../../src/shared/space-host.ts";
import { startWorkbenchHttp, type WorkbenchHttpRuntime } from "../../src/adapters/node/server/workbench-http.ts";
import { WebHostController } from "../../packages/plugin/src/client/ui/web-host-controller.ts";
import type { WebPortalEnvironment, PortalFrame } from "../../packages/plugin/src/client/ui/web-portal-surface.ts";
import type { WorkbenchGuideApi } from "../../packages/plugin/src/types.ts";
import { parseSurfaceSelection, attachSurfaceBridge } from "../../packages/plugin/src/workbench/surface-bridge.ts";
import { mintSupervisorPortal } from "../../packages/plugin/src/host/workbench-http.ts";
import { startViewBridge, type ViewConnectionState } from "../../packages/view-bridge/src/client.ts";

const channel = "ab".repeat(16), epoch = "cd".repeat(32), parentOrigin = "http://127.0.0.1:3090";
const audience = { parentOrigin, channel };
const inventory = { serviceEpoch: epoch, managerId: "spaces-hub", spaces: [
  { id: "spaces-hub", displayName: "Manager", generation: 1, status: "running" },
  { id: "alpha", displayName: "Alpha", generation: 1, status: "running" },
  { id: "beta", displayName: "Beta", generation: 2, status: "stopped" },
] };

test("repeated manager readiness does not resend a pending selection or extend its deadline", () => {
  const html = renderPortalPage(audience);
  const source = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  const startup = source.lastIndexOf("\nvoid openStateStream();");
  assert(startup > 0);
  const sent: unknown[] = [];
  const timerDelays: number[] = [];
  let timers = 0;
  new Script(source.slice(0, startup) + `
    managerReady = true;
    frame = { contentWindow: { postMessage: value => received.push(value) } };
    managerView = { serviceEpoch: "${epoch}", spaceId: "spaces-hub", generation: 1, channel: "manager-view" };
    pending = { requestId: 1, spaceId: "alpha" };
    forwardSelection(); forwardSelection(); forwardSelection();
    pending = { requestId: 2, spaceId: "beta" };
    forwardSelection(); forwardSelection();
  `).runInNewContext({ received: sent, AbortController,
    location: { origin: parentOrigin },
    window: { addEventListener() {} },
    setTimeout: (fn: unknown, ms: number) => { timerDelays.push(ms); return ++timers; }, clearTimeout() {},
  });
  assert.deepEqual(sent.map(value => (value as { requestId: number }).requestId), [1, 2]);
  assert.equal(timerDelays.filter(ms => ms === 35000).length, 2);
});

test("host transport requires exact same-site origin, bounded channel, and closed fields", () => {
  assert.deepEqual(parseSpaceHostAudience(audience), audience);
  for (const parentOrigin of ["null", "dsh-app://app", "https://127.0.0.1:9", "http://localhost:9", "http://127.0.0.1:9/", "http://user@127.0.0.1", "http://127.0.0.1/?x=1", "http://example.com"]) {
    assert.equal(parseSpaceHostAudience({ parentOrigin, channel }), null, parentOrigin);
  }
  for (const value of [{ ...audience, token: "secret" }, { ...audience, channel: "a" }, { ...audience, channel: "<script>" }, null, []]) {
    assert.equal(parseSpaceHostAudience(value), null);
  }
});

test("portal inventory rejects unknown data, duplicate identities and invalid generations", () => {
  assert.deepEqual(parsePortalSnapshot(inventory), inventory);
  for (const value of [{ ...inventory, token: "x" }, { ...inventory, spaces: [...inventory.spaces, inventory.spaces[0]] },
    { ...inventory, spaces: [{ ...inventory.spaces[0], path: "/private" }] },
    { ...inventory, spaces: [{ ...inventory.spaces[0], generation: -1 }] }, { ...inventory, serviceEpoch: "old" }]) {
    assert.equal(parsePortalSnapshot(value), null);
  }
});
import "../support/static-assets";

test("portal inventory accepts the closed attention field and rejects other values", () => {
  const withAttention = {
    ...inventory,
    spaces: [
      { id: "spaces-hub", displayName: "Manager", generation: 1, status: "running", attention: "none", working: "idle" },
      { id: "alpha", displayName: "Alpha", generation: 1, status: "running", attention: "required", working: "busy" },
      { id: "beta", displayName: "Beta", generation: 2, status: "stopped", attention: "unknown", working: "unknown" },
    ],
  };
  assert.deepEqual(parsePortalSnapshot(withAttention), withAttention);
  for (const bad of ["busy", "error", "idle", "yes", "REQUIRED", 1, null, true]) {
    assert.equal(parsePortalSnapshot({ ...withAttention, spaces: [{ ...withAttention.spaces[0], attention: bad }] }), null, JSON.stringify(bad));
  }
  for (const bad of ["required", "none", "running", 1, null, true]) {
    assert.equal(parsePortalSnapshot({ ...withAttention, spaces: [{ ...withAttention.spaces[0], working: bad }] }), null, JSON.stringify(bad));
  }
});

test("the portable rail marks each space button green when working and yellow when needing attention without full-screen glow", async () => {
  const { WebHostShell } = await import("../../packages/plugin/src/client/host-shell.tsx");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const f = webFixture({ capabilities: { spaceActions: false, serviceControl: false } });
  const glowInventory = { serviceEpoch: epoch, managerId: "spaces-hub", spaces: [
    { id: "spaces-hub", displayName: "Manager", generation: 1, status: "running" },
    { id: "alpha", displayName: "Alpha", generation: 1, status: "running", attention: "required", working: "busy" },
    { id: "beta", displayName: "Beta", generation: 2, status: "running", attention: "none", working: "busy" },
    { id: "gamma", displayName: "Gamma", generation: 3, status: "running", attention: "none", working: "idle" },
  ] };
  Object.assign(f.controller, {
    role: { role: "workspace", profileId: "web", capabilities: { spaceActions: false, serviceControl: false }, managerId: "spaces-hub", unavailable: false, reasons: [] },
    state: { ...f.controller.getSnapshot(), phase: "ready", inventory: glowInventory, hostGlow: "working" },
  });
  const html = renderToStaticMarkup(React.createElement(WebHostShell, { controller: f.controller }));
  assert.ok(!html.includes("dsh-host-glow"), "no full-screen host glow element is rendered");
  assert.ok(html.includes('data-attention="required"'), "the portable rail shows the attention halo");
  const pinnedButton = html.match(/<button[^>]*data-pinned="true"[^>]*>/)?.[0] ?? "";
  assert.ok(pinnedButton.includes('data-glow="working"'), "the pinned main space button shows working green glow");
  const alphaButton = html.match(/<button[^>]*data-space-id="alpha"[^>]*>/)?.[0] ?? "";
  assert.ok(alphaButton.includes('data-glow="attention"'), "attention yellow overrides working green on alpha");
  assert.match(alphaButton, /Alpha · .*(等待处理|Needs attention)/, "the attention label suffix is announced");
  const betaButton = html.match(/<button[^>]*data-space-id="beta"[^>]*>/)?.[0] ?? "";
  assert.ok(betaButton.includes('data-glow="working"'), "a running space without pending attention shows green glow");
  assert.ok(!betaButton.includes('data-attention="required"'), "a 'none' space has no attention halo");
  assert.match(betaButton, /Beta · .*(正在工作|Working)/, "the working label suffix is announced");
  const gammaButton = html.match(/<button[^>]*data-space-id="gamma"[^>]*>/)?.[0] ?? "";
  assert.ok(!gammaButton.includes("data-glow="), "an idle space has no glow");
});

test("the portable shell shows the initialize action phase and the shared rail entries", async () => {
  const { WebHostShell } = await import("../../packages/plugin/src/client/host-shell.tsx");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const f = webFixture({ managerId: null });
  Object.assign(f.controller, {
    role: { role: "workspace", profileId: "web", capabilities: { spaceActions: true, serviceControl: false }, managerId: null, unavailable: false, reasons: [] },
    state: { ...f.controller.getSnapshot(), phase: "initialize", guide: true },
  });
  const html = renderToStaticMarkup(React.createElement(WebHostShell, { controller: f.controller }));
  assert.ok(html.includes('data-dsh-spaces-action="initialize"'));
  assert.ok(html.includes('data-space-id="web"'));
  assert.ok(html.includes('data-pinned="true"'));
  assert.ok(html.includes("＋"));
  assert.ok(html.includes("⚙"));
  assert.ok(!html.includes("⌂"));
  assert.ok(!html.includes("⋯"));
  assert.ok(!html.includes("dsh-native-service-restart"));
});

test("portal grants are one-use, audience-bound, bounded and not durable", () => {
  let now = 0;
  const grants = new WorkbenchPortalGrants(() => now);
  const input = { ...audience }, token = grants.mint(input);
  input.parentOrigin = "http://evil.example";
  assert.throws(() => grants.mint(audience));
  assert.deepEqual(grants.consume(token), audience);
  assert.equal(grants.consume(token), null);
  assert.deepEqual(grants.page(channel), audience);
  now = 300001;
  assert.equal(grants.page(channel), null);
  const next = grants.mint(audience);
  now += 60001;
  assert.equal(grants.consume(next), null);
  assert.equal(new WorkbenchPortalGrants().consume(token), null);
  for (let i = 0; i < 128; i++) grants.mint({ ...audience, channel: i.toString(16).padStart(32, "0") });
  assert.throws(() => grants.mint({ ...audience, channel: "ff".repeat(16) }));
});

test("CSP admits only the selected parent and the same-origin workbench", () => {
  const csp = portalCsp(audience);
  assert.match(csp, /frame-ancestors http:\/\/127\.0\.0\.1:3090$/);
  assert.match(csp, /frame-src 'self';/);
  assert.equal(/frame-src 'self' http/.test(csp), false);
  assert.equal(csp.includes("*"), false);
  assert.throws(() => portalCsp({ ...audience, parentOrigin: "https://example.com" }));
});

test("live HTTP portal mint requires Node credentials and exact origin; grants never loosen API auth", async t => {
  let origin = "";
  const runtime: WorkbenchHttpRuntime = {
    cookieName: () => "operator", sessionCookie: () => "test-session", sessionEquals: value => value === "test-session",
    consumeBootstrapToken: () => false, hostBearerEquals: value => value === "test-host-bearer",
    supervisorOrigin: () => origin, managerOrigin: () => "http://127.0.0.1:3091", isWorkspaceOrigin: value => value === parentOrigin,
    dispatch: async () => inventory, mintHandoff: () => "", readWorkbenchAppAsset: () => null,
    readWorkbenchStaticAsset: () => null,
    workbenchSurface: () => ({ parentOrigin, serviceEpoch: epoch, spaceId: "spaces-hub", generation: 1, channel }),
    viewEntry: async () => ({ setCookies: [], location: "http://127.0.0.1:3091/" }),
  };
  const server = await startWorkbenchHttp(runtime); origin = server.origin;
  t.after(() => server.close());
  const mint = (headers: Record<string, string>, data: unknown = audience) => fetch(origin + "/internal/portal", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(data), redirect: "manual",
  });
  assert.equal((await mint({ cookie: "operator=test-session", origin })).status, 403);
  assert.equal((await mint({ authorization: "Bearer test-host-bearer", origin: parentOrigin })).status, 403);
  assert.equal((await mint({ authorization: "Bearer test-host-bearer", origin }, { ...audience, extra: true })).status, 400);
  assert.equal((await mint({ authorization: "Bearer test-host-bearer", origin }, { data: "x".repeat(2048) })).status, 413);
  const minted = await mint({ authorization: "Bearer test-host-bearer", origin });
  assert.equal(minted.status, 200);
  const { path } = await minted.json();
  assert.match(path, /^\/portal-bootstrap\/[A-Za-z0-9_-]{32}$/);
  assert.equal((await fetch(origin + path, { headers: { "sec-fetch-site": "cross-site" }, redirect: "manual" })).status, 403);
  const exchange = await fetch(origin + path, { redirect: "manual" });
  assert.equal(exchange.status, 303);
  assert.match(exchange.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict/);
  const page = origin + exchange.headers.get("location");
  assert.equal((await fetch(origin + path, { redirect: "manual" })).status, 401);
  assert.equal((await fetch(page)).status, 401);
  const loaded = await fetch(page, { headers: { cookie: "operator=test-session" } });
  assert.equal(loaded.status, 200);
  assert.equal(loaded.headers.get("cache-control"), "no-store");
  assert.equal(loaded.headers.get("content-security-policy"), portalCsp(audience));
  const html = await loaded.text();
  assert.equal(html.includes("test-host-bearer"), false);
  assert.equal(html.includes("test-session"), false);
  assert.match(html, /event\.source !== parent/);
  const nativeUrl = origin + "/native/" + channel;
  assert.equal((await fetch(nativeUrl)).status, 403);
  assert.equal((await fetch(nativeUrl, { headers: { cookie: "operator=test-session", origin: parentOrigin } })).status, 403);
  assert.equal((await fetch(nativeUrl, { headers: { cookie: "operator=test-session", "sec-fetch-site": "cross-site" } })).status, 403);
  const native = await fetch(nativeUrl, { headers: { cookie: "operator=test-session" } });
  assert.equal(native.status, 200);
  assert.match(native.headers.get("content-security-policy")!, /frame-ancestors 'none'$/);
  assert.match(await native.text(), /const native = true/);
  const readConfig = (html: string) => JSON.parse(html.match(/<script type="application\/json" id="dsh-spaces-workbench-config">([\s\S]*?)<\/script>/)![1]!) as Record<string, unknown>;
  const systemPage = await fetch(`${origin}/workbench/${channel}?system=1`, { headers: { cookie: "operator=test-session" } });
  assert.equal(systemPage.status, 200);
  assert.match(systemPage.headers.get("content-security-policy")!, new RegExp(`frame-ancestors 'self' ${parentOrigin.replaceAll(".", "\.")}$`));
  assert.deepEqual(readConfig(await systemPage.text()), {
    surface: { parentOrigin, serviceEpoch: epoch, spaceId: "spaces-hub", generation: 1, channel },
    contained: true, native: false, system: true,
  });
  const nativeWorkbench = await fetch(`${origin}/workbench/${channel}?native=1`, { headers: { cookie: "operator=test-session" } });
  assert.equal(nativeWorkbench.status, 200);
  assert.match(nativeWorkbench.headers.get("content-security-policy")!, /frame-ancestors 'self'$/);
  const nativeConfig = readConfig(await nativeWorkbench.text());
  assert.equal(nativeConfig.native, true);
  assert.equal(nativeConfig.system, true);
  assert.equal((await fetch(`${origin}/workbench/${channel}?system=0`, { headers: { cookie: "operator=test-session" } })).status, 400);
  assert.equal((await fetch(`${origin}/workbench/${channel}?system=1&system=1`, { headers: { cookie: "operator=test-session" } })).status, 400);
  assert.equal((await fetch(origin + "/api/workbench/state", { method: "POST", headers: { cookie: "operator=test-session", origin: parentOrigin }, body: "{}" })).status, 403);
});

test("manager surface validates existing parent generation and cannot navigate through a stopped entry", async () => {
  const replies: unknown[] = []; const parent = { postMessage: (data: unknown) => replies.push(data) };
  const view = { parentOrigin, spaceId: "spaces-hub", generation: 1, serviceEpoch: epoch, channel: "manager-channel" };
  let listener: ((e: MessageEvent) => void) | null = null; let sub = () => {};
  let ui = { boot: "ready", state: { ...inventory, availability: "available" }, selected: "home", pendingId: null, viewError: null };
  const navigations: string[] = [];
  const controller = { subscribe(fn: () => void) { sub = fn; return () => {}; }, getSnapshot: () => ui,
    selectHome() { ui = { ...ui, selected: "home" }; sub(); }, selectRunningSpace(id: string) {
      if (id !== "alpha") return false;
      navigations.push(id); ui = { ...ui, selected: id }; sub(); return true;
    } };
  const dispose = attachSurfaceBridge(controller as never, view, parent, fn => { listener = fn; return () => { listener = null; }; });
  assert.equal((replies[0] as { type: string }).type, "ready"); replies.length = 0;
  const event = (target: string | null, requestId: number) => ({ source: parent, origin: parentOrigin, data: {
    source: "dsh-spaces-surface-parent", type: "select", requestId, serviceEpoch: epoch, spaceId: "spaces-hub", generation: 1, channel: view.channel, target,
  } });
  assert.equal(parseSurfaceSelection({ ...event("alpha", 1), source: {} }, parent, view), null);
  assert.equal(parseSurfaceSelection({ ...event("alpha", 1), origin: "http://127.0.0.1:1" }, parent, view), null);
  listener!(event("beta", 1) as never);
  await tick();
  assert.equal((replies[0] as { type: string }).type, "selection-failed");
  listener!(event("alpha", 2) as never);
  await tick();
  assert.deepEqual(navigations, ["alpha"]);
  assert.equal((replies[1] as { type: string }).type, "selected");
  listener!(event(null, 1) as never); assert.equal(replies.length, 2);
  dispose(); assert.equal(listener, null);
});

test("the native surface opens the create dialog only for a valid create intent", async () => {
  const replies: unknown[] = [];
  const parent = { postMessage: (data: unknown) => replies.push(data) };
  const view = { parentOrigin, spaceId: "spaces-hub", generation: 1, serviceEpoch: epoch, channel: "manager-channel" };
  const opened: string[] = [];
  let ui: any = { boot: "ready", state: { ...inventory, availability: "available" }, selected: "home", pendingId: null, viewError: null, overlay: null };
  const subscribers = new Set<() => void>();
  const notify = () => { for (const fn of subscribers) fn(); };
  const controller = {
    subscribe(fn: () => void) { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    getSnapshot: () => ui,
    selectHome() { ui = { ...ui, selected: "home" }; notify(); },
    closeOverlay() { ui = { ...ui, overlay: null }; notify(); },
    openSettings() { ui = { ...ui, overlay: { type: "settings" } }; notify(); },
    openCreate() { opened.push("create"); ui = { ...ui, overlay: { type: "create" } }; notify(); },
    selectRunningSpace() { return false; },
  };
  let listener: ((e: MessageEvent) => void) | null = null;
  const pages: (string | null)[] = [];
  const dispose = attachSurfaceBridge(controller as never, view, parent, fn => { listener = fn; return () => { listener = null; }; },
    page => { pages.push(page); });
  assert.equal((replies[0] as { type: string }).type, "ready"); replies.length = 0;
  const event = (data: object, overrides: object = {}) => ({ source: parent, origin: parentOrigin, data, ...overrides });
  const selection = (requestId: number) => event({ source: "dsh-spaces-surface-parent", type: "select", requestId,
    serviceEpoch: epoch, spaceId: "spaces-hub", generation: 1, channel: view.channel, target: "@settings" });
  const intent = (requestId: number, data: object = {}, overrides: object = {}) => event({ source: "dsh-spaces-surface-parent",
    type: "intent", intent: "create", requestId, serviceEpoch: epoch, spaceId: "spaces-hub", generation: 1, channel: view.channel, ...data }, overrides);
  // The intent only counts on the settings page of the native surface.
  listener!(intent(1) as never); await tick();
  assert.deepEqual(opened, [], "an intent before the settings page is ignored");
  listener!(selection(1) as never); await tick();
  assert.deepEqual(pages, ["settings"]);
  assert.equal((replies.at(-1) as { type: string }).type, "selected");
  listener!(intent(2) as never); await tick();
  assert.deepEqual(opened, ["create"], "a valid create intent opens the dialog once");
  listener!(intent(2) as never); await tick();
  assert.deepEqual(opened, ["create"], "a repeated create intent is ignored");
  for (const broken of [intent(3, { intent: "delete" }), intent(4, { type: "select" }), intent(5, { source: "other" }),
    intent(6, { serviceEpoch: "ff".repeat(32) }), intent(7, { channel: "other" }), intent(8, { spaceId: "alpha" }),
    intent(9, { generation: 2 }), intent(10, { requestId: 0 }), intent(11, { requestId: 1.5 }), intent(12, { token: "private" }),
    intent(13, {}, { origin: "http://127.0.0.1:1" }), intent(14, {}, { source: {} })]) {
    listener!(broken as never); await tick();
  }
  assert.deepEqual(opened, ["create"], "an invalid create intent is ignored");
  dispose();
  // A portable surface has no create intent at all.
  const portable: string[] = [];
  let portableListener: ((e: MessageEvent) => void) | null = null;
  const disposePortable = attachSurfaceBridge({ ...controller, openCreate() { portable.push("create"); } } as never, view, parent,
    fn => { portableListener = fn; return () => { portableListener = null; }; });
  portableListener!(intent(20) as never); await tick();
  assert.deepEqual(portable, [], "a portable surface ignores the create intent");
  disposePortable();
});

test("host surfaces take background and text color from DSH 0.2 theme tokens", async () => {
  const { HOST_SHELL_CSS } = await import("../../packages/plugin/src/client/host-shell.tsx");
  const { GuidePanelView } = await import("../../packages/plugin/src/client/host-view.tsx");
  (await import("../support/static-assets")).installStubStaticAssetResolver();
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const rule = (name: string) => HOST_SHELL_CSS.split(`${name} {`)[1]?.split("}")[0] ?? "";
  for (const name of [".dsh-host-surface", ".dsh-host-loading"]) {
    assert.ok(rule(name).includes("--dsw-alias-bg-base"), name);
    assert.ok(rule(name).includes("color:var(--dsw-alias-label-primary"), name);
  }
  assert.ok(rule(".dsh-host-guide").includes("color:var(--dsw-alias-label-primary"));
  assert.ok(rule(".dsh-host-rail").includes("--dsw-alias-bg-base"));
  const guideHtml = renderToStaticMarkup(createElement(GuidePanelView, {
    locale: "en",
    mode: "loading",
    error: null,
    status: null,
    busy: null,
  }));
  assert.ok(guideHtml.includes("background:var(--dsw-alias-bg-base"));
  assert.ok(guideHtml.includes("color:var(--dsw-alias-label-primary"));
  for (const text of [HOST_SHELL_CSS, guideHtml]) assert.ok(!text.includes("--dsw-alias-app-bg"));
});

test("every --dsw-* token used in source exists in the installed DSH client UI", () => {
  // Taken from the installed @deepseek-ai client packages (this checkout: 0.2.2-rc.5),
  // not a frozen allowlist. A token counts when official CSS or JS uses it.
  const sdkTokens = installedClientThemeTokens();
  assert.ok(sdkTokens.has("--dsw-radius-sm"), "installed client UI did not expose --dsw-radius-sm");
  const roots = [new URL("../../src", import.meta.url), new URL("../../packages", import.meta.url)];
  const pending = roots.map(url => fileURLToPath(url));
  const used = new Map<string, string[]>();
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "lib") pending.push(path); continue; }
      if (!/\.(ts|tsx|css)$/.test(entry.name)) continue;
      for (const token of readFileSync(path, "utf8").match(/--dsw-[a-z0-9-]+/g) ?? [])
        used.set(token, [...(used.get(token) ?? []), path]);
    }
  }
  for (const [token, files] of used)
    assert.ok(sdkTokens.has(token), `${token} is not used by the installed DSH client UI (used in ${[...new Set(files)].join(", ")})`);
});

function installedClientThemeTokens(): Set<string> {
  const root = fileURLToPath(new URL("../../node_modules/@deepseek-ai", import.meta.url));
  const tokens = new Set<string>();
  const pending = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^(dsh-client-ui-|dsh-experimental-client-ui-|dsh-brand)/.test(entry.name))
    .map((entry) => join(root, entry.name));
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") pending.push(path);
        continue;
      }
      if (!/\.(css|js)$/.test(entry.name)) continue;
      for (const token of readFileSync(path, "utf8").match(/--dsw-[a-z0-9-]+/g) ?? []) tokens.add(token);
    }
  }
  assert.ok(tokens.size > 10, "installed DSH client UI did not expose theme tokens");
  return tokens;
}

test("guide details redact complete authentication headers",async()=>{
 const {publicGuideDetail}=await import("../../packages/plugin/src/client/guide-detail.ts");
 assert.doesNotMatch(publicGuideDetail("Authorization: Basic c3ludGhldGljOm9ubHk="),/c3ludGhldGlj/);
 assert.doesNotMatch(publicGuideDetail("Cookie: sid=synthetic-one; remember=synthetic-two"),/synthetic-/);
});

function portalFixture(options: { visibility?: "visible" | "hidden" } = {}) {
  const origin = "http://127.0.0.1:3088", managerOrigin = origin;
  let state: unknown = { ...inventory, protocolVersion: 2, availability: "ready",
    spaces: inventory.spaces.map(row => ({ ...row, hasWebApp: true })) };
  const view = { spaceId: "spaces-hub", generation: 1, serviceEpoch: epoch, origin: managerOrigin,
    entryOrigin: origin, entryPath: `/workbench/${channel}`, channel };
  const sent: any[] = [], forwarded: any[] = [], requests: string[] = [];
  type TimerRow = { id: number; fn: () => void; ms: number; due: number; interval: boolean };
  const timers = new Map<number, TimerRow>();
  const listeners = new Map<string, (event: any) => void>();
  const documentListeners = new Map<string, Set<(event: any) => void>>();
  let clock = 0, removed = 0, now = 0, response: (() => Response | Promise<Response>) | null = null;
  const frame = { contentWindow: { postMessage: (message: unknown) => forwarded.push(message) },
    addEventListener() {}, remove: () => removed++ };
  const parent = { postMessage: (message: unknown) => sent.push(message) };
  const document = {
    visibilityState: options.visibility ?? "visible" as "visible" | "hidden",
    createElement: () => frame,
    body: { append() {} },
    getElementById: () => ({ remove() {} }),
    addEventListener: (name: string, fn: (event: any) => void) => {
      const rows = documentListeners.get(name) ?? new Set<(event: any) => void>();
      rows.add(fn); documentListeners.set(name, rows);
    },
    removeEventListener: (name: string, fn: (event: any) => void) => { documentListeners.get(name)?.delete(fn); },
  };
  const schedule = (fn: () => void, ms: number, interval: boolean) => {
    const id = ++clock;
    timers.set(id, { id, fn, ms, due: now + ms, interval });
    return id;
  };
  const eventStreams: Array<{ pushState: () => void; end: () => void; error: (error: unknown) => void }> = [];
  const openEventStream = (signal?: AbortSignal) => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: open => { controller = open; } });
    const write = (text: string) => controller.enqueue(encoder.encode(text));
    const stream = {
      pushState: () => {
        try { write("event: state" + String.fromCharCode(10) + "data: " + JSON.stringify(state) + String.fromCharCode(10, 10)); }
        catch { /* a terminal stream is closed */ }
      },
      end: () => controller.close(),
      error: (error: unknown) => controller.error(error),
    };
    signal?.addEventListener("abort", () => stream.error(new Error("private aborted stream")), { once: true });
    eventStreams.push(stream);
    stream.pushState();
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
  };
  const script = renderPortalPage(audience).match(/<script>([\s\S]*)<\/script>/)![1];
  new Script(script).runInNewContext({
    parent, window: { addEventListener: (name: string, fn: (event: any) => void) => listeners.set(name, fn) },
    location: { origin }, document,
    AbortController, AbortSignal, TextDecoder, TextEncoder,
    performance: { now: () => now },
    fetch: (path: string, options: RequestInit) => new Promise<Response>((resolve, reject) => {
      requests.push(path);
      const aborted = () => reject(new Error("private aborted request"));
      if (options.signal?.aborted) { aborted(); return; }
      options.signal?.addEventListener("abort", aborted, { once: true });
      void Promise.resolve().then(async () => {
        try {
          resolve(response ? await response() : path === "/api/workbench/events" ? openEventStream(options.signal ?? undefined) : Response.json({ ok: true, value: view }));
        } catch (error) { reject(error); }
      });
    }),
    setInterval: (fn: () => void, ms: number) => schedule(fn, ms, true),
    clearInterval: (id: number) => timers.delete(id),
    setTimeout: (fn: () => void, ms: number) => schedule(fn, ms, false),
    clearTimeout: (id: number) => timers.delete(id),
  });
  const message = (data: object, overrides: object = {}) => listeners.get("message")!({
    source: frame.contentWindow, origin: managerOrigin,
    data: { serviceEpoch: view.serviceEpoch, spaceId: view.spaceId, generation: view.generation, channel: view.channel, source: "dsh-spaces-view", ...data }, ...overrides,
  });
  const parentMessage = (data: object) => listeners.get("message")!({ source: parent, origin: parentOrigin, data });
  const select = (spaceId: string | null = "alpha", requestId = 1, extra: object = {}) => parentMessage({
    source: "dsh-spaces-portal-parent", channel, type: "select", requestId, target: spaceId, ...extra });
  const flush = async () => { for (let index = 0; index < 6; index += 1) await tick(); };
  const triggerRefresh = () => {
    eventStreams.at(-1)?.pushState();
  };
  const refresh = async () => { triggerRefresh(); await flush(); };
  const advance = (ms: number) => {
    now += ms;
    for (;;) {
      const timer = [...timers.values()].filter(row => row.due <= now).sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (!timer) break;
      if (timer.interval) timer.due += timer.ms * Math.max(1, Math.floor((now - timer.due) / timer.ms) + 1);
      else timers.delete(timer.id);
      timer.fn();
    }
  };
  const fireTimeout = (ms?: number) => {
    const timer = [...timers.values()].find(row => !row.interval && (ms === undefined || row.ms === ms));
    assert.ok(timer, `timeout ${ms ?? "any"}`);
    timers.delete(timer.id);
    timer.fn();
  };
  const setVisibility = (visibilityState: "visible" | "hidden") => {
    if (document.visibilityState === visibilityState) return;
    document.visibilityState = visibilityState;
    for (const fn of [...(documentListeners.get("visibilitychange") ?? [])]) fn({});
  };
  return { sent, forwarded, requests, timers, frame, view, message, parentMessage, select, refresh, triggerRefresh, flush, advance, fireTimeout, setVisibility,
    removed: () => removed, setState: (next: unknown) => { state = next; }, state: () => state as any,
    pushState: () => eventStreams.at(-1)!.pushState(), endStateStream: () => eventStreams.at(-1)!.end(), eventStreams,
    eventsResponse: () => openEventStream(),
    setResponse: (next: (() => Response | Promise<Response>) | null) => { response = next; } };
}

test("portal forwards a cached stopped member once for current manager authorization", async () => {
  const p = portalFixture(); await tick();
  p.select("beta"); await tick();
  p.message({ state: "ready" });
  p.message({ source: "dsh-spaces-surface", type: "ready" });
  assert.equal(p.forwarded.length, 1);
  assert.equal(p.forwarded[0].target, "beta");
  assert.equal(p.requests.filter(path => path.endsWith("/view")).length, 0);
  p.select("spaces-hub", 2); p.select("unknown", 3);
  assert.equal(p.forwarded.length, 1);
  assert.equal(p.sent.filter(message => message.type === "selection-failed").length, 2);
});

test("web portal forwards system settings selections, generation hints and closed intents", async () => {
  const p = portalFixture(); await tick();
  p.select(null, 1);
  p.select("@settings", 2, { token: "private" });
  await tick();
  assert.equal(p.forwarded.length, 0);
  assert.equal(p.sent.some(message => message.type === "selection-failed"), false);

  p.select("@settings", 3); await tick();
  p.message({ state: "ready" });
  p.message({ source: "dsh-spaces-surface", type: "ready" });
  assert.equal((p.frame as unknown as { src: string }).src, `/workbench/${channel}?system=1`);
  assert.equal(p.forwarded.length, 1);
  assert.equal(p.forwarded[0].target, "@settings");
  assert.equal(p.forwarded[0].requestId, 3);
  assert.equal("targetGeneration" in p.forwarded[0], false);

  p.parentMessage({ source: "dsh-spaces-portal-parent", channel, type: "intent", intent: "create", requestId: 1 });
  assert.equal(p.forwarded.length, 1, "an intent before the completed settings selection is ignored");
  p.message({ source: "dsh-spaces-surface", type: "selected", requestId: 3, target: "@settings" });
  const answer = p.sent.find(message => message.type === "selected");
  assert.equal(Object.keys(answer).sort().join(","), "channel,requestId,source,target,type");
  assert.deepEqual(JSON.parse(JSON.stringify(answer)), { source: "dsh-spaces-portal", channel, type: "selected", requestId: 3, target: "@settings" });

  p.parentMessage({ source: "dsh-spaces-portal-parent", channel, type: "intent", intent: "create", requestId: 2 });
  assert.equal(p.forwarded.length, 2);
  assert.equal(p.forwarded[1].intent, "create");
  assert.equal(p.forwarded[1].requestId, 2);
  p.parentMessage({ source: "dsh-spaces-portal-parent", channel, type: "intent", intent: "create", requestId: 2 });
  assert.equal(p.forwarded.length, 2, "a repeated create intent is ignored");
  p.parentMessage({ source: "dsh-spaces-portal-parent", channel, type: "intent", intent: "detail", requestId: 3, spaceId: "alpha" });
  assert.equal(p.forwarded.length, 3);
  assert.equal(p.forwarded[2].intent, "detail");
  assert.equal(p.forwarded[2].targetSpaceId, "alpha");
  p.parentMessage({ source: "dsh-spaces-portal-parent", channel, type: "intent", intent: "detail", requestId: 3, spaceId: "alpha" });
  assert.equal(p.forwarded.length, 3, "a repeated detail intent is ignored");

  p.select("alpha", 9, { targetGeneration: 2 });
  assert.equal(p.forwarded.length, 4);
  assert.equal(p.forwarded[3].target, "alpha");
  assert.equal(p.forwarded[3].targetGeneration, 2);
});

test("portal failure DTO rejects arbitrary codes, credentials, URLs and unbounded status", () => {
  assert.deepEqual(parsePortalFailure({ reason: "state-request", status: 503, code: "workbench/unavailable" }),
    { reason: "state-request", status: 503, code: "workbench/unavailable" });
  for (const value of [null, [], {}, { reason: "https://private/token" },
    { reason: "state-request", code: "workbench/private-token" }, { reason: "state-request", status: NaN },
    { reason: "state-request", status: Infinity }, { reason: "state-request", status: 503.5 },
    { reason: "state-request", status: 600 }, { reason: "state-request", status: 99 },
    { reason: "state-request", status: "401" }, { reason: "state-request", code: undefined },
    { reason: "state-request", message: "private error" }, { reason: "state-request", grant: "private" },
    { reason: "state-request", url: "http://private" }]) assert.equal(parsePortalFailure(value), null);
  assert.deepEqual(parsePortalFailure(Object.assign(Object.create({ code: "private", status: "private" }), { reason: "state-request" })),
    { reason: "state-request" });
});

test("rendered portal distinguishes state HTTP, transport, malformed frames and invalid data", async () => {
  const sse = (text: string) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  const cases = [
    { name: "401", reason: "state-request", response: () => Response.json({ ok: false, error: { code: "workbench/unauthorized", message: "private token" } }, { status: 401 }), code: "workbench/unauthorized", status: 401 },
    { name: "503", reason: "state-request", response: () => Response.json({ ok: false, error: { code: "workbench/unavailable" } }, { status: 503 }), code: "workbench/unavailable", status: 503 },
    { name: "unknown code", reason: "state-request", response: () => Response.json({ ok: false, error: { code: "workbench/private-token", url: "http://private/grant" } }, { status: 403 }), status: 403 },
    { name: "HTTP non-JSON", reason: "state-request", response: () => new Response("private failure", { status: 503 }), status: 503 },
    { name: "transport", reason: "state-request", response: () => { throw Error("http://private/?token=private"); }, code: "portal/transport-failed" },
    { name: "wrong content type", reason: "state-invalid", response: () => new Response("private not JSON"), code: "portal/response-invalid", status: 200 },
    { name: "invalid frame", reason: "state-invalid", response: () => sse(["event: state", "data: private not JSON", "", ""].join(String.fromCharCode(10))), code: "portal/response-invalid", status: 200 },
    { name: "error event", reason: "state-request", response: () => sse(["event: error", "data: " + JSON.stringify({ code: "workbench/unavailable", message: "private" }), "", ""].join(String.fromCharCode(10))), code: "workbench/unavailable" },
    { name: "stream end", reason: "state-request", response: () => sse(""), code: "portal/transport-failed", status: 200 },
  ];
  for (const item of cases) {
    const p = portalFixture();
    p.setResponse(item.response);
    await p.flush();
    const failures = p.sent.filter(message => message.type === "failed");
    assert.equal(failures.length, 1, item.name);
    assert.deepEqual(JSON.parse(JSON.stringify(failures[0].failure)), { reason: item.reason,
      ...(item.code ? { code: item.code } : {}), ...(item.status ? { status: item.status } : {}) });
    assert.doesNotMatch(JSON.stringify(failures), /private|http:|token|grant/);
    const count = p.requests.length; p.select();
    assert.equal(p.requests.length, count); assert.equal(p.timers.size, 0);
  }
  const invalid = portalFixture();
  await invalid.flush();
  invalid.setState({ protocolVersion: 2 });
  invalid.pushState();
  await invalid.flush();
  assert.equal(invalid.sent.filter(message => message.type === "failed").length, 1);
  assert.equal(invalid.sent.at(-1).failure.reason, "state-invalid");
});

test("a silent portal state stream fails with the stream-stalled code after 45 visible seconds", async () => {
  const p = portalFixture();
  await p.flush();
  p.advance(45000);
  await p.flush();
  const failures = p.sent.filter(message => message.type === "failed");
  assert.equal(failures.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(failures[0].failure)), { reason: "state-request", code: "portal/stream-stalled" });
});

test("portal opens the state stream while hidden, closes it after the snapshot, and opens a fresh stream when visible", async () => {
  const p = portalFixture({ visibility: "hidden" }); await p.flush();
  const stateRequests = () => p.requests.filter(path => path === "/api/workbench/events").length;
  assert.equal(stateRequests(), 1, "the first state handshake is not skipped");
  assert.equal(p.eventStreams.length, 1);
  p.setVisibility("visible"); await p.flush();
  assert.equal(stateRequests(), 2, "becoming visible opens a fresh stream");
  p.setVisibility("hidden"); await p.flush();
  assert.equal(stateRequests(), 2, "hiding closes the stream without a new request");
  p.setVisibility("visible"); await p.flush();
  assert.equal(stateRequests(), 3);
  assert.equal(p.sent.some(message => message.type === "failed"), false);
});

test("portal stream opening deadline pauses while hidden and a first frame inside the remaining visible budget succeeds", async () => {
  const p = portalFixture();
  let resolveResponse!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { resolveResponse = resolve; });
  p.setResponse(() => pending);
  await tick();
  const stateRequests = () => p.requests.filter(path => path === "/api/workbench/events").length;
  assert.equal(stateRequests(), 1);
  p.advance(2000);
  p.setVisibility("hidden");
  assert.equal([...p.timers.values()].some(row => !row.interval), false);
  p.advance(11000);
  assert.equal(stateRequests(), 1, "hidden time neither fires the deadline nor opens another stream");
  p.setVisibility("visible");
  const deadline = [...p.timers.values()].find(row => !row.interval);
  assert.equal(deadline?.ms, 8000);
  p.advance(1000);
  resolveResponse(p.eventsResponse());
  await p.flush();
  assert.equal(p.sent.some(message => message.type === "failed"), false);
  assert.equal(p.sent.filter(message => message.type === "state").length, 1);
  assert.equal([...p.timers.values()].some(row => !row.interval && row.ms === 45000), true);
});

test("portal stream opening deadline counts only visible time before failing terminally", async () => {
  const p = portalFixture();
  p.setResponse(() => new Promise<Response>(() => {}));
  await tick();
  p.advance(3000);
  p.setVisibility("hidden");
  p.advance(5000);
  p.setVisibility("visible");
  const deadline = [...p.timers.values()].find(row => !row.interval);
  assert.equal(deadline?.ms, 7000);
  p.advance(7000);
  await p.flush();
  const failures = p.sent.filter(message => message.type === "failed");
  assert.equal(failures.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(failures[0].failure)), { reason: "state-request", code: "portal/request-deadline" });
});

test("rendered portal distinguishes epoch, generation, manager stop, view errors and readiness deadline", async () => {
  for (const reason of ["service-changed", "manager-generation-changed", "manager-stopped", "manager-disconnected", "manager-view-failed", "view-ready-timeout"]) {
    const p = portalFixture(); await tick();
    if (reason === "manager-view-request") p.setResponse(() => Response.json({ ok: false, error: { code: "workbench/forbidden" } }, { status: 403 }));
    if (reason === "manager-view-invalid") p.setResponse(() => Response.json({ ok: true, value: { ...p.view, origin: "http://private" } }));
    p.select(); await tick();
    if (reason === "service-changed") { p.setState({ ...p.state(), serviceEpoch: "ff".repeat(32) }); await p.refresh(); }
    if (reason === "manager-generation-changed" || reason === "manager-stopped") {
      p.setState({ ...p.state(), spaces: p.state().spaces.map((row: any) => row.id === "spaces-hub"
        ? { ...row, ...(reason === "manager-stopped" ? { status: "stopped" } : { generation: 2 }) } : row) });
      await p.refresh();
    }
    if (reason === "manager-disconnected" || reason === "manager-view-failed") p.message({ state: reason === "manager-disconnected" ? "disconnected" : "failed", message: "http://private/token" });
    if (reason === "view-ready-timeout") [...p.timers.values()].find(timer => timer.ms === 35000)!.fn();
    const failures = p.sent.filter(message => message.type === "failed");
    assert.equal(failures.length, 1, reason); assert.equal(failures[0].failure.reason, reason);
    assert.doesNotMatch(JSON.stringify(failures), /private|http:|token/);
    const count = p.requests.length;
    p.message({ state: "ready" }); p.select(); await p.refresh();
    assert.equal(p.requests.length, count); assert.equal(p.timers.size, 0);
    assert.equal(p.removed(), reason.startsWith("manager-view-") && reason !== "manager-view-failed" ? 0 : 1);
  }
});

test("portal detects manager stop and generation change before a manager iframe is opened", async () => {
  for (const reason of ["manager-stopped", "manager-generation-changed"]) {
    const p = portalFixture(); await tick();
    p.setState({ ...p.state(), spaces: p.state().spaces.map((row: any) => row.id === "spaces-hub"
      ? { ...row, ...(reason === "manager-stopped" ? { status: "stopped" } : { generation: 2 }) } : row) });
    await p.refresh();
    assert.equal(p.sent.at(-1).failure.reason, reason);
    assert.equal(p.requests.some(path => path.endsWith("/view")), false);
  }
});

test("portal uses exact manager origin/source/identity and both readiness signals before forwarding", async () => {
  const p = portalFixture(); await tick(); p.select(); await tick();
  for (const overrides of [{ source: {} }, { origin: parentOrigin }]) p.message({ state: "disconnected" }, overrides);
  for (const identity of [{ channel: "wrong" }, { serviceEpoch: "ff".repeat(32) }, { generation: 2 }, { spaceId: "alpha" }, { source: "other" }, { token: "private" }])
    p.message({ state: "disconnected", ...identity });
  assert.equal(p.sent.some(message => message.type === "failed"), false);
  p.message({ source: "dsh-spaces-surface", type: "ready" });
  assert.equal(p.forwarded.length, 0);
  // Exercise the real bridge through initial SDK connecting/disconnected, then boot handoff.
  let connectionState: ReturnType<ViewConnectionState["getSnapshot"]> = undefined, subscriber = () => {};
  let boot: { parentElement: ParentNode } | null = { parentElement: {} as ParentNode };
  const bridge = startViewBridge({ slots: { inject: (_name, effect) => effect() } },
    { ...p.view, parentOrigin: "http://127.0.0.1:3088" }, {
      parent: { postMessage: (data: unknown) => p.message(data as object) },
      connection: { state: { getSnapshot: () => connectionState, subscribe: fn => { subscriber = fn; return () => {}; } } },
      bootWatch: { findBoot: () => boot, hasAppDom: () => true, observe: () => () => {} },
      addMessageListener: () => () => {}, delay: () => 1, cancelDelay() {},
    });
  connectionState = "connecting"; subscriber();
  connectionState = "disconnected"; subscriber();
  assert.equal(p.sent.some(message => message.type === "failed"), false);
  boot = null; connectionState = "connected"; subscriber();
  assert.equal(p.forwarded.length, 1);
  p.message({ source: "dsh-spaces-surface", type: "selection-failed", requestId: 1, target: "alpha" });
  assert.equal(p.sent.at(-1).type, "selection-failed");
  assert.equal(p.sent.some(message => message.type === "failed"), false);
  connectionState = "disconnected"; subscriber();
  assert.equal(p.sent.at(-1).failure.reason, "manager-disconnected");
  const count = p.requests.length;
  connectionState = "connected"; subscriber(); p.select(); await p.refresh();
  assert.equal(p.requests.length, count); assert.equal(p.sent.filter(message => message.type === "failed").length, 1);
  bridge();
});

test("portal creation entries validate strictly and project from jobs", async () => {
  const { projectSpaceCreations, spaceCreateStep } = await import("../../src/shared/space-host.ts");
  const base = { serviceEpoch: "a".repeat(64), managerId: null, spaces: [] };
  assert.deepEqual(parsePortalSnapshot(base), { serviceEpoch: base.serviceEpoch, managerId: null, spaces: [] });
  const creation = { jobId: "j1", spaceId: "new-space", displayName: "New", status: "running", phase: "install", message: "DSH 0.9.9", icon: "whale" };
  const withCreating = parsePortalSnapshot({ ...base, creating: [creation] });
  assert.deepEqual(withCreating?.creating, [creation]);
  const failed = { ...creation, status: "failed", error: "boom", message: "" };
  assert.deepEqual(parsePortalSnapshot({ ...base, creating: [failed] })?.creating, [failed]);
  for (const bad of [
    { ...creation, error: "x" },                       // error on a non-failed entry
    { ...creation, spaceId: "BAD" },
    { ...creation, status: "succeeded" },
    { ...creation, extra: 1 },
    { ...creation, icon: "javascript:alert(1)" },
    { ...creation, jobId: "x".repeat(81) },
    { ...creation, message: "x".repeat(2001) },
  ]) assert.equal(parsePortalSnapshot({ ...base, creating: [bad] }), null, JSON.stringify(bad));
  assert.equal(parsePortalSnapshot({ ...base, creating: Array(17).fill(creation) }), null);
  assert.deepEqual(spaceCreateStep("install").index, 0);
  assert.deepEqual(spaceCreateStep("create").index, 1);
  assert.deepEqual(spaceCreateStep("view-bridge").index, 2);
  assert.deepEqual(spaceCreateStep("models-sync").index, 3);
  // The creator pipeline's later stages share the last step instead of
  // rewinding to 0: plugin installs, the optional start and the result phase.
  for (const phase of ["plugins", "plugin", "start", "result"]) {
    assert.deepEqual(spaceCreateStep(phase).index, 3, `phase ${phase}`);
  }
  const creatorPath = ["prepare", "install", "create", "view-bridge", "models-sync", "plugins", "start", "result"];
  const creatorSteps = creatorPath.map((phase) => spaceCreateStep(phase).index);
  assert.ok(creatorSteps.every((step, i) => i === 0 || step >= creatorSteps[i - 1]), `creator steps: ${creatorSteps.join(",")}`);
  assert.deepEqual(spaceCreateStep("mystery").index, 0);
  const job = (over: Record<string, unknown>) => ({ id: "j", kind: "space.create", status: "running", phase: "create",
    message: "", affectedSpaceIds: [], createdAt: "t", updatedAt: "t", canCancel: false, ...over });
  const rows = projectSpaceCreations([
    job({ id: "a", result: { spaceId: "made-one" }, subject: { displayName: "Made", icon: "code" } }),
    job({ id: "b", status: "succeeded", result: { spaceId: "skip-me" } }),
    job({ id: "c", kind: "space.start" }),
    job({ id: "d", status: "failed", affectedSpaceIds: ["lost-one"], error: { code: "workbench/failed", message: "nope" }, updatedAt: "2026-01-01" }),
  ]);
  assert.deepEqual(rows.map(r => [r.jobId, r.spaceId, r.status]), [["a", "made-one", "running"], ["d", "lost-one", "failed"]]);
  assert.equal(rows[1].error, "nope");
  const many = Array.from({ length: 10 }, (_, i) =>
    job({ id: `f${i}`, status: "failed", affectedSpaceIds: [`lost-${i}`], error: { message: "x" }, updatedAt: `2026-01-${String(i + 1).padStart(2, "0")}` }));
  assert.equal(projectSpaceCreations(many).filter(r => r.status === "failed").length, 8);
  // creator.create jobs project through the same placeholder contract.
  const creatorJob = (over: Record<string, unknown>) => ({ id: "j", kind: "creator.create", status: "running", phase: "plugins",
    message: "@acme/tool", affectedSpaceIds: ["space-demo"], createdAt: "t", updatedAt: "t", canCancel: false, ...over });
  const creatorRows = projectSpaceCreations([
    creatorJob({ id: "run", subject: { displayName: "Demo Space", icon: "whale" } }),
    creatorJob({ id: "dead", status: "failed", error: { code: "creator/failed", message: "install broke" }, updatedAt: "2026-01-02" }),
    creatorJob({ id: "done", status: "succeeded", result: { spaceId: "space-demo" } }),
  ]);
  assert.deepEqual(creatorRows.map(r => [r.jobId, r.spaceId, r.displayName, r.status, r.phase]),
    [["run", "space-demo", "Demo Space", "running", "plugins"], ["dead", "space-demo", "space-demo", "failed", "plugins"]]);
  assert.equal(creatorRows[1].error, "install broke");
  assert.equal(creatorRows[0].icon, "whale");
});

test("creation rail entries and failure dialog render labels, steps and actions", async (t) => {
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { language: "zh-CN", languages: ["zh-CN"] } });
  t.after(() => {
    if (navigatorBefore) Object.defineProperty(globalThis, "navigator", navigatorBefore);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  const { renderToStaticMarkup } = await import("react-dom/server");
  const React = await import("react");
  const { CreationRailEntry, CreationFailureDialog } = await import("../../packages/plugin/src/client/ui/creation-rail.tsx");
  const el = React.createElement;
  const running = el(CreationRailEntry, { creation: { jobId: "c1", spaceId: "made-one", displayName: "Made", status: "running", phase: "create", message: "" }, layoutId: "x", onSelect: () => {} });
  const runningMarkup = renderToStaticMarkup(running);
  assert.match(runningMarkup, /data-creation-step="2"/);
  assert.match(runningMarkup, /data-creation-total="4"/);
  assert.match(runningMarkup, /Made · 正在创建/);
  assert.match(runningMarkup, /title="Made · 正在创建 · 第 2\/4 步：创建空间配置"/);
  assert.doesNotMatch(runningMarkup, /dsh-wb-creation-failed/);
  const queued = renderToStaticMarkup(el(CreationRailEntry, { creation: { jobId: "c2", spaceId: "wait-one", displayName: "Wait", status: "queued", phase: "", message: "" }, layoutId: "x", onSelect: () => {} }));
  assert.match(queued, /Wait · 等待开始/);
  assert.match(queued, /data-creation-status="queued"/);
  const failed = renderToStaticMarkup(el(CreationRailEntry, { creation: { jobId: "c3", spaceId: "lost-one", displayName: "Lost", status: "failed", phase: "create", message: "", error: "install broke", icon: "whale" }, layoutId: "x", onSelect: () => {} }));
  assert.match(failed, /data-creation-status="failed"/);
  assert.match(failed, /Lost · 创建失败：install broke/);
  assert.match(failed, /dsh-wb-creation-failed/);
  const dialog = renderToStaticMarkup(el(CreationFailureDialog, { creation: { jobId: "c3", spaceId: "lost-one", displayName: "Lost", status: "failed", phase: "create", message: "", error: "install broke" }, onView: () => {}, onDismiss: () => {}, onClose: () => {} }));
  assert.match(dialog, /空间「Lost」创建失败/);
  assert.match(dialog, /install broke/);
  assert.match(dialog, /查看任务/);
  assert.match(dialog, /移除/);
  assert.doesNotMatch(dialog, /class="dsh-host-action danger"/);
});


type WebFixtureOptions = {
  origin?: string;
  managerId?: string | null;
  capabilities?: { spaceActions: boolean; serviceControl: boolean };
  roleUnavailable?: boolean;
  portalTarget?: WorkbenchGuideApi["portalTarget"];
  spaceActions?: boolean;
};

function webFixture(options: WebFixtureOptions = {}) {
  const portalOrigin = "http://127.0.0.1:3088";
  const calls: string[] = [], posted: Array<Record<string, unknown>> = [], frames: Array<{ src: string; frame: PortalFrame }> = [];
  const listeners = new Set<(event: { source: unknown; origin: string; data: unknown }) => void>();
  const reports: Array<Record<string, unknown>> = [];
  const timers = new Map<number, () => void>(); let clock = 0;
  const frameWindow = { postMessage: (value: unknown) => posted.push(value as Record<string, unknown>) };
  const removed: boolean[] = [];
  const env: WebPortalEnvironment = {
    origin: () => options.origin ?? parentOrigin,
    channel: () => channel,
    setTimeout: fn => { timers.set(++clock, fn); return clock as never; },
    clearTimeout: id => { timers.delete(id as never); },
    listen: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    createFrame: (_container, src) => {
      const frame: PortalFrame = { contentWindow: frameWindow, focus() {}, remove() { removed.push(true); } };
      frames.push({ src, frame }); return frame;
    },
  };
  const capabilities = options.capabilities ?? { spaceActions: true, serviceControl: false };
  const guide: WorkbenchGuideApi = {
    role: async () => { calls.push("role"); return { role: "workspace" as const, profileId: "web", capabilities,
      managerId: options.managerId === undefined ? "spaces-hub" : options.managerId,
      unavailable: options.roleUnavailable === true, reasons: options.roleUnavailable ? ["role unavailable"] : [] }; },
    bootstrap: async () => { throw new Error("not used"); },
    returnTarget: async () => { throw new Error("not used"); },
    initialize: async () => { calls.push("initialize"); return { ok: true, connected: true, unavailable: false, origin: portalOrigin, path: null, managerId: "spaces-hub", reasons: [] }; },
    portalTarget: options.portalTarget ?? (async () => { calls.push("portalTarget"); return { available: true, unavailable: false, origin: portalOrigin, path: "/portal-bootstrap/" + "a".repeat(32), reasons: [] }; }),
    reportClientFailure: async report => { reports.push(report as unknown as Record<string, unknown>); return { recorded: true }; },
  };
  if (options.spaceActions !== false) {
    guide.spaceAction = async request => { calls.push(`spaceAction:${request.action}:${request.spaceId}`); return { ...inventory, spaces: inventory.spaces.map(row => row.id === request.spaceId ? { ...row, status: "running" } : row) }; };
    guide.spaceActivity = async () => ({ activity: "idle", generation: 2 });
  }
  const controller = new WebHostController(guide, env);
  const container = {} as HTMLElement;
  const flush = async () => { for (let index = 0; index < 8; index += 1) await tick(); };
  const start = async () => { void controller.start(container); await flush(); };
  const message = (data: object) => {
    for (const listener of [...listeners]) listener({ source: frameWindow, origin: portalOrigin, data: { source: "dsh-spaces-portal", channel, ...data } });
  };
  return { controller, guide, calls, posted, frames, listeners, reports, timers, removed, container, flush, start, message, portalOrigin };
}

test("WebHostController fails terminally for unavailable role and unsupported origin", async () => {
  const unavailable = webFixture({ roleUnavailable: true });
  await unavailable.start();
  assert.equal(unavailable.controller.getSnapshot().phase, "failed");

  const unsupported = webFixture({ origin: "http://example.com" });
  await unsupported.start();
  assert.equal(unsupported.controller.getSnapshot().phase, "failed");
  assert.match(unsupported.controller.getSnapshot().detail ?? "", /127\.0\.0\.1/);
});

test("WebHostController initializes, creates the portal frame and opens settings after first state", async () => {
  const f = webFixture({ managerId: null });
  await f.start();
  assert.equal(f.controller.getSnapshot().phase, "initialize");
  assert.equal(f.controller.phaseNeedsAction, true);
  void f.controller.initialize(); await f.flush();
  assert.deepEqual(f.calls, ["role", "initialize", "portalTarget"]);
  assert.equal(f.frames.length, 1);
  assert.match(f.frames[0].src, /^http:\/\/127\.0\.0\.1:3088\/portal-bootstrap\/[a-z0-9_-]{32}$/);
  assert.equal(f.controller.getSnapshot().phase, "connecting");
  f.message({ type: "state", snapshot: inventory });
  assert.equal(f.controller.getSnapshot().phase, "ready");
  assert.equal(f.posted.some(row => row.type === "select" && row.target === "@settings"), true);
});

test("WebHostController rejects invalid portal targets and times out portal entry", async () => {
  const invalid = webFixture({ portalTarget: async () => ({ available: true, unavailable: false, origin: "http://example.com", path: "/portal-bootstrap/" + "a".repeat(32), reasons: ["bad target"] }) });
  await invalid.start();
  assert.equal(invalid.controller.getSnapshot().phase, "failed");

  const timeout = webFixture();
  await timeout.start();
  assert.equal(timeout.controller.getSnapshot().phase, "connecting");
  assert.equal(timeout.timers.size, 1);
  for (const fire of [...timeout.timers.values()]) fire();
  assert.equal(timeout.controller.getSnapshot().phase, "failed");
  assert.equal(timeout.controller.getSnapshot().portalFailure?.reason, "portal-entry-timeout");
});

test("WebHostController selection protocol handles running targets, rejection, failure and epoch changes", async () => {
  const f = webFixture();
  await f.start();
  f.message({ type: "state", snapshot: inventory });
  f.controller.select("alpha");
  const select = f.posted.at(-1) as { type?: string; requestId?: number; target?: string; targetGeneration?: number };
  assert.equal(select.type, "select");
  assert.equal(select.target, "alpha");
  assert.equal(select.targetGeneration, 1);
  f.message({ type: "selected", requestId: select.requestId, target: "alpha" });
  assert.equal(f.controller.getSnapshot().selected, "alpha");
  assert.equal(f.controller.getSnapshot().phase, "ready");

  f.controller.select("@settings");
  const settingsSelect = f.posted.at(-1) as { requestId?: number; target?: string };
  f.message({ type: "selection-failed", requestId: settingsSelect.requestId, target: settingsSelect.target });
  assert.equal(f.controller.getSnapshot().phase, "ready");
  assert.equal(f.controller.getSnapshot().guide, true);
  assert.equal(f.controller.getSnapshot().error !== null, true);

  f.message({ type: "failed", failure: { reason: "manager-disconnected" } });
  assert.equal(f.controller.getSnapshot().phase, "failed");
  assert.equal(f.controller.getSnapshot().portalFailure?.reason, "manager-disconnected");
  assert.equal(f.reports.at(-1)?.surface, "portable-host");

  const epochChange = webFixture();
  await epochChange.start();
  epochChange.message({ type: "state", snapshot: inventory });
  epochChange.message({ type: "state", snapshot: { ...inventory, serviceEpoch: "ef".repeat(32) } });
  assert.equal(epochChange.controller.getSnapshot().phase, "failed");
  assert.equal(epochChange.controller.getSnapshot().portalFailure?.reason, "service-changed");
});

test("WebHostController selection deadline is terminal", async () => {
  const f = webFixture();
  await f.start();
  f.message({ type: "state", snapshot: inventory });
  const originalSetTimeout = globalThis.setTimeout;
  let deadline: (() => void) | null = null;
  (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 45_000) { deadline = fn; return 999001 as never; }
    return originalSetTimeout(fn, ms);
  }) as typeof setTimeout;
  try { f.controller.select("alpha"); } finally { (globalThis as { setTimeout: typeof setTimeout }).setTimeout = originalSetTimeout; }
  assert.equal(typeof deadline, "function");
  deadline!();
  assert.equal(f.controller.getSnapshot().phase, "failed");
  assert.equal(f.reports.at(-1)?.stage, "selection-timeout");
});

test("WebHostController starts a stopped child only when spaceActions capability allows it", async () => {
  const allowed = webFixture();
  await allowed.start();
  allowed.message({ type: "state", snapshot: inventory });
  allowed.controller.select("beta");
  await allowed.flush();
  assert.deepEqual(allowed.calls.filter(call => call.startsWith("spaceAction")), ["spaceAction:open:beta"]);
  assert.equal(allowed.posted.some(row => row.type === "select" && row.target === "beta"), true);

  const denied = webFixture({ capabilities: { spaceActions: false, serviceControl: false }, spaceActions: false });
  await denied.start();
  denied.message({ type: "state", snapshot: inventory });
  denied.controller.select("beta");
  assert.equal(denied.calls.some(call => call.startsWith("spaceAction")), false);
  assert.equal(denied.controller.getSnapshot().phase, "ready");
  assert.equal(denied.controller.getSnapshot().guide, true);
  assert.equal(denied.controller.getSnapshot().error !== null, true);
});

test("WebHostController initialize keeps a pending create intent until the host is ready", async () => {
  const f = webFixture({ managerId: null });
  await f.start();
  assert.equal(f.controller.getSnapshot().phase, "initialize");
  f.controller.openCreate();
  assert.equal(f.controller.getSnapshot().navigationIntent, "create");
  void f.controller.initialize(); await f.flush();
  assert.equal(f.controller.getSnapshot().navigationIntent, "create");
  assert.equal(f.controller.getSnapshot().phase, "connecting");
  f.message({ type: "state", snapshot: inventory });
  assert.equal(f.controller.getSnapshot().phase, "ready");
  const select = f.posted.find(row => row.type === "select" && row.target === "@settings") as { type?: string; requestId?: number; target?: string } | undefined;
  assert.equal(select?.type, "select");
  f.message({ type: "selected", requestId: select!.requestId, target: "@settings" });
  const create = f.posted.at(-1) as { type?: string; intent?: string };
  assert.equal(create.type, "intent");
  assert.equal(create.intent, "create");
});

test("WebHostController hands over create and detail intents after settings selection", async () => {
  const f = webFixture();
  await f.start();
  f.message({ type: "state", snapshot: inventory });
  f.controller.openCreate();
  const select = f.posted.at(-1) as { type?: string; requestId?: number; target?: string };
  assert.equal(select.type, "select");
  assert.equal(select.target, "@settings");
  f.message({ type: "selected", requestId: select.requestId, target: "@settings" });
  const create = f.posted.at(-1) as { type?: string; intent?: string; requestId?: number };
  assert.equal(create.type, "intent");
  assert.equal(create.intent, "create");

  f.controller.openSpaceSettings("alpha");
  const detail = f.posted.at(-1) as { type?: string; intent?: string; spaceId?: string; requestId?: number };
  assert.equal(detail.type, "intent");
  assert.equal(detail.intent, "detail");
  assert.equal(detail.spaceId, "alpha");
  assert.equal((detail.requestId ?? 0) > (create.requestId ?? 0), true);
});

test("WebHostController stop removes the portal frame and message listener", async () => {
  const f = webFixture();
  await f.start();
  f.message({ type: "state", snapshot: inventory });
  assert.equal(f.listeners.size, 1);
  f.controller.stop();
  assert.equal(f.removed.length, 1);
  assert.equal(f.listeners.size, 0);
});
