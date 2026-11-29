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

test("the supervisor HTTP server keeps 65 s of keep-alive headroom for active pollers", async () => {
  let origin = "";
  const started = await startWorkbenchHttp(runtime(() => origin));
  origin = started.origin;
  closers.push(started.close);
  assert.equal(started.server.keepAliveTimeout, 65_000);
});
