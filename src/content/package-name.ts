export const BEWRIGHT_PACKAGE = 'bewright';
export const BEWRIGHT_LIBRARIES = [
  '@bewright/core',
  '@bewright/blocks',
  '@bewright/structure',
  '@bewright/preview',
  '@bewright/raster',
  '@bewright/runtime',
] as const;

export function toolPackageImport(specifier: string): string | undefined {
  for (const name of [BEWRIGHT_PACKAGE, ...BEWRIGHT_LIBRARIES]) {
    if (specifier === name || specifier.startsWith(`${name}/`)) return specifier;
  }
  return undefined;
}
