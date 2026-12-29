import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebSocket as WsSocket, WebSocketServer as WsServer } from 'ws';
import { parseBuildPlanBatch, parseBuildPlanManifest } from '@bewright/core';
import {
  CONNECT_DEFAULT_HANDSHAKE_TIMEOUT_MS,
  CONNECT_DEFAULT_MAX_IN_FLIGHT,
  CONNECT_DEFAULT_PORT,
  CONNECT_DEFAULT_RPC_TIMEOUT_MS,
  CONNECT_DEFAULT_UPGRADE_TIMEOUT_MS,
  CONNECT_MAX_HTTP_BODY_BYTES,
  CONNECT_MAX_WS_PAYLOAD_BYTES,
  CONNECT_MIN_TOKEN_LENGTH,
  CONNECT_PATH_PREFIX,
  CONNECT_WS_PATH,
  ConnectError,
  httpStatusForCode,
  type ConnectStatus,
} from './protocol.js';

export type ConnectOptions = Readonly<{
  token?: string;
  handshakeTimeoutMs?: number;
  upgradeTimeoutMs?: number;
  rpcTimeoutMs?: number;
  maxInFlight?: number;
  maxBodyBytes?: number;
  maxWsPayloadBytes?: number;
}>;

export type ConnectController = Readonly<{
  handleRequest(request: IncomingMessage, response: ServerResponse, url?: URL): Promise<boolean>;
  attach(server: HttpServer): () => void;
  status(): ConnectStatus;
  close(): void;
}>;

export type ConnectServerHandle = Readonly<{
  server: HttpServer;
  controller: ConnectController;
  port: number;
  close(): void;
}>;

type PendingEntry = Readonly<{
  id: string;
  succeed(value: unknown): void;
  fail(error: ConnectError): void;
}>;

type UpgradeReservation = {
  released: boolean;
  socket: Duplex;
  release(): void;
};

type WsServerCtor = new (options: { noServer: boolean; maxPayload?: number }) => WsServer;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalPositiveInteger(name: string, value: number | undefined, envName: string, fallback: number): number {
  const raw = value ?? (process.env[envName] === undefined ? undefined : Number(process.env[envName]));
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1)
    throw new Error(`${name} must be a positive integer`);
  return raw;
}

function resolveToken(token: string | undefined): string {
  const value = token ?? process.env.BEWRIGHT_TOKEN;
  if (typeof value !== 'string' || value.length < CONNECT_MIN_TOKEN_LENGTH)
    throw new Error(`BEWRIGHT_TOKEN must be set to at least ${CONNECT_MIN_TOKEN_LENGTH} characters`);
  return value;
}

function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseBearer(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
  const token = header.slice('Bearer '.length);
  return token.length > 0 ? token : undefined;
}

function originAllowed(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || origin === 'null') return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false;
  const localPort = request.socket.localPort;
  if (localPort === undefined) return false;
  const originPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  return originPort === localPort;
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const keys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) throw new ConnectError('INVALID', `Unknown field: ${key}`, 400);
  }
}

function validateCoordinateArray(value: unknown, label: string): [number, number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every((entry) => typeof entry === 'number' && Number.isSafeInteger(entry))
  )
    throw new ConnectError('INVALID', `${label} must be [x,y,z] integers`, 400);
  return [value[0] as number, value[1] as number, value[2] as number];
}

function validateInspectParams(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) throw new ConnectError('INVALID', 'inspect params must be a JSON object', 400);
  assertOnlyKeys(value, ['dimension', 'min', 'max']);
  if (value.dimension !== 'overworld')
    throw new ConnectError('INVALID', 'inspect.dimension must be "overworld"', 400);
  const min = validateCoordinateArray(value.min, 'inspect.min');
  const max = validateCoordinateArray(value.max, 'inspect.max');
  for (let axis = 0; axis < 3; axis++) {
    if (min[axis]! >= max[axis]!)
      throw new ConnectError('INVALID', 'inspect min must be strictly less than max on every axis', 400);
  }
  return { dimension: 'overworld', min, max };
}

const BRIDGE_PLAN_LIMITS = {
  maxBatches: 1024,
  maxBatchBytes: 128 * 1024,
  maxPlanBytes: 16 * 1024 * 1024,
  maxPlanBlocks: 1_000_000,
  maxPlanVolume: 16_000_000,
} as const;

function validatePlanManifest(value: unknown): unknown {
  try {
    parseBuildPlanManifest(value, BRIDGE_PLAN_LIMITS);
  } catch (error) {
    throw new ConnectError('INVALID', error instanceof Error ? error.message : 'Invalid build plan', 400);
  }
  return value;
}

function validatePlanBatch(value: unknown, id: string, index: number): unknown {
  let batch;
  try {
    batch = parseBuildPlanBatch(value);
  } catch (error) {
    throw new ConnectError('INVALID', error instanceof Error ? error.message : 'Invalid build plan batch', 400);
  }
  if (batch.taskId !== id)
    throw new ConnectError('INVALID', 'planBatch taskId does not match the URL id', 400);
  if (batch.index !== index)
    throw new ConnectError('INVALID', 'planBatch index does not match the URL index', 400);
  return value;
}

function validatePlanRequest(value: unknown): { plan: unknown; snapshot?: boolean; confirmOverwrite?: boolean } {
  if (isPlainObject(value) && Object.hasOwn(value, 'plan')) {
    assertOnlyKeys(value, ['plan', 'snapshot', 'confirmOverwrite']);
    if (value.snapshot !== undefined && typeof value.snapshot !== 'boolean')
      throw new ConnectError('INVALID', 'plan.snapshot must be a boolean', 400);
    if (value.confirmOverwrite !== undefined && typeof value.confirmOverwrite !== 'boolean')
      throw new ConnectError('INVALID', 'plan.confirmOverwrite must be a boolean', 400);
    return {
      plan: validatePlanManifest(value.plan),
      ...(value.snapshot === undefined ? {} : { snapshot: value.snapshot }),
      ...(value.confirmOverwrite === undefined ? {} : { confirmOverwrite: value.confirmOverwrite }),
    };
  }
  return { plan: validatePlanManifest(value) };
}

function validateIdSegment(value: string, label: string): string {
  let id: string;
  try {
    id = decodeURIComponent(value);
  } catch {
    throw new ConnectError('INVALID', `Invalid ${label} encoding`, 400);
  }
  if (!id || id.length > 64 || !/^[A-Za-z0-9._:-]+$/.test(id))
    throw new ConnectError('INVALID', `Invalid ${label}`, 400);
  return id;
}

function validateBoxBody(value: unknown, label: string): { min: [number, number, number]; max: [number, number, number] } {
  if (!isPlainObject(value)) throw new ConnectError('INVALID', `${label} must be {min,max}`, 400);
  assertOnlyKeys(value, ['min', 'max']);
  const min = validateCoordinateArray(value.min, `${label}.min`);
  const max = validateCoordinateArray(value.max, `${label}.max`);
  for (let axis = 0; axis < 3; axis++) {
    if (min[axis]! >= max[axis]!)
      throw new ConnectError('INVALID', `${label} must be nonempty on every axis`, 400);
  }
  return { min, max };
}

function validateOperationId(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || !/^[A-Za-z0-9._:-]+$/.test(value))
    throw new ConnectError('INVALID', `${label} must be a valid id`, 400);
  return value;
}

function validateDemolishBody(bod: unknown, id: string): Record<string, unknown> {
  if (!isPlainObject(bod)) throw new ConnectError('INVALID', 'demolish body must be a JSON object', 400);
  assertOnlyKeys(bod, ['replacement', 'operationId', 'forceClear', 'confirm']);
  if (bod.forceClear !== undefined && typeof bod.forceClear !== 'boolean')
    throw new ConnectError('INVALID', 'demolish.forceClear must be a boolean', 400);
  if (bod.confirm !== undefined && typeof bod.confirm !== 'boolean')
    throw new ConnectError('INVALID', 'demolish.confirm must be a boolean', 400);
  const params: Record<string, unknown> = { id };
  if (bod.replacement !== undefined) {
    if (!isPlainObject(bod.replacement))
      throw new ConnectError('INVALID', 'demolish.replacement must be a block state object', 400);
    params.replacement = bod.replacement;
  }
  if (bod.forceClear !== undefined) params.forceClear = bod.forceClear;
  if (bod.confirm !== undefined) params.confirm = bod.confirm;
  const operationId = validateOperationId(bod.operationId, 'demolish.operationId');
  if (operationId !== undefined) params.operationId = operationId;
  return params;
}

function validateRestoreBody(bod: unknown, id: string): Record<string, unknown> {
  if (!isPlainObject(bod)) throw new ConnectError('INVALID', 'restore body must be a JSON object', 400);
  assertOnlyKeys(bod, ['operationId']);
  const params: Record<string, unknown> = { id };
  const operationId = validateOperationId(bod.operationId, 'restore.operationId');
  if (operationId !== undefined) params.operationId = operationId;
  return params;
}

function validateClearBody(bod: unknown): Record<string, unknown> {
  if (!isPlainObject(bod)) throw new ConnectError('INVALID', 'clear body must be a JSON object', 400);
  assertOnlyKeys(bod, ['box', 'confirm', 'operationId']);
  const box = validateBoxBody(bod.box, 'clear.box');
  if (bod.confirm !== undefined && typeof bod.confirm !== 'boolean')
    throw new ConnectError('INVALID', 'clear.confirm must be a boolean', 400);
  const operationId = validateOperationId(bod.operationId, 'clear.operationId');
  return {
    box,
    ...(bod.confirm === undefined ? {} : { confirm: bod.confirm }),
    ...(operationId === undefined ? {} : { operationId }),
  };
}

function validateBuildParams(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) throw new ConnectError('INVALID', 'build body must be a JSON object', 400);
  assertOnlyKeys(value, ['id', 'program', 'origin', 'dimension', 'params']);
  if (typeof value.id !== 'string' || value.id.length === 0)
    throw new ConnectError('INVALID', 'build.id must be a non-empty string', 400);
  if (typeof value.program !== 'string' || value.program.length === 0)
    throw new ConnectError('INVALID', 'build.program must be a non-empty string', 400);
  if (value.dimension !== 'overworld')
    throw new ConnectError('INVALID', 'build.dimension must be "overworld"', 400);
  if (!isPlainObject(value.origin)) throw new ConnectError('INVALID', 'build.origin must be {x,y,z}', 400);
  assertOnlyKeys(value.origin, ['x', 'y', 'z']);
  const origin = value.origin;
  if (
    typeof origin.x !== 'number' ||
    !Number.isSafeInteger(origin.x) ||
    typeof origin.y !== 'number' ||
    !Number.isSafeInteger(origin.y) ||
    typeof origin.z !== 'number' ||
    !Number.isSafeInteger(origin.z)
  )
    throw new ConnectError('INVALID', 'build.origin must contain safe integers', 400);
  const params: Record<string, number> = {};
  if (value.params !== undefined) {
    if (!isPlainObject(value.params)) throw new ConnectError('INVALID', 'build.params must be an object of numbers', 400);
    for (const [key, param] of Object.entries(value.params)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype')
        throw new ConnectError('INVALID', `Invalid build parameter name: ${key}`, 400);
      if (typeof param !== 'number' || !Number.isFinite(param))
        throw new ConnectError('INVALID', `build.params.${key} must be a finite number`, 400);
      params[key] = param;
    }
  }
  return {
    id: value.id,
    program: value.program,
    origin: { x: origin.x, y: origin.y, z: origin.z },
    dimension: 'overworld',
    ...(value.params === undefined ? {} : { params }),
  };
}

function closeWs(ws: WsSocket, code: number, reason: string): void {
  try {
    if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, reason);
  } catch {
    try {
      ws.terminate();
    } catch {
      // ignore close failures during cleanup
    }
    return;
  }
  const fallback = setTimeout(() => {
    if (ws.readyState !== 3) {
      try {
        ws.terminate();
      } catch {
        // ignore terminate failures
      }
    }
  }, 200);
  fallback.unref?.();
}

function rejectUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: { code, message } });
  const reason =
    status === 400
      ? 'Bad Request'
      : status === 401
        ? 'Unauthorized'
        : status === 403
          ? 'Forbidden'
          : status === 404
            ? 'Not Found'
            : status === 409
              ? 'Conflict'
              : status === 503
                ? 'Service Unavailable'
                : 'Internal Server Error';
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  } catch {
    // ignore write failures on a closed socket
  }
  socket.destroy();
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(body === undefined ? 'null' : body);
}

function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = request.headers['content-length'];
    if (typeof declared === 'string' && Number(declared) > maxBytes) {
      request.resume();
      reject(new ConnectError('INVALID', `Request body exceeds ${maxBytes} bytes`, 413));
      return;
    }
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    const cleanup = () => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAborted);
    };
    const fail = (error: ConnectError) => {
      if (settled) return;
      settled = true;
      cleanup();
      request.resume();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail(new ConnectError('INVALID', `Request body exceeds ${maxBytes} bytes`, 413));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        reject(new ConnectError('INVALID', 'Request body must be valid JSON', 400));
        return;
      }
      try {
        resolve(JSON.parse(text) as unknown);
      } catch {
        reject(new ConnectError('INVALID', 'Request body must be valid JSON', 400));
      }
    };
    const onError = () => fail(new ConnectError('INVALID', 'Request body could not be read', 400));
    const onAborted = () => fail(new ConnectError('INVALID', 'Request body aborted', 400));
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.on('aborted', onAborted);
  });
}

/**
 * Create the local /mc/ HTTP and WebSocket bridge controller.
 * Token, origin, limits and body validation are enforced before any request is
 * forwarded; ws is imported only when the first WebSocket upgrade arrives.
 */
export function createConnectController(options: ConnectOptions = {}): ConnectController {
  const token = resolveToken(options.token);
  const handshakeTimeoutMs = optionalPositiveInteger(
    'handshakeTimeoutMs',
    options.handshakeTimeoutMs,
    'BEWRIGHT_CONNECT_HANDSHAKE_TIMEOUT_MS',
    CONNECT_DEFAULT_HANDSHAKE_TIMEOUT_MS,
  );
  const upgradeTimeoutMs = optionalPositiveInteger(
    'upgradeTimeoutMs',
    options.upgradeTimeoutMs,
    'BEWRIGHT_CONNECT_UPGRADE_TIMEOUT_MS',
    CONNECT_DEFAULT_UPGRADE_TIMEOUT_MS,
  );
  const rpcTimeoutMs = optionalPositiveInteger(
    'rpcTimeoutMs',
    options.rpcTimeoutMs,
    'BEWRIGHT_CONNECT_RPC_TIMEOUT_MS',
    CONNECT_DEFAULT_RPC_TIMEOUT_MS,
  );
  const maxInFlight = optionalPositiveInteger(
    'maxInFlight',
    options.maxInFlight,
    'BEWRIGHT_CONNECT_MAX_IN_FLIGHT',
    CONNECT_DEFAULT_MAX_IN_FLIGHT,
  );
  const rawMaxBody = optionalPositiveInteger(
    'maxBodyBytes',
    options.maxBodyBytes,
    'BEWRIGHT_CONNECT_MAX_BODY_BYTES',
    CONNECT_MAX_HTTP_BODY_BYTES,
  );
  const maxBodyBytes = Math.min(rawMaxBody, CONNECT_MAX_HTTP_BODY_BYTES);
  const rawMaxPayload = optionalPositiveInteger(
    'maxWsPayloadBytes',
    options.maxWsPayloadBytes,
    'BEWRIGHT_CONNECT_MAX_WS_PAYLOAD_BYTES',
    CONNECT_MAX_WS_PAYLOAD_BYTES,
  );
  const maxWsPayloadBytes = Math.min(rawMaxPayload, CONNECT_MAX_WS_PAYLOAD_BYTES);

  let activeSocket: WsSocket | undefined;
  let reservation: UpgradeReservation | undefined;
  let ready = false;
  let session: string | null = null;
  let closed = false;
  let nextRequestId = 1;
  let wsServer: WsServer | undefined;
  let wsServerPromise: Promise<WsServer> | undefined;
  const pending = new Map<string, PendingEntry>();
  const attached = new Map<HttpServer, (request: IncomingMessage, socket: Duplex, head: Buffer) => void>();

  const redact = (message: string) => (token ? message.replaceAll(token, '[redacted]') : message);
  const status = (): ConnectStatus =>
    closed ? { connected: false, session: null } : { connected: ready && activeSocket !== undefined, session: ready ? session : null };

  async function getWsServer(): Promise<WsServer> {
    if (wsServer) return wsServer;
    if (!wsServerPromise) {
      wsServerPromise = import('ws').then((module) => {
        const mod = module as { WebSocketServer?: WsServerCtor; default?: { WebSocketServer?: WsServerCtor } };
        const Ctor = mod.WebSocketServer ?? mod.default?.WebSocketServer;
        if (typeof Ctor !== 'function') throw new Error('ws WebSocketServer is unavailable');
        const server = new Ctor({ noServer: true, maxPayload: maxWsPayloadBytes });
        wsServer = server;
        return server;
      });
      wsServerPromise.catch(() => {
        wsServerPromise = undefined;
      });
    }
    return wsServerPromise;
  }

  function failAllPending(error: ConnectError): void {
    for (const entry of [...pending.values()]) entry.fail(error);
  }

  function forward(
    method: string,
    params: unknown,
    ownerResponse?: ServerResponse,
    expectedSocket?: WsSocket | null,
  ): Promise<unknown> {
    // undefined means "use the current socket" (routes without a body wait);
    // null means the request started before any handshaked socket existed.
    const socket =
      expectedSocket === undefined ? activeSocket : expectedSocket === null ? undefined : expectedSocket;
    if (closed || !socket || !ready || activeSocket !== socket)
      return Promise.reject(new ConnectError('UNLOADED', 'Bedrock client is not connected', 503));
    if (pending.size >= maxInFlight)
      return Promise.reject(new ConnectError('BUSY', 'Too many in-flight Bedrock requests', 503));
    const id = `mc-${nextRequestId++}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let detachOwner: (() => void) | undefined;
      const cleanup = () => {
        pending.delete(id);
        if (timer !== undefined) clearTimeout(timer);
        detachOwner?.();
      };
      const succeed = (value: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const fail = (error: ConnectError) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const entry: PendingEntry = { id, succeed, fail };
      pending.set(id, entry);
      timer = setTimeout(() => fail(new ConnectError('TIMEOUT', `Bedrock request timed out after ${rpcTimeoutMs}ms`, 504)), rpcTimeoutMs);
      timer.unref?.();
      if (ownerResponse) {
        if (ownerResponse.destroyed || ownerResponse.writableEnded) {
          fail(new ConnectError('UNLOADED', 'HTTP request ended before response', 503));
          return;
        }
        const onClose = () => fail(new ConnectError('UNLOADED', 'HTTP client disconnected', 503));
        ownerResponse.once('close', onClose);
        detachOwner = () => ownerResponse.off('close', onClose);
      }
      try {
        socket.send(JSON.stringify({ type: 'request', id, method, params }), (error) => {
          if (error) fail(new ConnectError('UNLOADED', 'Failed to send request to Bedrock client', 503));
        });
      } catch {
        fail(new ConnectError('UNLOADED', 'Failed to send request to Bedrock client', 503));
      }
    });
  }

  function handleResponse(message: Record<string, unknown>): void {
    if (message.type !== 'response' || typeof message.id !== 'string') {
      if (activeSocket) closeWs(activeSocket, 1008, 'Invalid protocol message');
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    if (message.ok === true) {
      entry.succeed(message.result);
      return;
    }
    if (
      message.ok === false &&
      isPlainObject(message.error) &&
      typeof message.error.code === 'string' &&
      typeof message.error.message === 'string'
    ) {
      entry.fail(new ConnectError(message.error.code, redact(message.error.message), httpStatusForCode(message.error.code)));
      return;
    }
    entry.fail(new ConnectError('INVALID', 'Invalid response from Bedrock client', 400));
  }

  function handleSocketText(ws: WsSocket, text: string, hello: { done: boolean; timer?: ReturnType<typeof setTimeout> }): void {
    let message: unknown;
    try {
      message = JSON.parse(text) as unknown;
    } catch {
      closeWs(ws, 1008, 'Invalid JSON message');
      return;
    }
    if (!hello.done) {
      if (
        !isPlainObject(message) ||
        message.type !== 'hello' ||
        message.version !== 1 ||
        typeof message.session !== 'string' ||
        message.session.length === 0
      ) {
        closeWs(ws, 1008, 'Invalid hello message');
        return;
      }
      hello.done = true;
      if (hello.timer !== undefined) clearTimeout(hello.timer);
      ready = true;
      session = message.session;
      try {
        ws.send(JSON.stringify({ type: 'ready', version: 1 }), (error) => {
          if (error) closeWs(ws, 1011, 'Failed to send ready');
        });
      } catch {
        closeWs(ws, 1011, 'Failed to send ready');
      }
      return;
    }
    if (!isPlainObject(message)) {
      closeWs(ws, 1008, 'Invalid protocol message');
      return;
    }
    handleResponse(message);
  }

  function reserveUpgrade(socket: Duplex): UpgradeReservation | undefined {
    if (closed || reservation) return undefined;
    const res: UpgradeReservation = {
      released: false,
      socket,
      release() {},
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      if (res.released) return;
      res.released = true;
      if (reservation === res) reservation = undefined;
      if (timer !== undefined) clearTimeout(timer);
      socket.off('close', onSocketGone);
      socket.off('error', onSocketGone);
      socket.off('end', onSocketGone);
      socket.off('finish', onSocketGone);
    };
    const onSocketGone = () => {
      release();
      if (!socket.destroyed) {
        try {
          socket.destroy();
        } catch {
          // ignore socket teardown failures
        }
      }
    };
    res.release = release;
    timer = setTimeout(() => {
      if (reservation !== res) return;
      release();
      onSocketGone();
    }, upgradeTimeoutMs);
    timer.unref?.();
    socket.once('close', onSocketGone);
    socket.once('error', onSocketGone);
    socket.once('end', onSocketGone);
    socket.once('finish', onSocketGone);
    reservation = res;
    return res;
  }

  function adoptSocket(ws: WsSocket): void {
    activeSocket = ws;
    ready = false;
    session = null;
    let cleaned = false;
    const hello = { done: false, timer: undefined as ReturnType<typeof setTimeout> | undefined };
    hello.timer = setTimeout(() => {
      if (activeSocket === ws && !hello.done && !cleaned) closeWs(ws, 1008, 'Handshake timeout');
    }, handshakeTimeoutMs);
    hello.timer.unref?.();
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (hello.timer !== undefined) clearTimeout(hello.timer);
      if (activeSocket !== ws) return;
      activeSocket = undefined;
      ready = false;
      session = null;
      failAllPending(new ConnectError('UNLOADED', 'Bedrock client disconnected', 503));
    };
    ws.on('message', (data, isBinary) => {
      if (cleaned) return;
      if (isBinary) {
        closeWs(ws, 1003, 'Binary frames are not supported');
        return;
      }
      const text = Array.isArray(data)
        ? Buffer.concat(data as Buffer[]).toString('utf8')
        : Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Buffer.from(data as ArrayBuffer).toString('utf8');
      handleSocketText(ws, text, hello);
    });
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (closed) {
      rejectUpgrade(socket, 503, 'UNLOADED', 'Connect server is closed');
      return;
    }
    let pathname = '';
    try {
      pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      rejectUpgrade(socket, 400, 'INVALID', 'Invalid request URL');
      return;
    }
    if (!pathname.startsWith(CONNECT_PATH_PREFIX)) {
      rejectUpgrade(socket, 404, 'NOT_FOUND', 'Not found');
      return;
    }
    if (pathname !== CONNECT_WS_PATH) {
      rejectUpgrade(socket, 404, 'NOT_FOUND', 'Not found');
      return;
    }
    const provided = parseBearer(request.headers.authorization);
    if (!provided || !tokenMatches(provided, token)) {
      rejectUpgrade(socket, 401, 'UNAUTHORIZED', 'Missing or invalid bearer token');
      return;
    }
    if (!originAllowed(request)) {
      rejectUpgrade(socket, 403, 'FORBIDDEN', 'Cross-origin WebSocket request denied');
      return;
    }
    if (activeSocket || reservation) {
      rejectUpgrade(socket, 409, 'CONFLICT', 'A Bedrock client is already connected');
      return;
    }
    const pendingReservation = reserveUpgrade(socket);
    if (!pendingReservation) {
      rejectUpgrade(socket, 409, 'CONFLICT', 'A Bedrock client is already connected');
      return;
    }
    void (async () => {
      try {
        const server = await getWsServer();
        if (pendingReservation.released || closed || socket.destroyed) {
          const wasClosed = closed;
          pendingReservation.release();
          if (!socket.destroyed && socket.writable)
            rejectUpgrade(
              socket,
              503,
              'UNLOADED',
              wasClosed ? 'Connect server is closed' : 'Upgrade socket closed',
            );
          return;
        }
        server.handleUpgrade(request, socket, head, (ws) => {
          const stillOwner =
            !pendingReservation.released && !closed && activeSocket === undefined;
          pendingReservation.release();
          if (!stillOwner) {
            try {
              ws.terminate();
            } catch {
              // ignore terminate failures on rejected upgrades
            }
            return;
          }
          adoptSocket(ws);
        });
        // ws.handleUpgrade may reject an invalid handshake without calling the
        // callback or throwing; socket.end()/destroy() or the timeout listeners
        // release the reservation, and this immediate check covers early end.
        if (!pendingReservation.released && (socket.destroyed || socket.writableEnded))
          pendingReservation.release();
      } catch {
        pendingReservation.release();
        if (!socket.destroyed)
          rejectUpgrade(socket, 500, 'INTERNAL', 'WebSocket upgrade failed');
      }
    })();
  }

  function isAuthorized(request: IncomingMessage): boolean {
    const provided = parseBearer(request.headers.authorization);
    return provided !== undefined && tokenMatches(provided, token);
  }

  async function handleRoute(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const method = request.method ?? 'GET';
    const pathname = url.pathname;
    const methodNotAllowed = () => new ConnectError('INVALID', 'Method not allowed', 405);

    if (pathname === '/mc/status') {
      if (method !== 'GET') throw methodNotAllowed();
      sendJson(response, 200, status());
      return;
    }
    if (pathname === '/mc/players') {
      if (method !== 'GET') throw methodNotAllowed();
      sendJson(response, 200, await forward('players', {}, response));
      return;
    }
    if (pathname === '/mc/inspect') {
      if (method !== 'POST') throw methodNotAllowed();
      const socket = activeSocket && ready ? activeSocket : undefined;
      const params = validateInspectParams(await readJsonBody(request, maxBodyBytes));
      sendJson(response, 200, await forward('inspect', params, response, socket ?? null));
      return;
    }
    if (pathname === '/mc/build') {
      if (method !== 'POST') throw methodNotAllowed();
      const socket = activeSocket && ready ? activeSocket : undefined;
      const params = validateBuildParams(await readJsonBody(request, maxBodyBytes));
      sendJson(response, 200, await forward('build', params, response, socket ?? null));
      return;
    }
    if (pathname === '/mc/plans') {
      if (method !== 'POST') throw methodNotAllowed();
      const socket = activeSocket && ready ? activeSocket : undefined;
      const planRequest = validatePlanRequest(await readJsonBody(request, maxBodyBytes));
      sendJson(response, 200, await forward('plan', planRequest, response, socket ?? null));
      return;
    }
    if (pathname === '/mc/instances') {
      if (method !== 'GET') throw methodNotAllowed();
      sendJson(response, 200, await forward('instances', {}, response));
      return;
    }
    const demolishMatch = /^\/mc\/instances\/([^/]+)\/demolish$/.exec(pathname);
    if (demolishMatch) {
      if (method !== 'POST') throw methodNotAllowed();
      const socket = activeSocket && ready ? activeSocket : undefined;
      const id = validateIdSegment(demolishMatch[1]!, 'instance id');
      const params = validateDemolishBody(await readJsonBody(request, maxBodyBytes), id);
      sendJson(response, 200, await forward('demolish', params, response, socket ?? null));
      return;
    }
    const restoreMatch = /^\/mc\/instances\/([^/]+)\/restore$/.exec(pathname);
    if (restoreMatch) {
      if (method !== 'POST') throw methodNotAllowed();
      const socket = activeSocket && ready ? activeSocket : undefined;
      const id = validateIdSegment(restoreMatch[1]!, 'instance id');
      const params = validateRestoreBody(await readJsonBody(request, maxBodyBytes), id);
      sendJson(response, 200, await forward('restore', params, response, socket ?? null));
      return;
    }
    const instanceMatch = /^\/mc\/instances\/([^/]+)$/.exec(pathname);
    if (instanceMatch) {
      if (method !== 'GET') throw methodNotAllowed();
      const id = validateIdSegment(instanceMatch[1]!, 'instance id');
      sendJson(response, 200, await forward('instance', { id }, response));
      return;
    }
    if (pathname === '/mc/clear') {
      if (method !== 'POST') throw methodNotAllowed();
      const socket = activeSocket && ready ? activeSocket : undefined;
      const params = validateClearBody(await readJsonBody(request, maxBodyBytes));
      sendJson(response, 200, await forward('clear', params, response, socket ?? null));
      return;
    }
    const operationMatch = /^\/mc\/operations\/([^/]+)$/.exec(pathname);
    if (operationMatch) {
      const id = validateIdSegment(operationMatch[1]!, 'operation id');
      if (method === 'GET') {
        sendJson(response, 200, await forward('operation', { id }, response));
        return;
      }
      if (method === 'DELETE') {
        sendJson(response, 200, await forward('cancelOperation', { id }, response));
        return;
      }
      throw methodNotAllowed();
    }
    const planBatchMatch = /^\/mc\/plans\/([^/]+)\/batches\/([^/]+)$/.exec(pathname);
    if (planBatchMatch) {
      if (method !== 'POST') throw methodNotAllowed();
      const socket = activeSocket && ready ? activeSocket : undefined;
      let id: string;
      try {
        id = decodeURIComponent(planBatchMatch[1]!);
      } catch {
        throw new ConnectError('INVALID', 'Invalid plan id encoding', 400);
      }
      if (!id || id.length > 64 || !/^[A-Za-z0-9._:-]+$/.test(id))
        throw new ConnectError('INVALID', 'Invalid plan id', 400);
      if (!/^\d+$/.test(planBatchMatch[2]!))
        throw new ConnectError('INVALID', 'Plan batch index must be a non-negative integer', 400);
      const index = Number(planBatchMatch[2]);
      if (!Number.isSafeInteger(index))
        throw new ConnectError('INVALID', 'Plan batch index must be a non-negative integer', 400);
      const batch = validatePlanBatch(await readJsonBody(request, maxBodyBytes), id, index);
      sendJson(response, 200, await forward('planBatch', { id, index, batch }, response, socket ?? null));
      return;
    }
    const planJobMatch = /^\/mc\/plans\/([^/]+)$/.exec(pathname);
    if (planJobMatch) {
      if (method !== 'GET') throw methodNotAllowed();
      let id: string;
      try {
        id = decodeURIComponent(planJobMatch[1]!);
      } catch {
        throw new ConnectError('INVALID', 'Invalid plan id encoding', 400);
      }
      if (!id) throw new ConnectError('INVALID', 'Plan id must not be empty', 400);
      sendJson(response, 200, await forward('job', { id }, response));
      return;
    }
    const jobMatch = /^\/mc\/jobs\/([^/]+)$/.exec(pathname);
    if (jobMatch) {
      let id: string;
      try {
        id = decodeURIComponent(jobMatch[1]!);
      } catch {
        throw new ConnectError('INVALID', 'Invalid job id encoding', 400);
      }
      if (!id) throw new ConnectError('INVALID', 'Job id must not be empty', 400);
      if (method === 'GET') {
        sendJson(response, 200, await forward('job', { id }, response));
        return;
      }
      if (method === 'DELETE') {
        sendJson(response, 200, await forward('cancel', { id }, response));
        return;
      }
      throw methodNotAllowed();
    }
    throw new ConnectError('NOT_FOUND', 'Unknown /mc/ endpoint', 404);
  }

  const controller: ConnectController = {
    async handleRequest(request, response, url) {
      let parsed: URL;
      try {
        parsed = url ?? new URL(request.url ?? '/', 'http://127.0.0.1');
      } catch {
        if (!response.headersSent && !response.writableEnded && !response.destroyed)
          sendJson(response, 400, { error: { code: 'INVALID', message: 'Invalid request URL' } });
        return true;
      }
      if (!parsed.pathname.startsWith(CONNECT_PATH_PREFIX)) return false;
      try {
        if (!isAuthorized(request)) throw new ConnectError('UNAUTHORIZED', 'Missing or invalid bearer token', 401);
        if (!originAllowed(request)) throw new ConnectError('FORBIDDEN', 'Cross-origin request denied', 403);
        await handleRoute(request, response, parsed);
      } catch (cause) {
        const error =
          cause instanceof ConnectError
            ? new ConnectError(cause.code, redact(cause.message), cause.status)
            : new ConnectError('INTERNAL', 'Internal connect error', 500);
        if (!response.headersSent && !response.writableEnded && !response.destroyed)
          sendJson(response, error.status, { error: { code: error.code, message: error.message } });
        else if (!response.writableEnded) response.end();
      }
      return true;
    },
    attach(server) {
      const listener = (request: IncomingMessage, socket: Duplex, head: Buffer) => handleUpgrade(request, socket, head);
      server.on('upgrade', listener);
      attached.set(server, listener);
      return () => {
        server.off('upgrade', listener);
        attached.delete(server);
      };
    },
    status,
    close() {
      if (closed) return;
      closed = true;
      failAllPending(new ConnectError('UNLOADED', 'Connect server closed', 503));
      const pendingReservation = reservation;
      if (pendingReservation) {
        pendingReservation.release();
        try {
          pendingReservation.socket.destroy();
        } catch {
          // ignore socket teardown failures
        }
      }
      const socket = activeSocket;
      activeSocket = undefined;
      ready = false;
      session = null;
      if (socket) closeWs(socket, 1001, 'Connect server closing');
      try {
        wsServer?.close();
      } catch {
        // ignore close failures during cleanup
      }
      wsServer = undefined;
      wsServerPromise = undefined;
    },
  };
  return controller;
}

export type StartConnectServerOptions = ConnectOptions &
  Readonly<{
    port?: number;
  }>;

/** Start the standalone 127.0.0.1-only HTTP server without importing preview/three. */
export async function startConnectServer(options: StartConnectServerOptions = {}): Promise<ConnectServerHandle> {
  const port = options.port ?? CONNECT_DEFAULT_PORT;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
    throw new Error('Connect port must be an integer from 0 to 65535');
  const controller = createConnectController(options);
  const server = createServer((request, response) => {
    void controller
      .handleRequest(request, response)
      .then((handled) => {
        if (!handled)
          sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Unknown endpoint' } });
      })
      .catch(() => {
        if (!response.headersSent && !response.writableEnded && !response.destroyed)
          sendJson(response, 500, { error: { code: 'INTERNAL', message: 'Internal connect error' } });
      });
  });
  const detach = controller.attach(server);
  let serverClosed = false;
  const handleClose = () => {
    if (serverClosed) return;
    serverClosed = true;
    controller.close();
    detach();
    try {
      server.close();
      server.closeAllConnections?.();
    } catch {
      // ignore close failures
    }
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  } catch (error) {
    handleClose();
    throw error;
  }
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  return { server, controller, port: boundPort, close: handleClose };
}
