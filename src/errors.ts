import type { ParadeskErrorShape } from './types.js';

export const ErrorCodes = {
  INVALID_REQUEST: 'invalid_request',
  NOT_FOUND: 'not_found',
  UNKNOWN_SESSION: 'unknown_session',
  FORBIDDEN_TARGET: 'forbidden_target',
  SESSION_EXPIRED: 'session_expired',
  ELEMENT_NOT_FOUND: 'element_not_found',
  TIMEOUT: 'timeout',
  WAIT_TIMEOUT: 'wait_timeout',
  NAVIGATION_FAILED: 'navigation_failed',
  EVAL_ERROR: 'eval_error',
  CDP_ERROR: 'cdp_error',
  CDP_UNAVAILABLE: 'cdp_unavailable',
  CDP_DISCONNECTED: 'cdp_disconnected',
  PERMISSION_DENIED: 'permission_denied',
  NATIVE_BINARY_MISSING: 'native_binary_missing',
  NATIVE_ERROR: 'native_error',
  HUMAN_ACTIVE: 'human_active',
  UNSUPPORTED_ACTION: 'unsupported_action',
  DAEMON_UNAVAILABLE: 'daemon_unavailable',
  ABORTED: 'aborted',
  INTERNAL_ERROR: 'internal_error',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

const DEFAULT_HTTP_STATUS: Record<string, number> = {
  invalid_request: 400,
  forbidden_target: 403,
  permission_denied: 403,
  unknown_session: 404,
  not_found: 404,
  session_expired: 410,
  element_not_found: 404,
  timeout: 504,
  wait_timeout: 504,
  navigation_failed: 502,
  eval_error: 422,
  cdp_unavailable: 503,
  cdp_disconnected: 503,
  native_binary_missing: 503,
  daemon_unavailable: 503,
  aborted: 499,
  human_active: 409,
  unsupported_action: 400,
};

export class ParadeskError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly httpStatus: number;

  constructor(code: string, message: string, details?: Record<string, unknown>, httpStatus?: number) {
    super(message);
    this.name = 'ParadeskError';
    this.code = code;
    this.details = details;
    this.httpStatus = httpStatus ?? DEFAULT_HTTP_STATUS[code] ?? 500;
  }

  toShape(): ParadeskErrorShape {
    return this.details ? { code: this.code, message: this.message, details: this.details } : { code: this.code, message: this.message };
  }
}

export function toParadeskError(err: unknown): ParadeskError {
  if (err instanceof ParadeskError) return err;
  if (err && typeof err === 'object' && 'code' in err && 'message' in err) {
    const anyErr = err as { code?: unknown; message?: unknown; details?: unknown };
    if (typeof anyErr.code === 'string' && typeof anyErr.message === 'string') {
      return new ParadeskError(anyErr.code, anyErr.message, anyErr.details as Record<string, unknown> | undefined);
    }
  }
  const message = err instanceof Error ? err.message : String(err);
  return new ParadeskError(ErrorCodes.INTERNAL_ERROR, message);
}
