import type { WorkbenchClientApi, WorkbenchStateEvent } from "../../packages/plugin/src/workbench/http-api";
import type { WorkbenchState } from "../../src/shared/workbench";

export interface WorkbenchStateEventsTimerEnv {
  setTimeout?: (handler: () => void, ms: number) => unknown;
  clearTimeout?: (id: unknown) => void;
}

/**
 * Test fake for the client SSE method. It emits current state when a stream
 * opens, then re-reads whenever the same timer implementation the controller
 * uses fires the stream timer.
 */
export function stateEventsFromState(
  readState: () => Promise<WorkbenchState>,
  env: WorkbenchStateEventsTimerEnv = {},
  intervalMs = 1_000,
): WorkbenchClientApi["stateEvents"] {
  const setTimer = env.setTimeout ?? ((handler: () => void, ms: number) => setTimeout(handler, ms));
  const clearTimer = env.clearTimeout ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>));
  return async function* events(signal: AbortSignal): AsyncGenerator<WorkbenchStateEvent> {
    type Item = { kind: "state"; state: WorkbenchState } | { kind: "error"; error: unknown } | { kind: "end" };
    const queue: Item[] = [];
    let notify: (() => void) | null = null;
    let timer: unknown = null;
    let closed = false;
    const push = (item: Item) => {
      queue.push(item);
      const wake = notify;
      notify = null;
      wake?.();
    };
    const read = async () => {
      try {
        push({ kind: "state", state: await readState() });
      } catch (error) {
        closed = true;
        push({ kind: "error", error });
      }
    };
    const schedule = () => {
      if (closed || signal.aborted) return;
      timer = setTimer(() => {
        if (closed || signal.aborted) return;
        void read().finally(schedule);
      }, intervalMs);
    };
    const stop = () => {
      if (closed) return;
      closed = true;
      if (timer !== null) clearTimer(timer);
      push({ kind: "end" });
    };
    signal.addEventListener("abort", stop, { once: true });
    void read();
    schedule();
    try {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
        const item = queue.shift();
        if (!item || item.kind === "end") return;
        if (item.kind === "error") throw item.error;
        yield { type: "state", state: item.state };
      }
    } finally {
      signal.removeEventListener("abort", stop);
      closed = true;
      if (timer !== null) clearTimer(timer);
    }
  };
}

export function neverEndingStateEvents(): WorkbenchClientApi["stateEvents"] {
  return async function* events(signal: AbortSignal): AsyncGenerator<WorkbenchStateEvent> {
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };
}

export interface ControlledStateStream {
  push(item: WorkbenchStateEvent): void;
  end(): void;
  fail(error: unknown): void;
  readonly aborted: Promise<void>;
  readonly signal: AbortSignal;
}

/** A manually driven stateEvents fake for terminal and ordering tests. */
export function controlledStateEvents(): {
  stateEvents: WorkbenchClientApi["stateEvents"];
  streams: ControlledStateStream[];
} {
  const streams: ControlledStateStream[] = [];
  return {
    streams,
    stateEvents(signal: AbortSignal): AsyncIterable<WorkbenchStateEvent> {
      type Item = { kind: "item"; item: WorkbenchStateEvent } | { kind: "end" } | { kind: "error"; error: unknown };
      const items: Item[] = [];
      const waiters: Array<() => void> = [];
      const wake = () => {
        for (const waiter of waiters.splice(0)) waiter();
      };
      let abortResolve!: () => void;
      const aborted = new Promise<void>((resolve) => {
        abortResolve = resolve;
      });
      if (signal.aborted) abortResolve();
      else signal.addEventListener("abort", () => {
        abortResolve();
        wake();
      }, { once: true });
      const stream: ControlledStateStream = {
        signal,
        aborted,
        push(item) {
          items.push({ kind: "item", item });
          wake();
        },
        end() {
          items.push({ kind: "end" });
          wake();
        },
        fail(error) {
          items.push({ kind: "error", error });
          wake();
        },
      };
      streams.push(stream);
      return (async function* generate() {
        let index = 0;
        for (;;) {
          if (signal.aborted) return;
          if (index >= items.length) {
            await new Promise<void>((resolve) => waiters.push(resolve));
            continue;
          }
          const item = items[index++];
          if (item.kind === "end") return;
          if (item.kind === "error") throw item.error;
          yield item.item;
        }
      })();
    },
  };
}
