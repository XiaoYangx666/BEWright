/** Runtime arguments to execute a TypeScript CLI entry with `bewright-src` condition. */
export function cliSourceArgs(cliPath: string, args: readonly string[]): string[] {
  if ('bun' in process.versions) {
    return ['--conditions=bewright-src', cliPath, ...args];
  }
  return ['--conditions=bewright-src', '--import', import.meta.resolve('tsx'), cliPath, ...args];
}
