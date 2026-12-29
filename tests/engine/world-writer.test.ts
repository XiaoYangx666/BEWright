import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { backupWorld, placeStructureInWorld, validateWorldDirectory } from '@bewright/world/bedrock';

test('world writer validates Bedrock world records before mutation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'blockwright-world-'));
  try {
    await assert.rejects(() => validateWorldDirectory(root), /level\.dat/);
    await writeFile(join(root, 'level.dat'), 'fixture');
    await assert.rejects(() => validateWorldDirectory(root), /db\/CURRENT/);
    await mkdir(join(root, 'db'));
    await writeFile(join(root, 'db', 'CURRENT'), 'MANIFEST-000001\n');
    assert.equal(await validateWorldDirectory(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('world writer rejects an invalid unaligned structure before creating a backup', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'blockwright-world-'));
  const world = join(parent, 'world');
  try {
    await mkdir(join(world, 'db'), { recursive: true });
    await writeFile(join(world, 'level.dat'), 'fixture');
    await writeFile(join(world, 'db', 'CURRENT'), 'MANIFEST-000001\n');
    const structure = join(parent, 'sample.mcstructure');
    await writeFile(structure, 'fixture');
    await assert.rejects(
      () => placeStructureInWorld({ world, structure, position: [1, 64, 0] }),
      /Invalid mcstructure|mcstructure NBT/i,
    );
    const entries = await import('node:fs/promises').then((fs) => fs.readdir(parent));
    assert.deepEqual(entries.sort(), ['sample.mcstructure', 'world']);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('backupWorld copies an existing world without pre-creating the target', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'blockwright-backup-'));
  const world = join(parent, 'world');
  try {
    await mkdir(join(world, 'db'), { recursive: true });
    await writeFile(join(world, 'level.dat'), 'fixture');
    await writeFile(join(world, 'db', 'CURRENT'), 'MANIFEST-000001\n');
    const backup = await backupWorld(world);
    assert.notEqual(backup, world);
    assert.equal(await readFile(join(backup, 'level.dat'), 'utf8'), 'fixture');
    assert.equal(await readFile(join(backup, 'db', 'CURRENT'), 'utf8'), 'MANIFEST-000001\n');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
