import type { PortalSnapshot } from "../../src/shared/space-host.ts";

export type PresentationStreamItem = { type: "snapshot"; snapshot: PortalSnapshot } | { type: "ping" };

type Waiting = {
  queue: Array<PresentationStreamItem | { type: "end" } | { type: "error"; error: unknown }>;
  notify: (() => void) | null;
  done: boolean;
};

/** Test-controlled presentation stream: each subscription first receives the current snapshot, then broadcast items. */
export function controlledPresentationStream(readCurrent: () => PortalSnapshot) {
  const subscribers = new Set<Waiting>();
  const control = {
    opens: 0,
    closes: 0,
    observe(signal: AbortSignal): AsyncIterable<PresentationStreamItem> {
      control.opens++;
      const waiting: Waiting = { queue: [{ type: "snapshot", snapshot: readCurrent() }], notify: null, done: false };
      subscribers.add(waiting);
      const close = () => {
        if (!subscribers.has(waiting)) return;
        subscribers.delete(waiting);
        waiting.done = true;
        control.closes++;
        waiting.notify?.();
      };
      if (signal.aborted) close();
      else signal.addEventListener("abort", close, { once: true });
      return (async function*(): AsyncGenerator<PresentationStreamItem> {
        try {
          for (;;) {
            while (waiting.queue.length) {
              const item = waiting.queue.shift()!;
              if (item.type === "end") return;
              if (item.type === "error") throw item.error;
              yield item;
            }
            if (waiting.done || signal.aborted) return;
            await new Promise<void>(resolve => { waiting.notify = resolve; });
            waiting.notify = null;
          }
        } finally {
          close();
        }
      })();
    },
    push(snapshot: PortalSnapshot): void {
      for (const waiting of subscribers) {
        waiting.queue.push({ type: "snapshot", snapshot });
        waiting.notify?.();
      }
    },
    ping(): void {
      for (const waiting of subscribers) {
        waiting.queue.push({ type: "ping" });
        waiting.notify?.();
      }
    },
    end(): void {
      for (const waiting of subscribers) {
        waiting.queue.push({ type: "end" });
        waiting.notify?.();
      }
    },
    fail(error: unknown): void {
      for (const waiting of subscribers) {
        waiting.queue.push({ type: "error", error });
        waiting.notify?.();
      }
    },
  };
  return control;
}

/** One current snapshot followed by an idle stream that ends quietly only when the caller aborts it. */
export function presentationStreamFromRead(read: () => Promise<PortalSnapshot> | PortalSnapshot) {
  return async function*(signal: AbortSignal): AsyncGenerator<PresentationStreamItem> {
    yield { type: "snapshot", snapshot: await read() };
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };
}
