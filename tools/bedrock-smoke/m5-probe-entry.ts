/**
 * Minimal M5 beta-module probe behavior-pack script.
 * Tests @minecraft/server-admin variables/secrets and @minecraft/server-net
 * HTTP/WebSocket + Authorization headers inside an isolated BDS.
 */
import { system, world } from '@minecraft/server';
// @ts-ignore BDS supplies the beta @minecraft/server-admin module.
import { secrets, variables } from '@minecraft/server-admin';
// @ts-ignore BDS supplies the beta @minecraft/server-net module.
import {
  HttpHeader,
  HttpRequest,
  HttpRequestMethod,
  http,
  websocket,
} from '@minecraft/server-net';

const MARKER = 'BEWRIGHT_M5';

function log(kind: string, payload: unknown): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  console.log(`${MARKER}|${kind}|${text}`);
}

function safeError(error: unknown): { name?: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message };
  if (error && typeof error === 'object' && 'message' in error)
    return {
      name: String((error as { name?: unknown }).name ?? 'Error'),
      message: String((error as { message?: unknown }).message),
    };
  return { message: String(error) };
}

async function runProbe(): Promise<void> {
  const dimension = world.getDimension('overworld');
  const loadedAt = system.currentTick;
  // Wait for the host console tickingarea to activate and the spawn chunk to load.
  await system.waitTicks(60);
  const tickAfter = system.currentTick;
  let spawnBlock: string | null = null;
  let spawnError: { name?: string; message: string } | undefined;
  try {
    spawnBlock = dimension.getBlock({ x: 0, y: -61, z: 0 })?.typeId ?? null;
  } catch (error) {
    spawnError = safeError(error);
  }
  log('spawn', {
    event: 'worldLoad',
    dimensionId: dimension.id,
    currentTick: loadedAt,
    tickAfter,
    tickDelta: tickAfter - loadedAt,
    heightRange: { min: dimension.heightRange.min, max: dimension.heightRange.max },
    spawnBlock,
    spawnError,
  });

  let variableNames: string[] = [];
  let secretNames: string[] = [];
  try {
    if (Array.isArray(variables.names)) variableNames = variables.names.slice();
  } catch {
    // ignore diagnostics failure
  }
  try {
    if (Array.isArray(secrets.names)) secretNames = secrets.names.slice();
  } catch {
    // ignore diagnostics failure
  }

  const rawUrl = variables.get('bewrightUrl');
  const rawBounds = variables.get('bewrightBounds');
  let boundsParseOk = false;
  try {
    const parsed = JSON.parse(String(rawBounds));
    boundsParseOk =
      Boolean(parsed) &&
      Array.isArray(parsed.min) &&
      Array.isArray(parsed.max) &&
      parsed.min.length === 3 &&
      parsed.max.length === 3;
  } catch {
    boundsParseOk = false;
  }
  log('config', {
    hasUrlName: variableNames.includes('bewrightUrl'),
    hasBoundsName: variableNames.includes('bewrightBounds'),
    url: typeof rawUrl === 'string' ? rawUrl : null,
    bounds: typeof rawBounds === 'string' ? rawBounds : null,
    boundsParseOk,
    variableCount: variableNames.length,
  });

  let secretPresent = false;
  let secretKind = 'missing';
  let secret: unknown;
  try {
    secret = secrets.get('bewrightToken');
    secretPresent = Boolean(secret);
    const candidate = secret as { constructor?: { name?: unknown } } | null;
    secretKind = String(candidate?.constructor?.name ?? typeof secret);
  } catch (error) {
    log('secret-error', safeError(error));
  }
  log('secret', {
    hasName: secretNames.includes('bewrightToken'),
    present: secretPresent,
    kind: secretKind,
    secretCount: secretNames.length,
  });

  let httpResult: Record<string, unknown>;
  try {
    const request = new HttpRequest('http://127.0.0.1:4100/probe/http')
      .setMethod(HttpRequestMethod.Get)
      .setTimeout(5)
      .addHeader('Authorization', secret as never);
    const response = await http.request(request);
    httpResult = {
      ok: response.status === 200,
      status: response.status,
      body: typeof response.body === 'string' ? response.body.slice(0, 300) : null,
    };
  } catch (error) {
    httpResult = { ok: false, error: safeError(error) };
  }
  log('http', httpResult);

  let wsResult: Record<string, unknown>;
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('ws://')) {
    wsResult = { ok: false, stage: 'config', error: 'invalid bewrightUrl' };
  } else {
    try {
      const client = await websocket.connect(String(rawUrl), [
        new HttpHeader('Authorization', secret as never),
        new HttpHeader('X-Bewright-Probe', 'm5'),
      ]);
      wsResult = await new Promise<Record<string, unknown>>((resolve) => {
        const messages: string[] = [];
        let settled = false;
        let timeoutId: number | undefined;
        const finish = (result: Record<string, unknown>, close: boolean) => {
          if (settled) return;
          settled = true;
          if (timeoutId !== undefined) {
            try {
              system.clearRun(timeoutId);
            } catch {
              // ignore
            }
          }
          if (close) {
            try {
              client.close();
            } catch {
              // ignore
            }
          }
          resolve(result);
        };
        timeoutId = system.runTimeout(() => {
          finish({ ok: false, stage: 'timeout', messages }, true);
        }, 200);
        client.afterEvents.message.subscribe((event) => {
          messages.push(event.message);
          if (messages.length === 1) {
            try {
              client.send('ping-from-mc');
            } catch (error) {
              finish({ ok: false, stage: 'send', error: safeError(error), messages }, true);
            }
          } else if (messages.length >= 2) {
            finish({ ok: true, stage: 'exchange', messages }, true);
          }
        });
        client.afterEvents.close.subscribe((event) => {
          finish({ ok: false, stage: 'closed', reason: event.reason, messages }, false);
        });
      });
    } catch (error) {
      wsResult = { ok: false, stage: 'connect', error: safeError(error) };
    }
  }
  log('ws', wsResult);

  const configOk =
    typeof rawUrl === 'string' &&
    rawUrl === 'ws://127.0.0.1:4100/mc/ws' &&
    boundsParseOk &&
    typeof rawBounds === 'string';
  const httpOk = httpResult.ok === true;
  const wsOk = wsResult.ok === true;
  const spawnOk = tickAfter > loadedAt && spawnBlock !== null && !spawnError;
  const ok = configOk && secretPresent && httpOk && wsOk && spawnOk;
  log('probe', {
    ok,
    configOk,
    secretPresent,
    httpOk,
    wsOk,
    spawnOk,
  });
  log('complete', ok ? 'ok' : 'failed');
}

let ran = false;
world.afterEvents.worldLoad.subscribe(() => {
  if (ran) return;
  ran = true;
  void runProbe().catch((error) => {
    log('probe-error', safeError(error));
    log('complete', 'failed');
  });
});
