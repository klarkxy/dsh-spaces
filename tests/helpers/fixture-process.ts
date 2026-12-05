import type { ChildProcess } from "node:child_process";
import { once } from "node:events";

export async function killFixtureChild(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await once(child, "exit", { signal: AbortSignal.timeout(5_000) });
}

export async function tryKillFixtureByPid(children: Iterable<ChildProcess>, pid: number): Promise<void> {
  for (const child of children) {
    if (child.pid === pid) {
      await killFixtureChild(child).catch(() => undefined);
      return;
    }
  }
}
