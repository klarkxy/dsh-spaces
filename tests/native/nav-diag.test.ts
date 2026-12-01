import assert from "node:assert/strict";
import { test } from "node:test";
import { Script } from "node:vm";
import { createNavDiag, navDiagPortalPrelude, parseNavDiag, type NavDiagRecord } from "../../src/shared/nav-diag.ts";

function emitter(source: string, rows: NavDiagRecord[]) {
  return createNavDiag(source, row => rows.push(row));
}

test("nav diagnosis drops raw urls, tokens, channels and non-whitelist fields", () => {
  const rows: NavDiagRecord[] = [];
  emitter("controller", rows)("user-select", {
    url: "http://user:secret-token@evil.example/path?channel=channel-secret#hash-secret",
    channel: "channel-secret", epoch: "e".repeat(64), lease: "lease-secret", spaceName: "private-space",
    message: "Bearer token", stack: "Error: secret-stack", token: "raw-token", hash: "#select/1/@settings",
    reason: "constructor", route: "toString", code: "workbench/not-a-code",
  });
  assert.equal(rows.length, 1);
  const text = JSON.stringify(rows[0]);
  for (const secret of ["secret-token", "channel-secret", "lease-secret", "private-space", "Bearer", "secret-stack",
    "hash-secret", "raw-token", "constructor", "toString", "evil.example", "not-a-code"]) {
    assert.equal(text.includes(secret), false, secret);
  }
  const row = rows[0]!;
  assert.equal(row.ev, "user-select");
  assert.equal(row.src, "controller");
  assert.equal(row.route, "other");
  assert.equal(row.hashKind, "other");
  assert.equal(row.reason, undefined);
  assert.equal(row.code, undefined);
});

test("nav diagnosis never writes to console", () => {
  const rows: NavDiagRecord[] = [];
  const prior = console.log;
  let calls = 0;
  console.log = (() => { calls++; }) as typeof console.log;
  try {
    const emit = emitter("portal", rows);
    emit("document-start");
    emit.end();
    emit("ready");
  } finally { console.log = prior; }
  assert.equal(calls, 0);
  assert.deepEqual(rows.map(row => row.ev), ["document-start"]);
});

test("nav diagnosis ignores inherited whitelist fields", () => {
  const extra = Object.create({ reason: "state-request", route: "bootstrap", targetKind: "settings", code: "workbench/failed" });
  extra.url = "http://127.0.0.1:3333/native/" + "ab".repeat(16);
  const rows: NavDiagRecord[] = [];
  emitter("controller", rows)("user-select", extra);
  const row = rows[0]!;
  assert.equal(row.route, "native-portal");
  assert.equal(row.reason, undefined);
  assert.equal(row.targetKind, undefined);
  assert.equal(row.code, undefined);
  assert.equal(JSON.stringify(row).includes("state-request"), false);
});

test("a throwing diagnostic getter does not escape and keeps the other whitelist fields", () => {
  let blew = false;
  const extra = Object.defineProperty({ targetKind: "settings" }, "url", {
    get() { blew = true; throw new Error("diagnostic probe"); },
  });
  const rows: NavDiagRecord[] = [];
  const emit = emitter("controller", rows);
  assert.doesNotThrow(() => emit("user-select", extra));
  assert.equal(blew, true);
  assert.equal(rows[0]!.targetKind, "settings");
  assert.equal(rows[0]!.route, undefined);
  assert.equal(JSON.stringify(rows[0]).includes("diagnostic probe"), false);
});

test("a throwing diagnostic sink does not escape from emit or end", () => {
  const emit = createNavDiag("portal", () => { throw new Error("disk full"); });
  assert.doesNotThrow(() => emit("document-start"));
  assert.doesNotThrow(() => emit.end());
  assert.doesNotThrow(() => emit("ready"));
});

test("elapsed time stays non-negative and monotonic from zero through a clock fault", () => {
  const marks = [0, 0, 12, 7, 40];
  let index = 0;
  const priorPerformance = globalThis.performance;
  const priorNow = Date.now;
  globalThis.performance = { now: () => marks[Math.min(index++, marks.length - 1)]! } as Performance;
  try {
    const rows: NavDiagRecord[] = [];
    const emit = emitter("controller", rows);
    for (let n = 0; n < marks.length; n++) emit("user-select");
    assert.deepEqual(rows.map(row => row.t), [0, 0, 12, 12, 40]);
    index = 0;
    globalThis.performance = { now: () => { throw new Error("performance down"); } } as unknown as Performance;
    Date.now = () => { throw new Error("date down"); };
    assert.doesNotThrow(() => emit("bridge-acquired"));
    const fault = rows.at(-1)!;
    assert.equal(fault.ev, "bridge-acquired");
    assert.ok(fault.t >= 40);
    assert.equal(JSON.stringify(rows).includes("performance down"), false);
    assert.equal(JSON.stringify(rows).includes("date down"), false);
  } finally {
    globalThis.performance = priorPerformance;
    Date.now = priorNow;
  }
});

test("navigation diagnosis keeps 96 records including truncation and then stays silent", () => {
  const rows: NavDiagRecord[] = [];
  const emit = emitter("bootstrap", rows);
  for (let n = 0; n < 200; n++) emit("script-run");
  emit("replace-call");
  emit.end();
  emit("ready");
  assert.equal(rows.length, 96);
  assert.equal(rows[94]!.ev, "script-run");
  assert.equal(rows[95]!.ev, "truncated");
  assert.equal(rows[95]!.seq, 96);
});

test("end stops later navigation diagnosis", () => {
  const rows: NavDiagRecord[] = [];
  const emit = emitter("controller", rows);
  emit("guest-created");
  emit.end();
  emit("guest-dom-ready");
  emit("ready");
  emit.end();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.ev, "guest-created");
});

test("parseNavDiag accepts objects and JSON strings but rejects unknown keys", () => {
  const rows: NavDiagRecord[] = [];
  emitter("controller", rows)("ready", { stage: "selection" });
  const row = rows[0]!;
  assert.deepEqual(parseNavDiag(row), row);
  assert.deepEqual(parseNavDiag(JSON.stringify(row)), row);
  assert.equal(row.stage, "selection");
  for (const value of [
    { ...row, url: "http://secret" },
    { ...row, token: "x" },
    { ...row, channel: "abc" },
    { ...row, hash: "#select/1/@settings" },
    'dsh-spaces-nav-diag {"v":1,"src":"controller","seq":1,"t":0,"ev":"ready"}',
  ]) assert.equal(parseNavDiag(value), null, JSON.stringify(value));
});

test("the portal prelude posts its first row without console or a global __name", () => {
  const posts: Array<{ url: string; options: Record<string, unknown> }> = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  let consoleCalls = 0;
  const context = {
    console: { log: () => { consoleCalls++; } },
    performance: { now: () => 1 },
    URL, Date, JSON,
    setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => undefined,
    fetch: (url: string, options: Record<string, unknown>) => {
      posts.push({ url, options });
      return Promise.resolve({ ok: true });
    },
  };
  assert.doesNotThrow(() => new Script(navDiagPortalPrelude("b".repeat(32))).runInNewContext(context));
  assert.equal(Object.hasOwn(context, "__name"), false);
  assert.equal(consoleCalls, 0);
  assert.equal(posts.length, 0);
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 500);
  timers[0]!.fn();
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.url, "/api/workbench/nav-diag");
  assert.equal(posts[0]!.options.method, "POST");
  assert.equal(posts[0]!.options.credentials, "include");
  assert.equal(posts[0]!.options.keepalive, true);
  const body = JSON.parse(String(posts[0]!.options.body));
  assert.equal(body.channel, "b".repeat(32));
  assert.equal(body.records.length, 1);
  assert.equal(body.records[0].src, "portal");
  assert.equal(body.records[0].ev, "document-start");

  const hostilePosts: unknown[] = [];
  const hostile = {
    ...context,
    setTimeout: () => 1,
    fetch: (...args: unknown[]) => { hostilePosts.push(args); return Promise.resolve({}); },
    __name: () => { throw new Error("global __name"); },
  };
  assert.doesNotThrow(() => new Script(navDiagPortalPrelude("b".repeat(32))).runInNewContext(hostile));
  assert.equal(JSON.stringify(hostilePosts).includes("global __name"), false);
});
