export const CONTROL_LIVE_PLUGIN_LIMIT = 256;

export const CONTROL_ERROR = {
  'control/invalid-input': 'The request is not a valid control operation.',
  'control/not-found': 'That item was not found.',
  'control/conflict': 'A different main identity is already registered for this service epoch.',
  'control/unregistered': 'The registration id does not match the active registration.',
  'control/request-conflict': 'The observed state no longer matches the request.',
  'control/plan-expired': 'The control plan expired. Request a new plan.',
  'control/plan-consumed': 'The control plan was already submitted.',
  'control/protected': 'That space cannot be controlled through this channel.',
  'control/not-running': 'The space is not running.',
  'control/read-only': 'The workbench is read-only until control is acquired.',
  'control/unavailable': 'The workbench cannot accept this request.',
  'control/unsupported': 'That command is not supported.',
  'control/busy': 'The workbench already has a queued or running job.',
  'control/failed': 'The control request failed.',
} as const;

export type ControlErrorCode = keyof typeof CONTROL_ERROR;

export class ControlPublicError extends Error {
  readonly name = 'ControlPublicError';
  constructor(
    readonly code: ControlErrorCode,
    message: string = CONTROL_ERROR[code],
  ) {
    super(message);
  }
}

export interface ControlInspectLive {
  running: boolean;
  plugins: Array<{
    entryId: string;
    moduleName: string;
    enabled: boolean;
    fiberPhase: 'pending' | 'loading' | 'active' | 'failed' | 'unloading' | null;
    diagnostic?: string;
    patchId?: string;
    readOnlyReason?: string;
  }>;
  bundles: Array<{
    name: string;
    version?: string;
    enabled: boolean;
    installed: boolean;
    official?: boolean;
    updatable?: boolean;
    source?: string;
    error?: { code: string; diagnostic?: string };
  }>;
  truncated: boolean;
}
