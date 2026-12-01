import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { ProcessTerminationError } from "./terminate-process";

export type RuntimeInstallWorkerData = {
  home: string;
  operation: "runtimeInstall";
  allowProductHome?: boolean;
} & Record<string, unknown>;

/** Runtime installation runs off the HTTP event loop; the maintenance gate owns admission. */
export function runRuntimeInstallWorker<T>(
  workerFile: string,
  workerData: RuntimeInstallWorkerData,
  execArgv: string[] = [],
): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(pathToFileURL(workerFile), { workerData, execArgv });
    let reply: { ok: boolean; result?: T; error?: string; errorName?: string } | undefined;
    worker.once("message", value => { reply = value; });
    worker.once("error", error => reject(new ProcessTerminationError(`Runtime maintenance worker failed: ${error instanceof Error ? error.message : String(error)}`)));
    worker.once("exit", code => {
      if (code !== 0 || !reply) reject(new ProcessTerminationError(`Runtime maintenance worker exited without completing (${code}).`));
      else if (!reply.ok) {
        const Failure = reply.errorName === "ProcessTerminationError" ? ProcessTerminationError : Error;
        reject(new Failure(reply.error || "Runtime installation failed."));
      } else resolve(reply.result as T);
    });
  });
}
