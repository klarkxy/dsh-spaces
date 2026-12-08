import type { MaintenanceLivePluginResult } from "../maintenance/workbench-maintenance-ports";
import { WorkbenchPublicError } from "./errors";

export interface ChildRemoteHost {
  statusOf(id: string): unknown;
  generationOf(id: string): unknown;
  spawned(id: string): unknown;
  urlOf(id: string): unknown;
  portOf(id: string): unknown;
  currentServiceEpoch(): unknown;
  fetch: unknown;
}

export class ChildRemoteClient {
  constructor(
    _host: ChildRemoteHost,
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
