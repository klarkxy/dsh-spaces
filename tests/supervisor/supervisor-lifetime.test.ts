import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  bindSupervisorLifetime,
  requireHostChannel,
  type LifetimeDeps,
  type SupervisorStopTarget,
} from "../../packages/supervisor/src/lifetime.ts";

interface Call {
  method: string;
  args: Record<string, unknown>;
}

function fakeChannel(connected = true) {
  const emitter = new EventEmitter();
  return { connected, once: (event: string, listener: () => void) => emitter.once(event, listener), emitter };
}

function fakeDeps() {
  const calls: Call[] = [];
  const exited: number[] = [];
  const stderr: string[] = [];
  const deps: LifetimeDeps = {
    exit: (code) => { exited.push(code); },
    writeStderr: (text) => { stderr.push(text); },
    diagnostics: {
      recordNormalStop: (args: Record<string, unknown>) => { calls.push({ method: "recordNormalStop", args }); },
      recordFailure: (_error: unknown, args: Record<string, unknown>) => { calls.push({ method: "recordFailure", args }); },
    } as never,
  };
  return { calls, exited, stderr, deps };
}

function target(impl?: () => Promise<void>) {
  let closes = 0;
  const handle: SupervisorStopTarget = {
    close: async () => { closes++; await impl?.(); },
  };
  return { handle, closes: () => closes };
}

async function flushTurns(turns = 3): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test("requireHostChannel refuses missing or dead channels and returns a live one", () => {
  assert.throws(() => requireHostChannel(undefined), /launching host channel is missing/);
  assert.throws(() => requireHostChannel(fakeChannel(false)), /launching host channel is missing/);
  const live = fakeChannel(true);
  assert.equal(requireHostChannel(live), live);
});

test("host-exit and signal stops await close before recording normal stop", async () => {
  for (const scenario of [
    { kind: "host-exit", closeReason: "host-exit", diagnosticSignal: "host-exit" },
    { kind: "signal", closeReason: "signal", diagnosticSignal: "SIGTERM" },
  ] as const) {
    const channel = fakeChannel();
    const events: string[] = [];
    let finishClose: (() => void) | undefined;
    const handle: SupervisorStopTarget = {
      close: async (reason) => {
        events.push(`close:${reason ?? ""}`);
        await new Promise<void>((resolve) => {
          finishClose = () => {
            events.push("close resolved");
            resolve();
          };
        });
      },
    };
    const { calls, exited, deps } = fakeDeps();
    const lifetime = bindSupervisorLifetime({ handle: Promise.resolve(handle), hostChannel: channel, deps });
    if (scenario.kind === "host-exit") channel.emitter.emit("disconnect");
    else lifetime.onSignal("SIGTERM");
    await flushTurns();
    assert.deepEqual(events, [`close:${scenario.closeReason}`], scenario.kind);
    assert.deepEqual(calls, [], scenario.kind);
    assert.deepEqual(exited, [], scenario.kind);
    assert.ok(finishClose, scenario.kind);
    finishClose!();
    await flushTurns();
    assert.deepEqual(events, [`close:${scenario.closeReason}`, "close resolved"], scenario.kind);
    assert.deepEqual(calls, [{ method: "recordNormalStop", args: { exit: 0, signal: scenario.diagnosticSignal } }], scenario.kind);
    assert.deepEqual(exited, [0], scenario.kind);
  }
});

test("host disconnect closes once, records host-exit, and exits zero", async () => {
  const channel = fakeChannel();
  const { handle, closes } = target();
  const { calls, exited, deps } = fakeDeps();
  bindSupervisorLifetime({ handle: Promise.resolve(handle), hostChannel: channel, deps });
  channel.emitter.emit("disconnect");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closes(), 1);
  assert.deepEqual(exited, [0]);
  assert.deepEqual(calls, [{ method: "recordNormalStop", args: { exit: 0, signal: "host-exit" } }]);
});

test("disconnect before handle ready still stops once the handle resolves", async () => {
  const channel = fakeChannel();
  const { handle, closes } = target();
  const { exited, deps } = fakeDeps();
  let resolveHandle!: (value: SupervisorStopTarget) => void;
  const pending = new Promise<SupervisorStopTarget>((resolve) => { resolveHandle = resolve; });
  bindSupervisorLifetime({ handle: pending, hostChannel: channel, deps });
  channel.emitter.emit("disconnect");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closes(), 0);
  resolveHandle(handle);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(closes(), 1);
  assert.deepEqual(exited, [0]);
});

test("disconnect with a failing close records failure and exits one", async () => {
  const channel = fakeChannel();
  const { handle } = target(async () => { throw new Error("close blew up"); });
  const { calls, exited, stderr, deps } = fakeDeps();
  bindSupervisorLifetime({ handle: Promise.resolve(handle), hostChannel: channel, deps });
  channel.emitter.emit("disconnect");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(exited, [1]);
  assert.deepEqual(calls, [{ method: "recordFailure", args: { exit: 1, signal: "host-exit" } }]);
  assert.match(stderr.join(""), /close blew up/);
});

test("signal with a failing close keeps the existing exit-1 behavior", async () => {
  const channel = fakeChannel();
  const { handle } = target(async () => { throw new Error("close blew up"); });
  const { calls, exited, stderr, deps } = fakeDeps();
  const lifetime = bindSupervisorLifetime({ handle: Promise.resolve(handle), hostChannel: channel, deps });
  lifetime.onSignal("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(exited, [1]);
  assert.deepEqual(calls, [{ method: "recordFailure", args: { exit: 1, signal: "SIGTERM" } }]);
  assert.match(stderr.join(""), /close blew up/);
});

test("signal and disconnect racing only close the handle once", async () => {
  const channel = fakeChannel();
  const { handle, closes } = target();
  const { exited, deps } = fakeDeps();
  const lifetime = bindSupervisorLifetime({ handle: Promise.resolve(handle), hostChannel: channel, deps });
  lifetime.onSignal("SIGTERM");
  channel.emitter.emit("disconnect");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(closes(), 1);
  assert.deepEqual(exited, [0]);
});
