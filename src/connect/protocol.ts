/** Shared wire contract for the local Bedrock connect bridge. */
export const CONNECT_PATH_PREFIX = '/mc/';
export const CONNECT_WS_PATH = '/mc/ws';
export const CONNECT_DEFAULT_PORT = 4100;
export const CONNECT_MAX_HTTP_BODY_BYTES = 128 * 1024;
export const CONNECT_MAX_WS_PAYLOAD_BYTES = 1024 * 1024;
export const CONNECT_DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000;
export const CONNECT_DEFAULT_UPGRADE_TIMEOUT_MS = 5000;
export const CONNECT_DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const CONNECT_DEFAULT_MAX_IN_FLIGHT = 8;
export const CONNECT_MIN_TOKEN_LENGTH = 32;

export type ConnectErrorCode =
  | 'INVALID'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'BUSY'
  | 'UNLOADED'
  | 'TIMEOUT'
  | 'INTERNAL';

export type ConnectStatus = Readonly<{ connected: boolean; session: string | null }>;

export type ConnectRequestMessage = Readonly<{
  type: 'request';
  id: string;
  method: string;
  params: unknown;
}>;

export type ConnectResponseMessage =
  | Readonly<{ type: 'response'; id: string; ok: true; result: unknown }>
  | Readonly<{ type: 'response'; id: string; ok: false; error: { code: string; message: string } }>;

export function httpStatusForCode(code: string): number {
  switch (code) {
    case 'INVALID':
      return 400;
    case 'UNAUTHORIZED':
      return 401;
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT':
      return 409;
    case 'BUSY':
    case 'UNLOADED':
      return 503;
    case 'TIMEOUT':
      return 504;
    default:
      return 500;
  }
}

export class ConnectError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = httpStatusForCode(code)) {
    super(message);
    this.name = 'ConnectError';
    this.code = code;
    this.status = status;
  }
}
