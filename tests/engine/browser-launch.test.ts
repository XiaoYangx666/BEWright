import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, LaunchOptions } from 'playwright';
import { HEADLESS_BROWSER_ARGS, launchHeadlessBrowser } from '../../src/cli/render/browser.js';

const fakeBrowser = {} as Browser;

test('launchHeadlessBrowser uses system chrome first when available', async () => {
  const calls: LaunchOptions[] = [];
  const browser = await launchHeadlessBrowser({
    envChannel: undefined,
    launch: async (opts) => {
      calls.push(opts);
      return fakeBrowser;
    },
  });
  assert.equal(browser, fakeBrowser);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].channel, 'chrome');
  assert.deepEqual(calls[0].args, HEADLESS_BROWSER_ARGS);
});

test('launchHeadlessBrowser falls back to bundled Chromium when chrome is missing', async () => {
  const calls: LaunchOptions[] = [];
  const browser = await launchHeadlessBrowser({
    envChannel: undefined,
    launch: async (opts) => {
      calls.push(opts);
      if (opts.channel === 'chrome') {
        throw new Error("browserType.launch: Chromium distribution 'chrome' is not found at /opt/google/chrome/chrome");
      }
      return fakeBrowser;
    },
  });
  assert.equal(browser, fakeBrowser);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].channel, 'chrome');
  assert.equal(calls[1].channel, undefined);
});

test('launchHeadlessBrowser respects explicit empty BROWSER_CHANNEL without trying chrome', async () => {
  const calls: LaunchOptions[] = [];
  await launchHeadlessBrowser({
    envChannel: '',
    launch: async (opts) => {
      calls.push(opts);
      return fakeBrowser;
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].channel, undefined);
});

test('launchHeadlessBrowser throws actionable guidance when both chrome and bundled Chromium fail', async () => {
  await assert.rejects(
    () =>
      launchHeadlessBrowser({
        envChannel: undefined,
        launch: async (opts) => {
          throw new Error(opts.channel ? 'chrome not found' : "Executable doesn't exist");
        },
      }),
    /npx playwright install chromium-headless-shell.*BROWSER_CHANNEL/s,
  );
});
