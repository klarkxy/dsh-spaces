import type { MaintenanceLivePluginResult } from "../maintenance/workbench-maintenance-ports";
import { WorkbenchPublicError } from "./errors";

export class ChildRemoteClient {
  constructor(
    _host: unknown,
    _spaceId: string,
    _generation: number,
    _serviceEpoch: string,
  ) {}
}

export async function runLivePlugin(
  _client: ChildRemoteClient,
  _home: string,
  _input: unknown,
  _ctx: unknown,
  _options?: unknown,
): Promise<MaintenanceLivePluginResult> {
  throw new WorkbenchPublicError("workbench/unsupported", "Live child plugin operations are retired.");
}
