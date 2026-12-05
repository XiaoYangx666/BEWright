import type { Browser, LaunchOptions } from 'playwright';

export const HEADLESS_BROWSER_ARGS = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

type BrowserLauncher = (options: LaunchOptions) => Promise<Browser>;

function isMissingBrowserError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not found|Executable doesn't exist|Failed to launch|ENOENT/i.test(message);
}

/**
 * Launches headless Chromium for preview screenshots.
 * Uses an explicit channel when configured; otherwise tries system Chrome
 * first and automatically falls back to Playwright's bundled Chromium.
 */
export async function launchHeadlessBrowser(options?: {
  browserChannel?: string;
  envChannel?: string;
  launch?: BrowserLauncher;
}): Promise<Browser> {
  const launch: BrowserLauncher =
    options?.launch ?? (async (launchOptions) => (await import('playwright')).chromium.launch(launchOptions));
  const explicit =
    options?.browserChannel ?? (options && 'envChannel' in options ? options.envChannel : process.env.BROWSER_CHANNEL);

  if (explicit !== undefined) {
    const channel = explicit.trim();
    return launch({
      ...(channel ? { channel } : {}),
      headless: true,
      args: HEADLESS_BROWSER_ARGS,
    });
  }

  try {
    return await launch({
      channel: 'chrome',
      headless: true,
      args: HEADLESS_BROWSER_ARGS,
    });
  } catch (chromeError) {
    if (!isMissingBrowserError(chromeError)) throw chromeError;
    try {
      return await launch({
        headless: true,
        args: HEADLESS_BROWSER_ARGS,
      });
    } catch (bundledError) {
      const detail = bundledError instanceof Error ? bundledError.message : String(bundledError);
      throw new Error(
        `Failed to launch headless browser (tried channel "chrome" and Playwright Chromium). ` +
          `Install Playwright Chromium with "npx playwright install chromium-headless-shell" or set BROWSER_CHANNEL.\n${detail}`,
      );
    }
  }
}
