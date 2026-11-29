import type { IncomingMessage, ServerResponse } from "node:http";
import type { DiagnosticLogger } from "../diagnostics/rotating-log";
import { publicWorkbenchHttpError } from "./workbench-public-error";

export interface WorkbenchStateEventsOptions {
  tickMs?: number;
  activeTickMs?: number;
  heartbeatMs?: number;
  maxSubscribers?: number;
  maxBufferedBytes?: number;
}

interface Subscriber {
  res: ServerResponse;
  lastText: string | undefined;
  ended: boolean;
}

const ACTIVE_JOB = new Set(["queued", "running"]);

/** One serialized state read fans out to every open SSE subscriber. */
export class WorkbenchStateEvents {
  private readonly tickMs: number;
  private readonly activeTickMs: number;
  private readonly heartbeatMs: number;
  private readonly maxSubscribers: number;
  private readonly maxBufferedBytes: number;
  private readonly subscribers = new Set<Subscriber>();
  private tickTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reading: Promise<void> | null = null;
  private readAgain = false;
  private closed = false;

  constructor(
    private readonly readState: () => Promise<unknown>,
    options: WorkbenchStateEventsOptions = {},
    private readonly diagnosticLog?: DiagnosticLogger,
  ) {
    this.tickMs = options.tickMs ?? 1_000;
    this.activeTickMs = options.activeTickMs ?? 500;
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.maxSubscribers = options.maxSubscribers ?? 32;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 8 * 1024 * 1024;
  }

  get full(): boolean {
    return this.subscribers.size >= this.maxSubscribers;
  }

  accept(req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): void {
    req.socket.setTimeout(0);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    });
    const subscriber: Subscriber = { res, lastText: undefined, ended: false };
    this.subscribers.add(subscriber);
    this.diagnosticLog?.debug("http.events-open", "A workbench state event stream opened.", { subscribers: this.subscribers.size });
    res.on("close", () => this.remove(subscriber));
    this.ensureTimers();
    this.kick();
  }

  close(): void {
    this.closed = true;
    for (const subscriber of [...this.subscribers]) this.endSubscriber(subscriber);
    this.subscribers.clear();
    this.stopTimers();
  }

  private remove(subscriber: Subscriber): void {
    if (!this.subscribers.delete(subscriber)) return;
    this.diagnosticLog?.debug("http.events-close", "A workbench state event stream closed.", { subscribers: this.subscribers.size });
    if (this.subscribers.size === 0) this.stopTimers();
  }

  private ensureTimers(): void {
    if (this.closed) return;
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const subscriber of [...this.subscribers]) {
          if (subscriber.lastText !== undefined) this.write(subscriber, "event: ping\ndata: {}\n\n");
        }
      }, this.heartbeatMs);
      this.heartbeatTimer.unref();
    }
  }

  private stopTimers(): void {
    if (this.tickTimer) clearTimeout(this.tickTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.tickTimer = null;
    this.heartbeatTimer = null;
  }

  private scheduleTick(active: boolean): void {
    if (this.closed || this.subscribers.size === 0) return;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      this.kick();
    }, active ? this.activeTickMs : this.tickMs);
    this.tickTimer.unref();
  }

  /** Start a read now, or coalesce this subscription with the in-flight one. */
  private kick(): void {
    if (this.closed || this.subscribers.size === 0) return;
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.reading = this.readLoop().finally(() => {
      this.reading = null;
    });
  }

  private async readLoop(): Promise<void> {
    do {
      this.readAgain = false;
      await this.tick();
      // A subscriber that joined before the in-flight write already received
      // that read. Only one that crossed the write boundary still needs its
      // immediate first state.
    } while (this.readAgain && [...this.subscribers].some((subscriber) => subscriber.lastText === undefined) &&
      !this.closed && this.subscribers.size > 0);
  }

  private async tick(): Promise<void> {
    if (this.closed || this.subscribers.size === 0) return;
    try {
      const state = await this.readState();
      if (this.closed || this.subscribers.size === 0) return;
      const text = JSON.stringify(state);
      const frame = `event: state\ndata: ${text}\n\n`;
      for (const subscriber of [...this.subscribers]) {
        if (subscriber.lastText !== text) this.write(subscriber, frame);
      }
      const jobs = state && typeof state === "object" && Array.isArray((state as { jobs?: unknown }).jobs)
        ? (state as { jobs: Array<{ status?: unknown }> }).jobs
        : [];
      this.scheduleTick(jobs.some((job) => typeof job.status === "string" && ACTIVE_JOB.has(job.status)));
    } catch (error) {
      this.diagnosticLog?.error("http.events-failed", "The workbench state event stream could not read state.", error);
      const mapped = publicWorkbenchHttpError(error);
      const frame = `event: error\ndata: ${JSON.stringify(mapped)}\n\n`;
      for (const subscriber of [...this.subscribers]) {
        this.write(subscriber, frame);
        this.endSubscriber(subscriber);
      }
      this.subscribers.clear();
      this.stopTimers();
    }
  }

  private write(subscriber: Subscriber, frame: string): void {
    if (subscriber.ended || subscriber.res.destroyed || subscriber.res.writableEnded) return;
    try {
      subscriber.res.write(frame);
      if (frame.startsWith("event: state\n")) subscriber.lastText = frame.slice("event: state\ndata: ".length, -2);
    } catch {
      subscriber.res.destroy();
      return;
    }
    if (subscriber.res.writableLength > this.maxBufferedBytes) {
      subscriber.res.destroy();
      this.remove(subscriber);
    }
  }

  private endSubscriber(subscriber: Subscriber): void {
    if (subscriber.ended) return;
    subscriber.ended = true;
    try {
      subscriber.res.end();
    } catch {
      subscriber.res.destroy();
    }
  }
}
