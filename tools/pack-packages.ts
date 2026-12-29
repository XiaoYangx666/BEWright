import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Manifest = {
  name: string;
  version: string;
  files: string[];
  dependencies?: Record<string, string>;
  exports: Record<string, Record<string, string>>;
  devDependencies?: Record<string, string>;
  workspaces?: string[];
  scripts?: Record<string, string>;
};

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = resolve(process.argv[2] ?? join(root, 'artifacts', 'packages'));
const packageRoots = ['core', 'blocks', 'authoring', 'runtime', 'bedrock', 'structure', 'preview', 'raster', 'leveldb', 'world'].map((name) =>
  join(root, 'packages', name),
);
const sources = await Promise.all(
  [...packageRoots, root].map(async (directory) => ({
    directory,
    manifest: JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as Manifest,
  })),
);
const versions = new Map(sources.map(({ manifest }) => [manifest.name, manifest.version]));

await mkdir(destination, { recursive: true });
const cache = join(root, 'cache');
await mkdir(cache, { recursive: true });
const staging = await mkdtemp(join(cache, 'pack-'));
try {
  for (const { directory, manifest } of sources) {
    const packageDir = join(staging, manifest.name);
    await mkdir(packageDir, { recursive: true });
    // A local directory install can resolve sibling file dependencies. A
    // standalone archive must instead resolve the released workspace versions.
    const { workspaces, scripts: _scripts, devDependencies: _devDependencies, ...runtime } = manifest;
    if (workspaces) await cp(join(directory, 'README.md'), join(packageDir, 'README.md'));
    const files = runtime.files.filter((path) => !path.startsWith('packages/'));
    const dependencies = Object.fromEntries(
      Object.entries(runtime.dependencies ?? {}).map(([name, version]) => [
        name,
        version.startsWith('file:') || version.startsWith('workspace:') ? (versions.get(name) ?? version) : version,
      ]),
    );
    const exports = Object.fromEntries(
      Object.entries(runtime.exports).map(([name, conditions]) => [
        name,
        Object.fromEntries(Object.entries(conditions).filter(([condition]) => condition !== 'bewright-src')),
      ]),
    );
    await Promise.all(files.map((path) => cp(join(directory, path), join(packageDir, path), { recursive: true })));
    await writeFile(
      join(packageDir, 'package.json'),
      JSON.stringify({ ...runtime, files, exports, dependencies }, null, 2) + '\n',
    );
    execFileSync(process.execPath, ['pm', 'pack', '--ignore-scripts', '--destination', destination], {
      cwd: packageDir,
      stdio: 'inherit',
    });
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
