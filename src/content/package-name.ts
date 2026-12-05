export const BEWRIGHT_PACKAGE = 'bewright';

export function toolPackageImport(specifier: string): string | undefined {
  if (specifier === BEWRIGHT_PACKAGE || specifier.startsWith(BEWRIGHT_PACKAGE + '/')) return specifier;
  return undefined;
}
