import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDiagnosticLogger } from "../../src/adapters/node/diagnostics/rotating-log.ts";
import { currentOperationDetails } from "../../src/adapters/node/diagnostics/operation-log.ts";
import { afterEach, describe, test } from "node:test";
import {
  bindInitialLoopbackHttp,
  isForbiddenFetchPort,
  startWorkbenchHttp,
  type WorkbenchHttpRuntime,
} from "../../src/adapters/node/server/workbench-http.ts";

const HOST = "127.0.0.1";
const FETCH_BLOCKED_PORTS = [
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512,
  513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719,
  1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697,
  10080,
] as const;
const INITIAL_BIND_ATTEMPTS = 8;
const BLOCKED_PROBE_PORTS = [1720, 1719, 1723, 2049, 3659, 4045, 4190, 6566, 10080] as const;

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close().catch(() => undefined);
  }
});

function runtime(originOf: () => string): WorkbenchHttpRuntime {
  return {
    cookieName: () => "dsh-auth-test",
    sessionCookie: () => "session",
    sessionEquals: (value) => value === "session",
    consumeBootstrapToken: () => false,
    hostBearerEquals: (value) => value === "test-bearer",
    supervisorOrigin: originOf,
    managerOrigin: () => null,
    isWorkspaceOrigin: () => false,
    dispatch: async () => ({ ok: true }),
    workbenchSurface: () => null,
    viewEntry: async () => ({ status: 404, message: "missing" }),
    mintHandoff: () => "",
    readWorkbenchAppAsset: () => null,
    readWorkbenchStaticAsset: () => null,
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      server.close();
      resolve();
      return;
    }
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function listenLoopback(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, HOST, () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("expected 127.0.0.1 bind"));
        return;
      }
      resolve(address.port);
    });
  });
}

async function fetchState(origin: string): Promise<Response> {
  return fetch(`${origin}/api/workbench/state`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test-bearer" },
    body: "{}",
  });
}

test("local profile cookie headers remain bounded without bypassing authentication or Origin", async () => {
  let origin = "";
  let dispatched = 0;
  const host = runtime(() => origin);
  host.dispatch = async () => { dispatched++; return { accepted: true }; };
  const started = await startWorkbenchHttp(host);
  origin = started.origin;
  closers.push(started.close);
  const filler = `other-profile=${"a".repeat(24 * 1024)}`;
  const send = (cookie: string, requestOrigin = origin) => fetch(`${origin}/api/workbench/state`, {
    method: "POST", headers: { "content-type": "application/json", origin: requestOrigin, cookie }, body: "{}",
  });
  const accepted = await send(`dsh-auth-test=session; ${filler}`);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).ok, true);
  assert.equal(dispatched, 1);
  const unauthenticated = await send(filler);
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.arrayBuffer();
  const foreign = await send(`dsh-auth-test=session; ${filler}`, "http://foreign.example");
  assert.equal(foreign.status, 403);
  await foreign.arrayBuffer();
  const oversized = await send(`dsh-auth-test=session; other-profile=${"a".repeat(70 * 1024)}`);
  assert.equal(oversized.status, 431);
  await oversized.arrayBuffer();
  assert.equal(dispatched, 1);
});

test("a real management HTTP request shares its operationId with dispatched steps", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-http-log-"));
  let origin = "";
  const host = runtime(() => origin);
  host.diagnosticLog = createDiagnosticLogger(home, "supervisor");
  host.dispatch = async () => {
    host.diagnosticLog?.info("test.dispatched", "Dispatched under an HTTP request.", currentOperationDetails());
    return { accepted: true };
  };
  const started = await startWorkbenchHttp(host);
  origin = started.origin;
  closers.push(started.close);
  try {
    const response = await fetch(`${origin}/api/workbench/backups`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-bearer" },
      body: "{}",
    });
    assert.equal(response.status, 200);
    const rows = readFileSync(join(home, ".dsh-spaces-control", "logs", "supervisor.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { event?: string; context?: { operationId?: string; request?: string } });
    const dispatched = rows.find(row => row.event === "test.dispatched");
    const http = rows.find(row => row.event === "http.completed");
    assert.ok(dispatched?.context?.operationId);
    assert.equal(http?.context?.operationId, dispatched.context?.operationId);
    assert.equal(http?.context?.request, dispatched.context?.operationId);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a polled read stays silent while its failure still logs", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-http-quiet-"));
  let origin = "";
  let fail = false;
  const host = runtime(() => origin);
  host.diagnosticLog = createDiagnosticLogger(home, "supervisor");
  host.dispatch = async () => {
    if (fail) throw new Error("not ready");
    return { accepted: true };
  };
  const started = await startWorkbenchHttp(host);
  origin = started.origin;
  closers.push(started.close);
  try {
    const ok = await fetchState(origin);
    assert.equal(ok.status, 200);
    await ok.arrayBuffer();
    fail = true;
    const bad = await fetchState(origin);
    assert.equal(bad.status, 200);
    await bad.arrayBuffer();
    const rows = readFileSync(join(home, ".dsh-spaces-control", "logs", "supervisor.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { event?: string });
    assert.equal(rows.some(row => row.event === "http.completed"), false);
    assert.equal(rows.filter(row => row.event === "http.failed").length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

async function freeBlockedPort(): Promise<number> {
  for (const port of BLOCKED_PROBE_PORTS) {
    const probe = createServer();
    try {
      await listenLoopback(probe, port);
      await closeServer(probe);
      return port;
    } catch {
      await closeServer(probe).catch(() => undefined);
    }
  }
  throw new Error("no free WHATWG-blocked loopback port for the test");
}

async function freeAllowedPort(): Promise<number> {
  for (let attempt = 0; attempt < INITIAL_BIND_ATTEMPTS; attempt += 1) {
    const probe = createServer();
    try {
      const port = await listenLoopback(probe, 0);
      await closeServer(probe);
      if (!isForbiddenFetchPort(port)) return port;
    } catch (error) {
      await closeServer(probe).catch(() => undefined);
      throw error;
    }
  }
  throw new Error("could not sample an allowed loopback port");
}

function scriptedBinds(ports: number[]) {
  const remaining = [...ports];
  const closedPorts: number[] = [];
  const live = new Set<Server>();
  let opens = 0;
  return {
    remaining,
    closedPorts,
    live,
    get opens() {
      return opens;
    },
    open(): Server {
      const forced = remaining.shift();
      if (forced === undefined) throw new Error("unexpected extra bind attempt");
      opens += 1;
      const server = createServer();
      server.listen = ((...args: unknown[]) => {
        assert.equal(args[0], 0);
        const callback = args.find((arg) => typeof arg === "function") as (() => void) | undefined;
        server.address = () => ({ port: forced, family: "IPv4", address: HOST });
        process.nextTick(() => callback?.());
        return server;
      }) as Server["listen"];
      const close = server.close.bind(server);
      server.close = ((callback?: (error?: Error) => void) => {
        closedPorts.push(forced);
        live.delete(server);
        return close(callback);
      }) as Server["close"];
      live.add(server);
      return server;
    },
  };
}

async function occupyAllowedPort(): Promise<{ server: Server; port: number }> {
  for (let attempt = 0; attempt < INITIAL_BIND_ATTEMPTS; attempt += 1) {
    const server = createServer();
    try {
      const port = await listenLoopback(server, 0);
      if (!isForbiddenFetchPort(port)) return { server, port };
      await closeServer(server);
    } catch (error) {
      await closeServer(server).catch(() => undefined);
      throw error;
    }
  }
  throw new Error("could not occupy an allowed loopback port");
}

describe("workbench-http ports", { concurrency: 1 }, () => {
  test("WHATWG Fetch blocked-port set includes 1720 and the verified official list", () => {
    for (const port of FETCH_BLOCKED_PORTS) assert.equal(isForbiddenFetchPort(port), true);
    assert.equal(isForbiddenFetchPort(1720), true);
    for (const port of [80, 443, 3000, 8080, 5173, 18765, 49152]) {
      assert.equal(isForbiddenFetchPort(port), false);
    }
  });

  test("Node fetch refuses WHATWG blocked ports such as 1720 with cause bad port", async () => {
    const error = await fetch(`http://${HOST}:1720/`).then(
      () => {
        throw new Error("expected fetch to refuse port 1720");
      },
      (cause: unknown) => cause,
    );
    assert.ok(error instanceof Error);
    assert.equal(error.message, "fetch failed");
    const cause = (error as { cause?: { message?: string } }).cause;
    assert.equal(cause?.message, "bad port");
  });

  test("explicit blocked port rejects before listen, publish, or mutation", async () => {
    const blocked = await freeBlockedPort();
    let opened = 0;
    await assert.rejects(
      () => bindInitialLoopbackHttp(() => {
        opened += 1;
        return createServer();
      }, blocked),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(`port ${blocked}`));
        assert.match(error.message, /fetch\.spec\.whatwg\.org\/#port-blocking/);
        return true;
      },
    );
    assert.equal(opened, 0);

    let origin = "unset";
    await assert.rejects(
      () => startWorkbenchHttp(runtime(() => origin), blocked),
      /blocked by Fetch/,
    );
    assert.equal(origin, "unset");

    const probe = createServer();
    closers.push(() => closeServer(probe));
    const rebound = await listenLoopback(probe, blocked);
    assert.equal(rebound, blocked);
  });

  test("allowed explicit port keeps identity and origin is reachable", async () => {
    const port = await freeAllowedPort();
    let origin = "";
    const http = await startWorkbenchHttp(runtime(() => origin), port);
    closers.push(() => http.close());
    origin = http.origin;
    assert.equal(origin, `http://${HOST}:${port}`);
    assert.equal(isForbiddenFetchPort(Number(new URL(origin).port)), false);
    const response = await fetchState(origin);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok?: boolean };
    assert.equal(body.ok, true);
  });

  test("automatic port 0 publishes a fetchable origin that is not a blocked port", async () => {
    let origin = "";
    const http = await startWorkbenchHttp(runtime(() => origin), 0);
    closers.push(() => http.close());
    origin = http.origin;
    const port = Number(new URL(origin).port);
    assert.equal(Number.isInteger(port), true);
    assert.equal(isForbiddenFetchPort(port), false);
    const response = await fetchState(origin);
    assert.equal(response.status, 200);
  });

  test("explicit EADDRINUSE fails immediately without switching ports", async () => {
    const occupant = await occupyAllowedPort();
    closers.push(() => closeServer(occupant.server));
    let origin = "unset";
    await assert.rejects(
      () => startWorkbenchHttp(runtime(() => origin), occupant.port),
      (error: unknown) => {
        assert.equal((error as NodeJS.ErrnoException).code, "EADDRINUSE");
        return true;
      },
    );
    assert.equal(origin, "unset");
    assert.equal(occupant.server.listening, true);
    assert.equal((occupant.server.address() as { port: number }).port, occupant.port);
  });

  test("automatic allocation closes a blocked first assignment and keeps a later safe port", async () => {
    const scripted = scriptedBinds([1720, 49152]);
    const bound = await bindInitialLoopbackHttp(() => scripted.open(), 0);
    closers.push(() => closeServer(bound.server));
    assert.equal(bound.port, 49152);
    assert.equal(isForbiddenFetchPort(bound.port), false);
    assert.deepEqual(scripted.closedPorts, [1720]);
    assert.equal(scripted.live.size, 1);
    assert.equal(scripted.live.has(bound.server), true);
    assert.equal(scripted.opens, 2);
  });

  test("automatic allocation exhaustion closes every unexposed listener and does not take a later safe port", async () => {
    const blocked = Array.from({ length: INITIAL_BIND_ATTEMPTS }, () => 1720);
    const scripted = scriptedBinds([...blocked, 49152]);
    await assert.rejects(
      () => bindInitialLoopbackHttp(() => scripted.open(), 0),
      /browser-safe loopback port/,
    );
    assert.equal(scripted.opens, INITIAL_BIND_ATTEMPTS);
    assert.equal(scripted.closedPorts.length, INITIAL_BIND_ATTEMPTS);
    assert.deepEqual(scripted.closedPorts, blocked);
    assert.equal(scripted.live.size, 0);
    assert.deepEqual(scripted.remaining, [49152]);
  });

  test("listen errors on port 0 fail immediately without further candidates", async () => {
    let opens = 0;
    await assert.rejects(
      () =>
        bindInitialLoopbackHttp(() => {
          opens += 1;
          const server = createServer();
          server.listen = ((port: number, _host?: string, _callback?: () => void) => {
            assert.equal(port, 0);
            const error = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
            process.nextTick(() => server.emit("error", error));
            return server;
          }) as Server["listen"];
          return server;
        }, 0),
      (error: unknown) => {
        assert.equal((error as NodeJS.ErrnoException).code, "EADDRINUSE");
        return true;
      },
    );
    assert.equal(opens, 1);
  });
});

test("cookie requests reject present invalid Origin before dispatch",async()=>{
 let origin="";const rt=runtime(()=>origin);let dispatched=0;rt.dispatch=async()=>{dispatched++;return{};};
 const started=await startWorkbenchHttp(rt);origin=started.origin;closers.push(started.close);
 for(const o of ["https://foreign.example","null","http://localhost:1234","http://user:pass@127.0.0.1:1234","http://127.0.0.1:1234/path"]){
  const r=await fetch(origin+"/api/workbench/state",{method:"POST",headers:{Cookie:"dsh-auth-test=session",Origin:o,"Content-Type":"application/json"},body:"{}"});
  assert.equal(r.status,403,o);
 }assert.equal(dispatched,0);
 const accepted=await fetch(origin+"/api/workbench/state",{method:"POST",headers:{Cookie:"dsh-auth-test=session",Origin:origin,"Content-Type":"application/json"},body:"{}"});assert.equal(accepted.status,200);assert.equal(dispatched,1);
});

test("native bootstrap goes directly to the authenticated portal without an open redirect", async () => {
  let origin = "", consumed = 0;
  const rt = runtime(() => origin), tokens = new Set(["first", "ordinary"]);
  rt.consumeBootstrapToken = token => { if (!tokens.delete(token)) return false; consumed++; return true; };
  rt.managerOrigin = () => "http://127.0.0.1:3091";
  const server = await startWorkbenchHttp(rt); origin = server.origin; closers.push(server.close);
  const channel = "a".repeat(32);
  for (const query of ["native=", "native=https://evil.example", "native=../", `native=${channel}&native=${channel}`]) {
    assert.equal((await fetch(`${origin}/bootstrap/first?${query}`, { redirect: "manual" })).status, 400);
  }
  assert.equal(consumed, 0);
  assert.equal((await fetch(`${origin}/bootstrap/first?native=${channel}`, { headers: { "sec-fetch-site": "cross-site" }, redirect: "manual" })).status, 403);
  const result = await fetch(`${origin}/bootstrap/first?native=${channel}`, { redirect: "manual" });
  assert.equal(result.status, 303); assert.equal(result.headers.get("location"), `/native/${channel}`);
  assert.match(result.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict/);
  assert.equal((await fetch(`${origin}/bootstrap/first?native=${channel}`, { redirect: "manual" })).status, 401);
  assert.equal((await fetch(`${origin}/native/${channel}`)).status, 403);
  assert.equal((await fetch(`${origin}/native/${channel}`, { headers: { cookie: "dsh-auth-test=session" } })).status, 200);
  const ordinary = await fetch(`${origin}/bootstrap/ordinary`, { redirect: "manual" });
  assert.equal(ordinary.headers.get("location"), "/");
});

test("the supervisor HTTP server keeps 65 s of keep-alive headroom for ordinary reads", async () => {
  let origin = "";
  const started = await startWorkbenchHttp(runtime(() => origin));
  origin = started.origin;
  closers.push(started.close);
  assert.equal(started.server.keepAliveTimeout, 65_000);
});

type SseFrame = { event: string; data: unknown };

function sseReader(response: Response): { next: () => Promise<SseFrame | null>; close: () => Promise<void> } {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const parse = (): SseFrame | null => {
    const end = buffer.indexOf("\n\n");
    if (end === -1) return null;
    const raw = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    let event = "", data = "";
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trimStart();
      if (line.startsWith("data:")) data = line.slice(5).trimStart();
    }
    return { event, data: JSON.parse(data) };
  };
  return {
    next: async () => {
      for (;;) {
        const frame = parse();
        if (frame) return frame;
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    close: async () => {
      await reader.cancel().catch(() => undefined);
    },
  };
}

function stateBody(value: number, jobs: unknown[] = []) {
  return { protocolVersion: 2, value, jobs };
}

async function openEvents(origin: string, headers: Record<string, string> = { authorization: "Bearer test-bearer" }): Promise<Response> {
  return fetch(`${origin}/api/workbench/events`, { headers: { accept: "text/event-stream", ...headers } });
}

test("workbench events stream sends current state once, pushes changes, and sends heartbeats", async () => {
  let origin = "", value = 1;
  const host = runtime(() => origin);
  host.dispatch = async () => stateBody(value);
  const started = await startWorkbenchHttp(host, 0, { events: { tickMs: 10, activeTickMs: 5, heartbeatMs: 25 } });
  origin = started.origin;
  closers.push(started.close);
  const response = await openEvents(origin);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const stream = sseReader(response);
  const first = await stream.next();
  assert.equal(first?.event, "state");
  assert.equal((first?.data as { value: number }).value, 1);
  await new Promise(resolve => setTimeout(resolve, 35));
  value = 2;
  const frames: SseFrame[] = [];
  for (let index = 0; index < 6; index += 1) frames.push((await stream.next())!);
  assert.equal(frames.some(frame => frame.event === "state" && (frame.data as { value: number }).value === 2), true);
  assert.equal(frames.some(frame => frame.event === "ping"), true);
  assert.equal(frames.filter(frame => frame.event === "state").length, 1);
  await stream.close();
});

test("a subscriber joining during a read shares that read as its first state", async () => {
  let origin = "", reads = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const host = runtime(() => origin);
  host.dispatch = async () => {
    reads += 1;
    await gate;
    return stateBody(1);
  };
  const started = await startWorkbenchHttp(host, 0, { events: { tickMs: 1_000, heartbeatMs: 5 } });
  origin = started.origin;
  closers.push(started.close);
  const firstResponsePromise = openEvents(origin);
  for (let attempt = 0; attempt < 50 && reads === 0; attempt += 1) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(reads, 1);
  const secondResponsePromise = openEvents(origin);
  await new Promise(resolve => setTimeout(resolve, 10));
  release();
  const [firstResponse, secondResponse] = await Promise.all([firstResponsePromise, secondResponsePromise]);
  const first = sseReader(firstResponse), second = sseReader(secondResponse);
  assert.equal((await first.next())?.event, "state");
  assert.equal((await second.next())?.event, "state");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(reads, 1, "the coalesced read is not duplicated for the joining subscriber");
  await first.close();
  await second.close();
});

test("workbench events share one read per tick across subscribers", async () => {
  let origin = "", reads = 0;
  const host = runtime(() => origin);
  host.dispatch = async () => { reads += 1; return stateBody(1); };
  const started = await startWorkbenchHttp(host, 0, { events: { tickMs: 15, heartbeatMs: 1_000 } });
  origin = started.origin;
  closers.push(started.close);
  const firstResponse = await openEvents(origin);
  const secondResponse = await openEvents(origin);
  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  const first = sseReader(firstResponse), second = sseReader(secondResponse);
  await first.next();
  await second.next();
  const baseline = reads;
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.ok(reads - baseline >= 2, `expected repeated ticks, got ${reads - baseline}`);
  assert.ok(reads - baseline <= 5, `reads were duplicated across subscribers: ${reads - baseline}`);
  await first.close();
  await second.close();
});

test("workbench events enforce authentication, method, and subscriber cap", async () => {
  let origin = "";
  const host = runtime(() => origin);
  const started = await startWorkbenchHttp(host, 0, { events: { maxSubscribers: 1, heartbeatMs: 1_000 } });
  origin = started.origin;
  closers.push(started.close);
  assert.equal((await openEvents(origin, {})).status, 401);
  assert.equal((await fetch(`${origin}/api/workbench/events`, { method: "POST" })).status, 405);
  const first = await openEvents(origin);
  assert.equal(first.status, 200);
  assert.equal((await openEvents(origin)).status, 503);
  await first.body?.cancel();
});

test("workbench events reject a workspace cookie Origin before streaming", async () => {
  let origin = "";
  const host = runtime(() => origin);
  host.isWorkspaceOrigin = value => value === "http://workspace.example";
  const started = await startWorkbenchHttp(host);
  origin = started.origin;
  closers.push(started.close);
  const response = await fetch(`${origin}/api/workbench/events`, {
    headers: { cookie: "dsh-auth-test=session", origin: "http://workspace.example" },
  });
  assert.equal(response.status, 403);
  await response.arrayBuffer();
});

test("a workbench events read failure sends one error event and ends", async () => {
  let origin = "";
  const host = runtime(() => origin);
  host.dispatch = async () => { throw Object.assign(new Error("state unavailable"), { code: "workbench/unavailable" }); };
  const started = await startWorkbenchHttp(host, 0, { events: { heartbeatMs: 1_000 } });
  origin = started.origin;
  closers.push(started.close);
  const response = await openEvents(origin);
  assert.equal(response.status, 200);
  const stream = sseReader(response);
  const frame = await stream.next();
  assert.equal(frame?.event, "error");
  assert.equal((frame?.data as { code?: string }).code, "workbench/unavailable");
  assert.equal(await stream.next(), null);
});

test("workbench http close ends an open events stream", async () => {
  let origin = "";
  const host = runtime(() => origin);
  host.dispatch = async () => stateBody(1);
  const started = await startWorkbenchHttp(host, 0, { events: { heartbeatMs: 1_000 } });
  origin = started.origin;
  const response = await openEvents(origin);
  assert.equal(response.status, 200);
  const stream = sseReader(response);
  assert.equal((await stream.next())?.event, "state");
  const ended = stream.next();
  await started.close();
  assert.equal(await ended, null);
});

function postNavDiag(origin: string, body: string, headers: Record<string, string> = {}) {
  return fetch(`${origin}/api/workbench/nav-diag`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

function navDiagPayload(overrides: Record<string, unknown> = {}) {
  return {
    channel: "b".repeat(32),
    records: [
      { v: 1, src: "portal", seq: 1, t: 0, ev: "document-start" },
      { v: 1, src: "bootstrap", seq: 2, t: 1, ev: "replace-call" },
    ],
    ...overrides,
  };
}

test("workbench nav diagnostics write one sanitized supervisor log entry", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-nav-diag-log-"));
  let origin = "";
  const host = runtime(() => origin);
  host.diagnosticLog = createDiagnosticLogger(home, "supervisor");
  const started = await startWorkbenchHttp(host, 0);
  origin = started.origin;
  closers.push(started.close);
  try {
    const response = await postNavDiag(origin, JSON.stringify(navDiagPayload()), { cookie: "dsh-auth-test=session" });
    assert.equal(response.status, 204);
    await response.arrayBuffer();
    const rows = readFileSync(join(home, ".dsh-spaces-control", "logs", "supervisor.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { event?: string; context?: Record<string, unknown> });
    const entry = rows.find(row => row.event === "portal.nav-diag");
    assert.ok(entry);
    assert.equal(entry.context?.channel, "b".repeat(32));
    assert.deepEqual(entry.context?.records, navDiagPayload().records);
    assert.equal(rows.some(row => row.event === "http.completed"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("workbench nav diagnostics enforce authentication and workspace Origin denial", async () => {
  let origin = "";
  const workspaceOrigin = "http://127.0.0.1:39999";
  const host = runtime(() => origin);
  host.isWorkspaceOrigin = value => value === workspaceOrigin;
  const started = await startWorkbenchHttp(host, 0);
  origin = started.origin;
  closers.push(started.close);
  const body = JSON.stringify(navDiagPayload());
  const unauthenticated = await postNavDiag(origin, body);
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.arrayBuffer();
  const workspace = await postNavDiag(origin, body, { cookie: "dsh-auth-test=session", origin: workspaceOrigin });
  assert.equal(workspace.status, 403);
  await workspace.arrayBuffer();
});

test("workbench nav diagnostics reject malformed batches without logging", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-nav-diag-invalid-"));
  let origin = "";
  const host = runtime(() => origin);
  host.diagnosticLog = createDiagnosticLogger(home, "supervisor");
  const started = await startWorkbenchHttp(host, 0);
  origin = started.origin;
  closers.push(started.close);
  const auth = { authorization: "Bearer test-bearer" };
  try {
    const record = { v: 1, src: "portal", seq: 1, t: 0, ev: "document-start" };
    const invalid = [
      navDiagPayload({ channel: "not-a-channel" }),
      navDiagPayload({ extra: true }),
      navDiagPayload({ records: [] }),
      navDiagPayload({ records: Array.from({ length: 97 }, (_, seq) => ({ ...record, seq: seq + 1 })) }),
      navDiagPayload({ records: [{ ...record, src: "controller" }] }),
      navDiagPayload({ records: [{ ...record, ev: "unknown-event" }] }),
      navDiagPayload({ records: [JSON.stringify(record)] }),
    ];
    for (const payload of invalid) {
      const response = await postNavDiag(origin, JSON.stringify(payload), auth);
      assert.equal(response.status, 400, JSON.stringify(payload).slice(0, 120));
      assert.equal((await response.json()).error.code, "workbench/invalid-input");
    }
    const oversized = await postNavDiag(origin, JSON.stringify(navDiagPayload()) + " ".repeat(65 * 1024), auth);
    assert.equal(oversized.status, 413);
    await oversized.arrayBuffer();
    assert.throws(() => readFileSync(join(home, ".dsh-spaces-control", "logs", "supervisor.jsonl"), "utf8"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("workbench nav diagnostics chunk 96 maximal-field records without omitting evidence", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-nav-diag-parts-"));
  let origin = "";
  const host = runtime(() => origin);
  host.diagnosticLog = createDiagnosticLogger(home, "supervisor");
  const started = await startWorkbenchHttp(host, 0);
  origin = started.origin;
  closers.push(started.close);
  try {
    const maximal = Array.from({ length: 96 }, (_, index) => ({
      v: 1,
      src: "portal",
      seq: index + 1,
      t: 90_000,
      ev: "did-fail-load",
      isMainFrame: true,
      errorCode: -105,
      ignored: true,
      route: "loopback-other",
      hashKind: "service-stop-preview",
      targetKind: "settings",
    }));
    const response = await postNavDiag(origin, JSON.stringify({ channel: "b".repeat(32), records: maximal }), {
      authorization: "Bearer test-bearer",
    });
    assert.equal(response.status, 204);
    await response.arrayBuffer();
    const rows = readFileSync(join(home, ".dsh-spaces-control", "logs", "supervisor.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { event?: string; context?: Record<string, unknown> })
      .filter(row => row.event === "portal.nav-diag");
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(row => row.context?.part), [1, 2, 3]);
    assert.deepEqual(rows.map(row => row.context?.parts), [3, 3, 3]);
    assert.ok(rows.every(row => row.context?.omitted === undefined));
    const parts = rows.map(row => row.context?.records as Array<{ seq: number }>);
    assert.deepEqual(parts.map(part => part.length), [32, 32, 32]);
    assert.deepEqual(parts.flat().map(row => row.seq), Array.from({ length: 96 }, (_, index) => index + 1));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a one-record workbench nav diagnostic batch writes one part of one", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-spaces-nav-diag-one-"));
  let origin = "";
  const host = runtime(() => origin);
  host.diagnosticLog = createDiagnosticLogger(home, "supervisor");
  const started = await startWorkbenchHttp(host, 0);
  origin = started.origin;
  closers.push(started.close);
  try {
    const record = { v: 1, src: "bootstrap", seq: 1, t: 0, ev: "script-run" };
    const response = await postNavDiag(origin, JSON.stringify({ channel: null, records: [record] }), {
      authorization: "Bearer test-bearer",
    });
    assert.equal(response.status, 204);
    await response.arrayBuffer();
    const rows = readFileSync(join(home, ".dsh-spaces-control", "logs", "supervisor.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { event?: string; context?: Record<string, unknown> })
      .filter(row => row.event === "portal.nav-diag");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.context?.part, 1);
    assert.equal(rows[0]!.context?.parts, 1);
    assert.equal(rows[0]!.context?.omitted, undefined);
    assert.deepEqual(rows[0]!.context?.records, [record]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
