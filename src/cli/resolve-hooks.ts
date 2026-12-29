import { existsSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { toolPackageImport } from '../content/package-name.js';

type ResolveFn = (
  specifier: string,
  context: { parentURL?: string },
  nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
) => unknown;

type BunPluginLike = {
  name: string;
  setup(build: {
    onResolve(
      options: { filter: RegExp },
      callback: (args: { path: string }) => { path: string } | undefined,
    ): void;
  }): void;
};

let bunPluginRegistered = false;

/**
 * Content modules live outside the compiled tool and keep standard NodeNext
 * `./foo.js` specifiers that actually point at `foo.ts`. Node's built-in type
 * stripping loads `.ts` files but does not remap the extension, so this hook
 * retries relative imports. It also lets a standalone CLI load content that
 * has no local BEWright install of its own.
 *
 * Under Bun, `.js` -> `.ts` works natively and `node:module.registerHooks` is
 * unavailable, so we register a small runtime plugin to remap `bewright` /
 * `@bewright/*` bare specifiers to this installation.
 */
export function registerContentResolution() {
  const register = (nodeModule as { registerHooks?: (hooks: { resolve: ResolveFn }) => void }).registerHooks;
  if (typeof register !== 'function') {
    if (bunPluginRegistered) return;
    const bunGlobal = (globalThis as {
      Bun?: {
        plugin?: (plugin: BunPluginLike) => void;
        resolveSync?: (specifier: string, from: string) => string;
      };
    }).Bun;
    if (typeof bunGlobal?.plugin === 'function' && typeof bunGlobal.resolveSync === 'function') {
      const fromDir = fileURLToPath(new URL('.', import.meta.url));
      bunGlobal.plugin({
        name: 'bewright-content-resolution',
        setup(build) {
          build.onResolve({ filter: /^(bewright|@bewright\/)/ }, (args) => {
            const toolImport = toolPackageImport(args.path);
            if (!toolImport) return undefined;
            try {
              return { path: bunGlobal.resolveSync!(toolImport, fromDir) };
            } catch {
              return undefined;
            }
          });
        },
      });
      bunPluginRegistered = true;
    }
    return;
  }
  register({
    resolve(specifier, context, nextResolve) {
      const toolImport = toolPackageImport(specifier);
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error;
        if (toolImport) return nextResolve(toolImport, { ...context, parentURL: import.meta.url });
        if (!context.parentURL || !/^\.{1,2}\//.test(specifier)) throw error;
        const extension = specifier.endsWith('.mjs') ? '.mts' : specifier.endsWith('.js') ? '.ts' : undefined;
        if (!extension) throw error;
        const candidate = new URL(specifier.slice(0, -extension.length) + extension, context.parentURL);
        if (candidate.protocol !== 'file:' || !existsSync(fileURLToPath(candidate))) throw error;
        return nextResolve(candidate.href, context);
      }
    },
  });
}
