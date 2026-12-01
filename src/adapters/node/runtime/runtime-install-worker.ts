import { parentPort, workerData } from "node:worker_threads";
import { runRuntimeInstallation } from "./runtime-installation";
import { authorizeProductHome } from "../home/home-guard";
import type { PackageSource } from "../../../shared/types";
import { ProcessTerminationError } from "./terminate-process";

const input = workerData as {
  home: string;
  operation: "runtimeInstall";
  allowProductHome?: boolean;
  runtimeRoot?: string;
  version?: string;
  packageSource?: PackageSource;
  toolchainRoot?: string;
};

void (async () => {
  try {
    if (input.allowProductHome) authorizeProductHome(input.home);
    if (input.operation !== "runtimeInstall") throw new Error(`Unsupported runtime install worker operation: ${input.operation}`);
    const result = await runRuntimeInstallation({
      home: input.home,
      runtimeRoot: input.runtimeRoot!,
      version: input.version!,
      packageSource: input.packageSource!,
      toolchainRoot: input.toolchainRoot,
    });
    parentPort!.postMessage({ ok: true, result });
  } catch (error) {
    parentPort!.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      errorName: error instanceof ProcessTerminationError ? "ProcessTerminationError" : "Error",
    });
  } finally {
    parentPort!.close();
  }
})();
