export const ADDON_HEADER_UUID = '2f6b1b9e-3a0f-4d2f-9c7e-8b5a4c3d2e10';
export const ADDON_MODULE_UUID = '9d3c7e4a-5b1f-4c8a-a2d6-1e0f9b8c7d20';
export const ADDON_VERSION = [1, 0, 0] as const;
export const ADDON_MIN_ENGINE_VERSION = [1, 26, 50] as const;

export const ADDON_MANIFEST_DEPENDENCIES = [
  { module_name: '@minecraft/server', version: '2.10.0' },
  { module_name: '@minecraft/server-net', version: '1.0.0-beta' },
  { module_name: '@minecraft/server-admin', version: '1.0.0-beta' },
] as const;

export function createAddonManifest() {
  return {
    format_version: 2,
    header: {
      name: 'BEWright Addon',
      description:
        'Official thin BEWright SDK addon: server-net control channel, overworld inspect/build/plan via parseProgram, startBuild, startPlacement and persistent instances.',
      uuid: ADDON_HEADER_UUID,
      version: [...ADDON_VERSION],
      min_engine_version: [...ADDON_MIN_ENGINE_VERSION],
    },
    modules: [
      {
        type: 'script',
        language: 'javascript',
        uuid: ADDON_MODULE_UUID,
        version: [...ADDON_VERSION],
        entry: 'scripts/main.js',
      },
    ],
    dependencies: ADDON_MANIFEST_DEPENDENCIES.map((dependency) => ({ ...dependency })),
  };
}
