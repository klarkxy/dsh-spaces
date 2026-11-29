export type WorkbenchRemoteFailureKind = "rpc-transport" | "backend-error" | "invalid-response";
export type WorkbenchConnectionStateValue = "connected" | "disconnected" | "connecting";

export interface WorkbenchRemoteErrorMeta {
  endpoint?: string | null;
  failureKind?: WorkbenchRemoteFailureKind;
  connectionState?: WorkbenchConnectionStateValue | null;
  initialConnectionState?: WorkbenchConnectionStateValue | null;
}

export class WorkbenchRemoteError extends Error {
  readonly code: string | null;
  readonly endpoint: string | null;
  readonly failureKind: WorkbenchRemoteFailureKind;
  readonly connectionState: WorkbenchConnectionStateValue | null;
  readonly initialConnectionState: WorkbenchConnectionStateValue | null;

  constructor(code: string | null, message: string, meta: WorkbenchRemoteErrorMeta = {}) {
    super(message);
    this.name = "WorkbenchRemoteError";
    this.code = code;
    this.endpoint = meta.endpoint ?? null;
    this.failureKind = meta.failureKind ?? "backend-error";
    this.connectionState = meta.connectionState ?? null;
    this.initialConnectionState = meta.initialConnectionState ?? null;
  }
}
