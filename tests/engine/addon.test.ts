import assert from 'node:assert/strict';
import test from 'node:test';
import type { Dimension, Vector3 } from '@minecraft/server';
import type { SecretString } from '@minecraft/server-admin';
import type { HttpHeader } from '@minecraft/server-net';
import type {
  BuildJob,
  BuildOptions,
  BuildProgress,
  BuildResult,
  BuildStats,
} from '@bewright/bedrock';
import type { BuildingDefinition } from '@bewright/runtime';
import {
  ADDON_BUILD_LIMITS,
  ADDON_DEFAULTS,
  BLOCK_WHITELIST,
  createAddonController,
  type AddonBox,
  type AddonErrorCode,
  type AddonHost,
  type AddonInspectBlock,
  type AddonOptions,
  type AddonRawConfig,
  type AddonSocket,
} from '../../apps/addon/src/controller.js';

const DEFAULT_CONFIG: AddonRawConfig = {
  url: 'ws://127.0.0.1:4100/mc/ws',
  bounds: JSON.stringify({ min: [-10, 0, -10], max: [10, 10, 10] }),
  token: 'Bearer secret-token-value',
};

const PROGRAM_TEXT = JSON.stringify({
  version: 1,
  id: 'addon-wall',
  bounds: { min: [0, 0, 0], max: [2, 1, 1] },
  body: [{ op: 'fill', min: [0, 0, 0], max: [2, 1, 1], block: 'minecraft:stone' }],
});

class FakeSocket implements AddonSocket {
  isOpen = true;
  readonly sent: string[] = [];
  private readonly messageHandlers: Array<(message: string) => void> = [];
  private readonly closeHandlers: Array<() => void> = [];

  send(payload: string): void {
    if (!this.isOpen) throw new Error('WebSocketNotConnectedError');
    this.sent.push(payload);
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    for (const handler of this.closeHandlers) handler();
  }

  onMessage(callback: (message: string) => void): void {
    this.messageHandlers.push(callback);
  }

  onClose(callback: () => void): void {
    this.closeHandlers.push(callback);
  }

  receive(message: unknown): void {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    for (const handler of this.messageHandlers) handler(text);
  }

  drop(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    for (const handler of this.closeHandlers) handler();
  }

  messages(): Array<Record<string, unknown>> {
    return this.sent.map((payload) => JSON.parse(payload) as Record<string, unknown>);
  }
}

type FakeJobHandle = {
  job: BuildJob;
  readonly cancelCount: number;
  complete(result?: BuildResult): void;
  fail(error?: Record<string, unknown>): void;
  setWriting(blocksWritten: number, totalBlocks: number): void;
};

function createFakeJob(): FakeJobHandle {
  const progress = {
    phase: 'validating' as BuildProgress['phase'],
    blocksWritten: 0,
    totalBlocks: 0,
    generationSteps: 0,
  };
  let settled = false;
  let cancelCount = 0;
  let resolveDone!: (value: BuildResult) => void;
  let rejectDone!: (reason: unknown) => void;
  const done = new Promise<BuildResult>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const job: BuildJob = {
    cancel() {
      cancelCount++;
      if (settled) return;
      settled = true;
      progress.phase = 'cancelled';
      const stats: BuildStats = {
        blocksWritten: progress.blocksWritten,
        fillCalls: 1,
        retries: 0,
        ticks: 1,
      };
      const error = Object.assign(new Error('Build cancelled'), {
        name: 'BuildError',
        code: 'CANCELLED',
        reason: 'Build cancelled',
        stats,
        phase: 'cancelled',
      });
      rejectDone(error);
    },
    done,
    progress,
  };
  return {
    job,
    get cancelCount() {
      return cancelCount;
    },
    complete(result?: BuildResult) {
      if (settled) return;
      settled = true;
      progress.phase = 'done';
      const stats = result?.stats ?? { blocksWritten: 2, fillCalls: 1, retries: 0, ticks: 1 };
      progress.blocksWritten = stats.blocksWritten;
      progress.totalBlocks = stats.blocksWritten;
      resolveDone(
        result ?? {
          bounds: { min: [0, 0, 0], max: [2, 1, 1] },
          anchors: {},
          stats,
        },
      );
    },
    fail(error?: Record<string, unknown>) {
      if (settled) return;
      settled = true;
      progress.phase = 'failed';
      rejectDone(
        error ??
          Object.assign(new Error('boom'), {
            name: 'BuildError',
            code: 'WRITE_FAILED',
            reason: 'boom',
            stats: { blocksWritten: 0, fillCalls: 1, retries: 0, ticks: 1 },
            phase: 'failed',
          }),
      );
    },
    setWriting(blocksWritten: number, totalBlocks: number) {
      progress.phase = 'writing';
      progress.blocksWritten = blocksWritten;
      progress.totalBlocks = totalBlocks;
      progress.generationSteps = 1;
    },
  };
}

function createFixture() {
  let tick = 1;
  const scheduled: Array<() => void> = [];
  const timeouts = new Map<number, { at: number; callback: () => void }>();
  let nextTimeoutId = 0;
  const timeoutDelays: number[] = [];
  const logs: Array<{ level: string; message: string }> = [];
  let rawConfig: AddonRawConfig = DEFAULT_CONFIG;
  const sockets: FakeSocket[] = [];
  const connectionAttempts: Array<{ url: string; headers: HttpHeader[] }> = [];
  const connectQueue: Array<Error | 'ok'> = [];
  const startedJobs: Array<{ definition: BuildingDefinition; options: BuildOptions; handle: FakeJobHandle }> = [];
  let startBuildError: unknown;
  let playerReads = 0;
  let players: Array<{ name: string; dimension: string; location: Vector3 }> = [
    { name: 'Alex', dimension: 'overworld', location: { x: 1.5, y: 64, z: -2.5 } },
  ];
  const inspectCalls: AddonBox[] = [];
  let inspectImpl: (box: AddonBox) => AddonInspectBlock[] = (box) => {
    const blocks: AddonInspectBlock[] = [];
    for (let x = box.min[0]; x < box.max[0]; x++) {
      for (let y = box.min[1]; y < box.max[1]; y++) {
        for (let z = box.min[2]; z < box.max[2]; z++) {
          blocks.push({ x, y, z, name: 'minecraft:stone', states: { axis: 'x' } });
        }
      }
    }
    return blocks;
  };
  let worldId = 'world-test';

  const host: AddonHost = {
    readConfig() {
      return rawConfig;
    },
    createHeader(key: string, value: string | SecretString) {
      return { key, value } as unknown as HttpHeader;
    },
    async connect(url: string, headers: HttpHeader[]) {
      connectionAttempts.push({ url, headers });
      const next = connectQueue.shift();
      if (next instanceof Error) throw next;
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    schedule(callback: () => void) {
      scheduled.push(callback);
    },
    scheduleTimeout(callback: () => void, ticks: number) {
      const id = ++nextTimeoutId;
      timeoutDelays.push(ticks);
      timeouts.set(id, { at: tick + ticks, callback });
      return id;
    },
    clearTimeout(timeoutId: number) {
      timeouts.delete(timeoutId);
    },
    currentTick() {
      return tick;
    },
    getWorldId() {
      return worldId;
    },
    getOverworld() {
      return { id: 'overworld' } as unknown as Dimension;
    },
    getPlayers() {
      playerReads++;
      return players.map((player) => ({
        ...player,
        location: { ...player.location },
      }));
    },
    inspectBlocks(box: AddonBox) {
      inspectCalls.push(box);
      return inspectImpl(box);
    },
    startBuild(definition: BuildingDefinition, options: BuildOptions) {
      if (startBuildError !== undefined) throw startBuildError;
      const handle = createFakeJob();
      startedJobs.push({ definition, options, handle });
      return handle.job;
    },
    log(level, message) {
      logs.push({ level, message });
    },
  };

  async function flush(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.resolve();
  }

  return {
    host,
    sockets,
    connectionAttempts,
    timeoutDelays,
    logs,
    startedJobs,
    inspectCalls,
    scheduled,
    get tick() {
      return tick;
    },
    get playerReads() {
      return playerReads;
    },
    get pendingTimeouts() {
      return timeouts.size;
    },
    setConfig(config: AddonRawConfig) {
      rawConfig = config;
    },
    setWorldId(id: string) {
      worldId = id;
    },
    setPlayers(next: Array<{ name: string; dimension: string; location: Vector3 }>) {
      players = next;
    },
    setInspect(fn: (box: AddonBox) => AddonInspectBlock[]) {
      inspectImpl = fn;
    },
    queueConnect(result: Error | 'ok') {
      connectQueue.push(result);
    },
    setStartBuildError(error: unknown) {
      startBuildError = error;
    },
    async flush() {
      await flush();
    },
    runScheduled() {
      const callbacks = scheduled.splice(0);
      for (const callback of callbacks) callback();
    },
    runTick() {
      tick++;
      this.runScheduled();
    },
    advanceTicks(ticks: number) {
      tick += ticks;
    },
    runNextTimeout() {
      const next = [...timeouts.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) return false;
      const [id, entry] = next;
      timeouts.delete(id);
      tick = Math.max(tick, entry.at);
      entry.callback();
      return true;
    },
  };
}

async function connectReady(options?: AddonOptions, config = DEFAULT_CONFIG) {
  const fixture = createFixture();
  fixture.setConfig(config);
  const controller = createAddonController(fixture.host, options);
  controller.start();
  await fixture.flush();
  const socket = fixture.sockets.at(-1);
  assert.ok(socket, 'expected a WebSocket connection');
  socket.receive({ type: 'ready', version: 1 });
  return { fixture, controller, socket };
}

function responseFor(socket: FakeSocket, id: string): Record<string, unknown> {
  const response = socket
    .messages()
    .find((message) => message.type === 'response' && message.id === id);
  assert.ok(response, `missing response for request ${id}`);
  return response;
}

test('rejects missing or invalid configuration without connecting or logging secrets', async () => {
  const cases: Array<{ config: AddonRawConfig; reason: RegExp; secret?: string }> = [
    { config: {}, reason: /bewrightUrl/ },
    { config: { ...DEFAULT_CONFIG, verification: 'fast' }, reason: /bewrightVerification/ },
    {
      config: { ...DEFAULT_CONFIG, token: undefined },
      reason: /bewrightToken/,
      secret: 'secret-token-value',
    },
    {
      config: { ...DEFAULT_CONFIG, url: 'http://127.0.0.1:4100/mc/ws', token: 'Bearer do-not-log-me' },
      reason: /bewrightUrl/,
      secret: 'do-not-log-me',
    },
    {
      config: { ...DEFAULT_CONFIG, bounds: '{broken', token: 'Bearer do-not-log-me' },
      reason: /bewrightBounds/,
      secret: 'do-not-log-me',
    },
    {
      config: {
        ...DEFAULT_CONFIG,
        bounds: JSON.stringify({ min: [0, 0, 0], max: [1.5, 1, 1] }),
        token: 'Bearer do-not-log-me',
      },
      reason: /bewrightBounds/,
      secret: 'do-not-log-me',
    },
    {
      config: { ...DEFAULT_CONFIG, url: 'ws://192.168.1.5:4100/mc/ws', token: 'Bearer do-not-log-me' },
      reason: /bewrightUrl/,
      secret: 'do-not-log-me',
    },
    {
      config: { ...DEFAULT_CONFIG, url: 'ws://example.com:4100/mc/ws', token: 'Bearer do-not-log-me' },
      reason: /bewrightUrl/,
      secret: 'do-not-log-me',
    },
    {
      config: { ...DEFAULT_CONFIG, url: 'ws://127.0.0.1:4100/other', token: 'Bearer do-not-log-me' },
      reason: /bewrightUrl/,
      secret: 'do-not-log-me',
    },
    {
      config: { ...DEFAULT_CONFIG, url: 'ws://127.0.0.1:4100/mc/ws?leak=1', token: 'Bearer do-not-log-me' },
      reason: /bewrightUrl/,
      secret: 'do-not-log-me',
    },
    {
      config: { ...DEFAULT_CONFIG, url: 'ws://user@127.0.0.1:4100/mc/ws', token: 'Bearer do-not-log-me' },
      reason: /bewrightUrl/,
      secret: 'do-not-log-me',
    },
  ];
  for (const item of cases) {
    const fixture = createFixture();
    fixture.setConfig(item.config);
    const controller = createAddonController(fixture.host);
    controller.start();
    await fixture.flush();
    assert.equal(fixture.connectionAttempts.length, 0);
    assert.equal(fixture.pendingTimeouts, 0);
    assert.equal(controller.connected, false);
    const text = fixture.logs.map((entry) => entry.message).join('\n');
    assert.match(text, item.reason);
    if (item.secret) assert.equal(text.includes(item.secret), false);
    assert.equal(text.includes('Bearer '), false);
  }
});

test('sends hello/session, gates requests on ready, and uses Authorization header without logging credentials', async () => {
  const fixture = createFixture();
  fixture.setWorldId('world-alpha');
  const controller = createAddonController(fixture.host);
  controller.start();
  await fixture.flush();
  assert.equal(fixture.connectionAttempts.length, 1);
  const attempt = fixture.connectionAttempts[0]!;
  assert.equal(attempt.url, DEFAULT_CONFIG.url);
  assert.equal(attempt.headers.length, 1);
  const header = attempt.headers[0] as unknown as { key: string; value: unknown };
  assert.equal(header.key, 'Authorization');
  assert.equal(header.value, DEFAULT_CONFIG.token);

  const socket = fixture.sockets[0]!;
  const hello = socket.messages()[0];
  assert.deepEqual(Object.keys(hello!).sort(), ['session', 'type', 'version']);
  assert.equal(hello!.type, 'hello');
  assert.equal(hello!.version, 1);
  assert.equal(typeof hello!.session, 'string');
  assert.match(hello!.session as string, /^world-alpha:/);
  assert.equal(controller.connected, true);
  assert.equal(controller.session, hello!.session);

  // Requests before ready are ignored.
  socket.receive({ type: 'request', id: 'early', method: 'players', params: {} });
  fixture.runTick();
  await fixture.flush();
  assert.equal(fixture.playerReads, 0);
  assert.equal(socket.messages().filter((m) => m.type === 'response').length, 0);

  socket.receive({ type: 'ready', version: 2 });
  socket.receive({ type: 'request', id: 'wrong-version', method: 'players', params: {} });
  fixture.runTick();
  await fixture.flush();
  assert.equal(fixture.playerReads, 0);

  socket.receive({ type: 'ready', version: 1 });
  socket.receive({ type: 'request', id: 'p1', method: 'players', params: {} });
  assert.equal(fixture.playerReads, 0, 'world reads must wait for a scheduled writable tick');
  fixture.runTick();
  await fixture.flush();
  assert.equal(fixture.playerReads, 1);
  const reply = responseFor(socket, 'p1');
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, {
    players: [{ name: 'Alex', dimension: 'overworld', location: { x: 1.5, y: 64, z: -2.5 } }],
  });

  socket.receive('{not json');
  socket.receive({ type: 'request', id: 'bad-method', method: 'nope', params: {} });
  socket.receive({ type: 'request', method: 'players', params: {} });
  fixture.runTick();
  await fixture.flush();
  const bad = responseFor(socket, 'bad-method');
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.error, { code: 'INVALID', message: 'Unknown method: nope' });

  const logText = fixture.logs.map((entry) => entry.message).join('\n');
  assert.equal(logText.includes('secret-token-value'), false);
  assert.equal(logText.includes('Bearer '), false);
  controller.stop();
});

test('inspect enforces overworld, configured bounds, 512-cell size and writable tick reads', async () => {
  const { fixture, controller, socket } = await connectReady();
  const sendInspect = async (id: string, params: unknown) => {
    socket.receive({ type: 'request', id, method: 'inspect', params });
    fixture.runTick();
    await fixture.flush();
    return responseFor(socket, id);
  };

  const nether = await sendInspect('nether', {
    dimension: 'nether',
    min: [-1, 0, -1],
    max: [1, 1, 1],
  });
  assert.equal(nether.ok, false);
  assert.equal((nether.error as { code: AddonErrorCode }).code, 'FORBIDDEN');

  const outside = await sendInspect('outside', {
    dimension: 'overworld',
    min: [9, 0, 9],
    max: [11, 1, 11],
  });
  assert.equal(outside.ok, false);
  assert.equal((outside.error as { code: AddonErrorCode }).code, 'FORBIDDEN');

  const tooLarge = await sendInspect('too-large', {
    dimension: 'overworld',
    min: [-5, 0, -5],
    max: [4, 9, 4],
  });
  assert.equal(tooLarge.ok, false);
  assert.equal((tooLarge.error as { code: AddonErrorCode }).code, 'INVALID');

  const inverted = await sendInspect('inverted', {
    dimension: 'overworld',
    min: [1, 0, 0],
    max: [1, 1, 1],
  });
  assert.equal(inverted.ok, false);
  assert.equal((inverted.error as { code: AddonErrorCode }).code, 'INVALID');

  const badFloat = await sendInspect('float', {
    dimension: 'overworld',
    min: [0, 0, 0],
    max: [1.5, 1, 1],
  });
  assert.equal(badFloat.ok, false);
  assert.equal((badFloat.error as { code: AddonErrorCode }).code, 'INVALID');

  fixture.setInspect(() => [{ x: 0, y: 0, z: 0, name: 'minecraft:stone', states: { axis: 'y' } }]);
  assert.equal(fixture.inspectCalls.length, 0);
  const valid = await sendInspect('valid', {
    dimension: 'overworld',
    min: [0, 0, 0],
    max: [1, 1, 1],
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.result, {
    blocks: [{ x: 0, y: 0, z: 0, name: 'minecraft:stone', states: { axis: 'y' } }],
  });
  assert.equal(fixture.inspectCalls.length, 1);
  assert.deepEqual(fixture.inspectCalls[0], {
    min: [0, 0, 0],
    max: [1, 1, 1],
  });

  fixture.setInspect(() => {
    throw Object.assign(new Error('Unloaded chunk at 0,0,0'), { code: 'UNLOADED' });
  });
  const unloaded = await sendInspect('unloaded', {
    dimension: 'overworld',
    min: [0, 0, 0],
    max: [1, 1, 1],
  });
  assert.equal(unloaded.ok, false);
  assert.equal((unloaded.error as { code: AddonErrorCode }).code, 'UNLOADED');
  controller.stop();
});

test('build enforces permissions, whitelist, integer arguments, size limits, and reports lifecycle results', async () => {
  const { fixture, controller, socket } = await connectReady();
  const sendRequest = async (id: string, method: string, params: unknown) => {
    socket.receive({ type: 'request', id, method, params });
    fixture.runTick();
    await fixture.flush();
    return responseFor(socket, id);
  };
  const buildParams = (overrides: Record<string, unknown> = {}) => ({
    id: 'job-one',
    program: PROGRAM_TEXT,
    origin: { x: 0, y: 0, z: 0 },
    dimension: 'overworld',
    ...overrides,
  });

  const invalidCases: Array<{ id: string; params: unknown; code: AddonErrorCode }> = [
    { id: 'b-nether', params: buildParams({ dimension: 'nether' }), code: 'FORBIDDEN' },
    { id: 'b-outside', params: buildParams({ origin: { x: 9, y: 0, z: 0 } }), code: 'FORBIDDEN' },
    {
      id: 'b-sand',
      params: buildParams({
        program: JSON.stringify({
          version: 1,
          id: 'sand',
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:sand' }],
        }),
      }),
      code: 'FORBIDDEN',
    },
    {
      id: 'b-gravel',
      params: buildParams({
        program: JSON.stringify({
          version: 1,
          id: 'gravel',
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:gravel' }],
        }),
      }),
      code: 'FORBIDDEN',
    },
    {
      id: 'b-tnt',
      params: buildParams({
        program: JSON.stringify({
          version: 1,
          id: 'tnt',
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          body: [{ op: 'set', at: [0, 0, 0], block: 'minecraft:tnt' }],
        }),
      }),
      code: 'FORBIDDEN',
    },
    {
      id: 'b-namespace',
      params: buildParams({
        program: JSON.stringify({
          version: 1,
          id: 'ns',
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          body: [{ op: 'set', at: [0, 0, 0], block: 'other:stone' }],
        }),
      }),
      code: 'FORBIDDEN',
    },
    {
      id: 'b-no-namespace',
      params: buildParams({
        program: JSON.stringify({
          version: 1,
          id: 'plain',
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          body: [{ op: 'set', at: [0, 0, 0], block: 'stone' }],
        }),
      }),
      code: 'INVALID',
    },
    { id: 'b-origin', params: buildParams({ origin: { x: 0.5, y: 0, z: 0 } }), code: 'INVALID' },
    { id: 'b-params-float', params: buildParams({ params: { width: 1.5 } }), code: 'INVALID' },
    { id: 'b-params-unknown', params: buildParams({ params: { unknown: 1 } }), code: 'INVALID' },
    { id: 'b-json', params: buildParams({ program: '{broken' }), code: 'INVALID' },
    { id: 'b-size', params: buildParams({ program: 'x'.repeat(65_537) }), code: 'INVALID' },
  ];
  for (const item of invalidCases) {
    const reply = await sendRequest(item.id, 'build', item.params);
    assert.equal(reply.ok, false, item.id);
    assert.equal((reply.error as { code: AddonErrorCode }).code, item.code, item.id);
  }
  assert.equal(fixture.startedJobs.length, 0);

  const started = await sendRequest('start-1', 'build', buildParams({ params: { seed: 1 } }));
  assert.equal(started.ok, true);
  const initial = started.result as Record<string, unknown>;
  assert.equal(initial.id, 'job-one');
  assert.equal(initial.phase, 'validating');
  assert.deepEqual(initial.progress, {
    phase: 'validating',
    blocksWritten: 0,
    totalBlocks: 0,
    generationSteps: 0,
  });
  assert.equal(fixture.startedJobs.length, 1);
  const startedCall = fixture.startedJobs[0]!;
  assert.equal(startedCall.definition.id, 'addon-wall');
  assert.equal(startedCall.options.dimension.id, 'overworld');
  assert.equal(startedCall.options.verification, 'full');
  assert.deepEqual(startedCall.options.origin, { x: 0, y: 0, z: 0 });
  assert.deepEqual(startedCall.options.allowedBounds, { min: [-10, 0, -10], max: [10, 10, 10] });
  assert.deepEqual(startedCall.options.params, { seed: 1 });
  assert.deepEqual(startedCall.options.limits, ADDON_BUILD_LIMITS);

  startedCall.handle.setWriting(1, 2);
  const progressReply = await sendRequest('job-progress', 'job', { id: 'job-one' });
  assert.equal(progressReply.ok, true);
  const writing = progressReply.result as Record<string, unknown>;
  assert.equal(writing.phase, 'writing');
  assert.deepEqual(writing.progress, {
    phase: 'writing',
    blocksWritten: 1,
    totalBlocks: 2,
    generationSteps: 1,
  });

  const result: BuildResult = {
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    anchors: { exit: { x: 1, y: 0, z: 0 } },
    stats: { blocksWritten: 2, fillCalls: 1, retries: 0, ticks: 2 },
  };
  startedCall.handle.complete(result);
  await fixture.flush();
  const done = await sendRequest('job-done', 'job', { id: 'job-one' });
  assert.equal(done.ok, true);
  const doneResult = done.result as Record<string, unknown>;
  assert.equal(doneResult.phase, 'done');
  assert.deepEqual(doneResult.stats, result.stats);
  assert.deepEqual(doneResult.bounds, result.bounds);
  assert.deepEqual(doneResult.anchors, result.anchors);
  assert.deepEqual(doneResult.result, {
    bounds: result.bounds,
    anchors: result.anchors,
    stats: result.stats,
  });
  assert.equal(startedCall.handle.cancelCount, 0);

  const cancelDone = await sendRequest('cancel-done', 'cancel', { id: 'job-one' });
  assert.equal(cancelDone.ok, true);
  assert.equal((cancelDone.result as Record<string, unknown>).phase, 'done');
  assert.equal(startedCall.handle.cancelCount, 0);
  controller.stop();
});

test('synchronous expected validation failures form error responses directly inside the scheduled tick', async () => {
  const { fixture, controller, socket } = await connectReady();
  socket.receive({
    type: 'request',
    id: 'expected-403',
    method: 'build',
    params: {
      id: 'forbidden-job',
      program: PROGRAM_TEXT,
      origin: { x: 0, y: 0, z: 0 },
      dimension: 'nether',
    },
  });
  assert.equal(socket.messages().some((message) => message.id === 'expected-403'), false);
  fixture.runScheduled();
  const immediate = responseFor(socket, 'expected-403');
  assert.equal(immediate.ok, false);
  assert.deepEqual(immediate.error, { code: 'FORBIDDEN', message: 'Only the overworld dimension is allowed' });
  assert.equal(fixture.startedJobs.length, 0);
  await fixture.flush();
  assert.equal(socket.messages().filter((message) => message.id === 'expected-403').length, 1);
  controller.stop();
});

test('asynchronous job.done failures are observed and reported without swallowing their error', async () => {
  const { fixture, controller, socket } = await connectReady();
  socket.receive({
    type: 'request',
    id: 'start-failing',
    method: 'build',
    params: {
      id: 'failing-job',
      program: PROGRAM_TEXT,
      origin: { x: 0, y: 0, z: 0 },
      dimension: 'overworld',
    },
  });
  fixture.runTick();
  await fixture.flush();
  assert.equal((responseFor(socket, 'start-failing').ok as boolean), true);
  assert.equal(fixture.startedJobs.length, 1);
  fixture.startedJobs[0]!.handle.fail({
    name: 'BuildError',
    code: 'UNLOADED',
    reason: 'Chunk remained unloaded after 2 retries',
    stats: { blocksWritten: 3, fillCalls: 4, retries: 2, ticks: 5 },
    phase: 'failed',
    location: { x: 1, y: 2, z: 3 },
  });
  await fixture.flush();
  socket.receive({ type: 'request', id: 'query-failed', method: 'job', params: { id: 'failing-job' } });
  fixture.runTick();
  await fixture.flush();
  const reply = responseFor(socket, 'query-failed');
  assert.equal(reply.ok, true);
  const job = reply.result as Record<string, unknown>;
  assert.equal(job.phase, 'failed');
  assert.equal(job.reason, 'Chunk remained unloaded after 2 retries');
  assert.deepEqual(job.error, {
    code: 'UNLOADED',
    message: 'Chunk remained unloaded after 2 retries',
    stats: { blocksWritten: 3, fillCalls: 4, retries: 2, ticks: 5 },
  });
  assert.deepEqual(job.stats, { blocksWritten: 3, fillCalls: 4, retries: 2, ticks: 5 });
  controller.stop();
});

test('build jobs are idempotent per id, conflict on changed payload, bound concurrency/history, and cancel without rollback', async () => {
  const { fixture, controller, socket } = await connectReady({
    maxActiveJobs: 2,
    maxHistoryJobs: 2,
    dedupTicks: 10,
  });
  const sendRequest = async (id: string, method: string, params: unknown) => {
    socket.receive({ type: 'request', id, method, params });
    fixture.runTick();
    await fixture.flush();
    return responseFor(socket, id);
  };
  const build = (taskId: string, x = 0) => ({
    id: taskId,
    program: PROGRAM_TEXT,
    origin: { x, y: 0, z: 0 },
    dimension: 'overworld',
    params: { seed: 1 },
  });

  assert.equal((await sendRequest('s1', 'build', build('job-1', 0))).ok, true);
  assert.equal((await sendRequest('s2', 'build', build('job-2', 2))).ok, true);
  assert.equal(fixture.startedJobs.length, 2);

  const duplicate = await sendRequest('dup', 'build', build('job-1', 0));
  assert.equal(duplicate.ok, true);
  assert.equal((duplicate.result as Record<string, unknown>).id, 'job-1');
  assert.equal(fixture.startedJobs.length, 2, 'duplicate id must not start a second job');

  const conflict = await sendRequest('conflict', 'build', build('job-1', 3));
  assert.equal(conflict.ok, false);
  assert.equal((conflict.error as { code: AddonErrorCode }).code, 'CONFLICT');

  const busy = await sendRequest('busy', 'build', build('job-3', 4));
  assert.equal(busy.ok, false);
  assert.equal((busy.error as { code: AddonErrorCode }).code, 'BUSY');

  const cancelUnknown = await sendRequest('cancel-unknown', 'cancel', { id: 'missing' });
  assert.equal((cancelUnknown.error as { code: AddonErrorCode }).code, 'NOT_FOUND');
  const jobUnknown = await sendRequest('job-unknown', 'job', { id: 'missing' });
  assert.equal((jobUnknown.error as { code: AddonErrorCode }).code, 'NOT_FOUND');

  const job2 = fixture.startedJobs[1]!.handle;
  const cancel2 = await sendRequest('cancel-2', 'cancel', { id: 'job-2' });
  assert.equal(cancel2.ok, true);
  const cancelled = cancel2.result as Record<string, unknown>;
  assert.equal(cancelled.phase, 'cancelled');
  assert.equal((cancelled.error as { code: string }).code, 'CANCELLED');
  assert.equal(job2.cancelCount, 1);

  const duplicateCancelled = await sendRequest('dup-cancelled', 'build', build('job-2', 2));
  assert.equal(duplicateCancelled.ok, true);
  assert.equal((duplicateCancelled.result as Record<string, unknown>).phase, 'cancelled');
  assert.equal(fixture.startedJobs.length, 2);

  fixture.advanceTicks(1);
  fixture.startedJobs[0]!.handle.complete({
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    anchors: {},
    stats: { blocksWritten: 2, fillCalls: 1, retries: 0, ticks: 1 },
  });
  await fixture.flush();
  fixture.advanceTicks(1);
  assert.equal((await sendRequest('s3', 'build', build('job-3', 4))).ok, true);
  assert.equal(fixture.startedJobs.length, 3);
  fixture.startedJobs[2]!.handle.complete({
    bounds: { min: [4, 0, 0], max: [6, 1, 1] },
    anchors: {},
    stats: { blocksWritten: 2, fillCalls: 1, retries: 0, ticks: 1 },
  });
  await fixture.flush();

  // History keeps only the newest two terminal jobs; job-2 was evicted.
  const evicted = await sendRequest('job-evicted', 'job', { id: 'job-2' });
  assert.equal(evicted.ok, false);
  assert.equal((evicted.error as { code: AddonErrorCode }).code, 'NOT_FOUND');

  // job-1 is still inside the retention count but expires after the dedup window.
  assert.equal((await sendRequest('job-retained', 'job', { id: 'job-1' })).ok, true);
  fixture.advanceTicks(11);
  const expired = await sendRequest('job-expired', 'job', { id: 'job-1' });
  assert.equal(expired.ok, false);
  assert.equal((expired.error as { code: AddonErrorCode }).code, 'NOT_FOUND');
  const reused = await sendRequest('reused', 'build', build('job-1', 0));
  assert.equal(reused.ok, true);
  assert.equal(fixture.startedJobs.length, 4, 'expired id can be reused after the dedup window');
  controller.stop();
});

test('connection failures use bounded exponential backoff and stop after the failure cap', async () => {
  const fixture = createFixture();
  for (let i = 0; i < 5; i++) fixture.queueConnect(new Error(`network down ${i + 1}`));
  const controller = createAddonController(fixture.host, {
    reconnectBaseTicks: 2,
    reconnectMaxTicks: 8,
    maxConnectFailures: 5,
  });
  controller.start();
  await fixture.flush();
  assert.equal(fixture.connectionAttempts.length, 1);
  assert.deepEqual(fixture.timeoutDelays, [2]);

  for (let expected = 2; expected <= 4; expected++) {
    assert.equal(fixture.runNextTimeout(), true);
    await fixture.flush();
    assert.equal(fixture.connectionAttempts.length, expected);
  }
  assert.equal(fixture.pendingTimeouts, 1);
  assert.equal(fixture.runNextTimeout(), true);
  await fixture.flush();
  assert.equal(fixture.connectionAttempts.length, 5);
  // After the fifth failure the controller suspends instead of scheduling forever.
  assert.deepEqual(fixture.timeoutDelays, [2, 4, 8, 8]);
  assert.equal(fixture.sockets.length, 0);
  assert.equal(controller.suspended, true);
  assert.equal(fixture.pendingTimeouts, 0);
  const logs = fixture.logs.map((entry) => entry.message).join('\n');
  assert.match(logs, /Connection attempt failed: Error/);
  assert.equal(logs.includes('network down 1'), false);
  assert.equal(logs.includes('secret-token-value'), false);

  // Calling start() again resumes after the cap and succeeds once network is back.
  controller.start();
  await fixture.flush();
  assert.equal(fixture.connectionAttempts.length, 6);
  assert.equal(fixture.sockets.length, 1);
  assert.equal(controller.suspended, false);
  assert.equal(controller.connected, true);
  assert.equal(fixture.pendingTimeouts, 1, 'connected socket waits for ready with a handshake timeout');
  fixture.sockets[0]!.receive({ type: 'ready', version: 1 });
  assert.equal(fixture.pendingTimeouts, 0, 'ready clears the handshake timeout');
  controller.stop();
  assert.equal(controller.connected, false);
});

test('accepts loopback ws and wss paths only for configured WebSocket URLs', async () => {
  for (const url of [
    'ws://localhost:4100/mc/ws',
    'wss://remote.example/mc/ws',
    'wss://127.0.0.1:4100/mc/ws',
  ]) {
    const fixture = createFixture();
    fixture.setConfig({ ...DEFAULT_CONFIG, url });
    const controller = createAddonController(fixture.host);
    controller.start();
    await fixture.flush();
    assert.equal(fixture.connectionAttempts.length, 1, url);
    assert.equal(fixture.connectionAttempts[0]!.url, url);
    controller.stop();
  }
});

test('handshake timeouts and early closes count toward the failure cap and clear timers', async () => {
  const fixture = createFixture();
  fixture.queueConnect(new Error('native handshake failure Bearer SECRET-XYZ'));
  const controller = createAddonController(fixture.host, {
    reconnectBaseTicks: 2,
    reconnectMaxTicks: 8,
    handshakeTimeoutTicks: 5,
    maxConnectFailures: 4,
  });
  controller.start();
  await fixture.flush();
  assert.equal(fixture.connectionAttempts.length, 1);
  assert.equal(fixture.pendingTimeouts, 1);
  assert.deepEqual(fixture.timeoutDelays, [2]);
  const initialLogs = fixture.logs.map((entry) => entry.message).join('\n');
  assert.equal(initialLogs.includes('native handshake failure'), false);
  assert.equal(initialLogs.includes('SECRET-XYZ'), false);
  assert.match(initialLogs, /Connection attempt failed: Error/);

  fixture.runNextTimeout();
  await fixture.flush();
  assert.equal(fixture.connectionAttempts.length, 2);
  assert.equal(fixture.sockets.length, 1);
  assert.equal(fixture.pendingTimeouts, 1);
  // Handshake timeout counts as the second consecutive failure (delay 4, not reset to 2).
  assert.deepEqual(fixture.timeoutDelays, [2, 5]);

  fixture.runNextTimeout();
  await fixture.flush();
  assert.equal(fixture.sockets[0]!.isOpen, false);
  assert.equal(controller.connected, false);
  assert.equal(fixture.pendingTimeouts, 1);
  assert.deepEqual(fixture.timeoutDelays, [2, 5, 4]);

  // Late ready from the timed-out socket must not revive it or clear timers.
  fixture.sockets[0]!.receive({ type: 'ready', version: 1 });
  assert.equal(controller.connected, false);
  assert.equal(fixture.pendingTimeouts, 1);

  fixture.runNextTimeout();
  await fixture.flush();
  assert.equal(fixture.connectionAttempts.length, 3);
  assert.equal(fixture.pendingTimeouts, 1);
  assert.equal(fixture.timeoutDelays.at(-1), 5);
  fixture.sockets[1]!.drop();
  await fixture.flush();
  assert.equal(fixture.pendingTimeouts, 1);
  assert.equal(fixture.timeoutDelays.at(-1), 8);

  fixture.runNextTimeout();
  await fixture.flush();
  assert.equal(fixture.connectionAttempts.length, 4);
  assert.equal(fixture.sockets.length, 3);
  assert.equal(fixture.pendingTimeouts, 1);
  fixture.sockets[2]!.drop();
  await fixture.flush();
  assert.equal(controller.suspended, true);
  assert.equal(fixture.pendingTimeouts, 0);
  assert.equal(fixture.connectionAttempts.length, 4);
});

test('native connect errors cannot leak an unreadable SecretString token through logs', async () => {
  const fixture = createFixture();
  const opaqueSecret = { constructor: { name: 'SecretString' } } as unknown as SecretString;
  fixture.setConfig({ ...DEFAULT_CONFIG, token: opaqueSecret });
  await fixture.flush();
  fixture.queueConnect(new Error('raw native handshake message with token-value'));
  const controller = createAddonController(fixture.host);
  controller.start();
  await fixture.flush();
  const logText = fixture.logs.map((entry) => entry.message).join('\n');
  assert.equal(logText.includes('raw native handshake message'), false);
  assert.equal(logText.includes('token-value'), false);
  assert.match(logText, /Connection attempt failed: Error/);
  controller.stop();
});

test('disconnects keep running jobs, drop stale messages, rotate sessions, and never replay old responses', async () => {
  const fixture = createFixture();
  fixture.setWorldId('world-beta');
  const controller = createAddonController(fixture.host, { reconnectBaseTicks: 2, reconnectMaxTicks: 4 });
  controller.start();
  await fixture.flush();
  const first = fixture.sockets[0]!;
  first.receive({ type: 'ready', version: 1 });
  const firstHello = first.messages()[0]!;

  first.receive({
    type: 'request',
    id: 'start',
    method: 'build',
    params: {
      id: 'running-job',
      program: PROGRAM_TEXT,
      origin: { x: 0, y: 0, z: 0 },
      dimension: 'overworld',
    },
  });
  fixture.runTick();
  await fixture.flush();
  assert.equal((responseFor(first, 'start').ok as boolean), true);
  assert.equal(fixture.startedJobs.length, 1);
  const handle = fixture.startedJobs[0]!.handle;

  // Queue a request on the old session, then disconnect before its tick runs.
  first.receive({
    type: 'request',
    id: 'stale-inspect',
    method: 'inspect',
    params: { dimension: 'overworld', min: [0, 0, 0], max: [1, 1, 1] },
  });
  first.drop();
  fixture.runTick();
  await fixture.flush();
  assert.equal(fixture.inspectCalls.length, 0, 'old queued request must be dropped after disconnect');
  assert.equal(fixture.pendingTimeouts, 1);

  // Job keeps running while disconnected and completes.
  handle.complete({
    bounds: { min: [0, 0, 0], max: [2, 1, 1] },
    anchors: { exit: { x: 1, y: 0, z: 0 } },
    stats: { blocksWritten: 2, fillCalls: 1, retries: 0, ticks: 3 },
  });
  await fixture.flush();

  // Reconnect creates a fresh session and only sends hello (no replay).
  assert.equal(fixture.runNextTimeout(), true);
  await fixture.flush();
  const second = fixture.sockets[1]!;
  const secondHello = second.messages()[0]!;
  assert.equal(secondHello.type, 'hello');
  assert.equal(secondHello.version, 1);
  assert.notEqual(secondHello.session, firstHello.session);
  assert.match(secondHello.session as string, /^world-beta:/);
  assert.equal(second.messages().length, 1, 'reconnect must not replay old responses or requests');

  // A message from the old socket is ignored even if its handler still exists.
  first.receive({ type: 'request', id: 'old-session', method: 'players', params: {} });
  fixture.runTick();
  await fixture.flush();
  assert.equal(fixture.playerReads, 0);
  assert.equal(second.messages().length, 1);

  second.receive({ type: 'ready', version: 1 });
  second.receive({ type: 'request', id: 'query', method: 'job', params: { id: 'running-job' } });
  fixture.runTick();
  await fixture.flush();
  const query = responseFor(second, 'query');
  assert.equal(query.ok, true);
  const jobResult = query.result as Record<string, unknown>;
  assert.equal(jobResult.phase, 'done');
  assert.deepEqual(jobResult.anchors, { exit: { x: 1, y: 0, z: 0 } });
  assert.equal((jobResult.stats as BuildStats).ticks, 3);
  assert.equal(fixture.inspectCalls.length, 0);
  assert.equal(fixture.playerReads, 0);
  controller.stop();
});

test('controller stop cancels running builds even after a socket disconnect', async () => {
  const { fixture, controller, socket } = await connectReady(undefined, { ...DEFAULT_CONFIG, verification: 'auto' });
  socket.receive({
    type: 'request', id: 'submit', method: 'build',
    params: { id: 'pending', program: PROGRAM_TEXT, origin: { x: 0, y: 0, z: 0 }, dimension: 'overworld' },
  });
  fixture.runTick();
  await fixture.flush();
  const handle = fixture.startedJobs[0]!.handle;
  assert.equal(fixture.startedJobs[0]!.options.verification, 'auto');
  socket.drop();
  assert.equal(handle.cancelCount, 0);
  controller.stop();
  controller.stop();
  await fixture.flush();
  assert.equal(handle.cancelCount, 1);
  assert.equal(handle.job.progress.phase, 'cancelled');
});

test('block whitelist contains only namespaced stable blocks and controller defaults are bounded', () => {
  assert.ok(BLOCK_WHITELIST.includes('minecraft:stone'));
  assert.ok(BLOCK_WHITELIST.includes('minecraft:stone_bricks'));
  assert.ok(BLOCK_WHITELIST.includes('minecraft:air'));
  const whitelist: readonly string[] = BLOCK_WHITELIST;
  assert.equal(whitelist.includes('minecraft:sand'), false);
  assert.equal(whitelist.includes('minecraft:gravel'), false);
  for (const block of BLOCK_WHITELIST) assert.match(block, /^minecraft:[a-z0-9_]+$/);
  assert.ok(ADDON_DEFAULTS.maxActiveJobs >= 1 && ADDON_DEFAULTS.maxActiveJobs <= 4);
  assert.ok(ADDON_DEFAULTS.maxHistoryJobs >= 8);
  assert.ok(ADDON_DEFAULTS.dedupTicks >= 1);
  assert.equal(ADDON_DEFAULTS.maxInspectBlocks, 512);
  assert.ok(ADDON_DEFAULTS.handshakeTimeoutTicks >= 1);
});
