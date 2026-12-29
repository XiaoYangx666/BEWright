import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import * as workspaceCore from '@bewright/core';
import * as workspaceBlocks from '@bewright/blocks';
import * as workspaceStructure from '@bewright/structure';
import * as workspacePreview from '@bewright/preview';
import * as workspaceAuthoring from '@bewright/authoring';
import * as workspaceRuntime from '@bewright/runtime';
import * as workspaceWorldJava from '@bewright/world/java';
import * as workspaceWorldBedrock from '@bewright/world/bedrock';
import * as workspaceLeveldb from '@bewright/leveldb';
import * as structureNbt from '@bewright/structure/nbt';

import * as legacyRoot from 'bewright';
import * as legacyCore from 'bewright/core';
import * as legacyBlocks from 'bewright/blocks';
import * as legacyStructure from 'bewright/structure';
import * as legacyPreview from 'bewright/preview';
import * as legacyAuthoring from 'bewright/authoring';
import * as legacyMesh from 'bewright/mesh';
import * as legacyTargets from 'bewright/targets';

import * as srcRoot from '../../src/index.js';
import * as srcCore from '../../src/core/index.js';
import * as srcCoreStructure from '../../src/core/structure.js';
import * as srcCorePlacement from '../../src/core/placement-plan.js';
import * as srcBlocks from '../../src/blocks/index.js';
import * as srcBlocksRegistry from '../../src/blocks/registry.js';
import * as srcStructure from '../../src/structure/index.js';
import * as srcStructureCodec from '../../src/structure/mcstructure.js';
import * as srcStructureReader from '../../src/structure/mcstructure-reader.js';
import * as srcBedrockCodec from '../../src/targets/bedrock/mcstructure.js';
import * as srcBedrockPlain from '../../src/targets/bedrock/plain-structure.js';
import * as srcPreview from '../../src/preview/index.js';
import * as srcPreviewCamera from '../../src/preview/camera.js';
import * as srcPreviewSelection from '../../src/preview/selection.js';
import * as srcPreviewIncremental from '../../src/preview/incremental.js';
import * as srcMesh from '../../src/mesh/index.js';
import * as srcMeshMesher from '../../src/mesh/mesher.js';
import * as srcMeshArtifacts from '../../src/mesh/artifacts.js';
import * as srcTargets from '../../src/targets/index.js';
import * as srcTargetsViews from '../../src/targets/bedrock/views.js';
import * as srcTargetsJava from '../../src/targets/java/index.js';
import * as srcTargetsBedrock from '../../src/targets/bedrock/index.js';
import * as srcAuthoring from '../../src/authoring/index.js';
import * as srcAuthoringDefinition from '../../src/content/definition.js';

test('workspace packages and legacy entries share core constructors and helpers', () => {
  for (const [entry, mod] of Object.entries({
    '@bewright/core': workspaceCore,
    bewright: legacyRoot,
    'bewright/core': legacyCore,
    'src/index.ts': srcRoot,
    'src/core/index.ts': srcCore,
    'src/core/structure.ts': srcCoreStructure,
  })) {
    assert.equal(mod.Structure, workspaceCore.Structure, `${entry} Structure identity`);
    assert.equal(mod.block, workspaceCore.block, `${entry} block identity`);
  }

  for (const [entry, mod] of Object.entries({
    '@bewright/core': workspaceCore,
    bewright: legacyRoot,
    'bewright/core': legacyCore,
    'src/index.ts': srcRoot,
    'src/core/index.ts': srcCore,
    'src/core/placement-plan.ts': srcCorePlacement,
  })) {
    assert.equal(
      mod.compilePlacementPlan,
      workspaceCore.compilePlacementPlan,
      `${entry} compilePlacementPlan identity`,
    );
  }
});

test('workspace blocks and legacy entries share the registry function', () => {
  for (const [entry, mod] of Object.entries({
    '@bewright/blocks': workspaceBlocks,
    bewright: legacyRoot,
    'bewright/blocks': legacyBlocks,
    'src/index.ts': srcRoot,
    'src/blocks/index.ts': srcBlocks,
    'src/blocks/registry.ts': srcBlocksRegistry,
  })) {
    assert.equal(mod.minecraftBlock, workspaceBlocks.minecraftBlock, `${entry} minecraftBlock identity`);
  }
});

test('workspace structure and legacy entries share the codec functions', () => {
  for (const [entry, mod] of Object.entries({
    '@bewright/structure': workspaceStructure,
    'bewright/structure': legacyStructure,
    'src/structure/index.ts': srcStructure,
    'src/structure/mcstructure.ts': srcStructureCodec,
    'src/targets/bedrock/mcstructure.ts': srcBedrockCodec,
  })) {
    assert.equal(mod.exportMcstructure, workspaceStructure.exportMcstructure, `${entry} exportMcstructure identity`);
  }

  for (const [entry, mod] of Object.entries({
    '@bewright/structure': workspaceStructure,
    'bewright/structure': legacyStructure,
    'src/structure/index.ts': srcStructure,
    'src/structure/mcstructure-reader.ts': srcStructureReader,
  })) {
    assert.equal(mod.openMcstructure, workspaceStructure.openMcstructure, `${entry} openMcstructure identity`);
  }

  for (const [entry, mod] of Object.entries({
    '@bewright/structure': workspaceStructure,
    'bewright/structure': legacyStructure,
    'src/structure/index.ts': srcStructure,
    'src/structure/mcstructure-reader.ts': srcStructureReader,
    'src/targets/bedrock/plain-structure.ts': srcBedrockPlain,
  })) {
    assert.equal(mod.readPlainV1, workspaceStructure.readPlainV1, `${entry} readPlainV1 identity`);
  }
});

test('workspace preview and legacy entries share camera, selection, mesh, packed data and region view identities', () => {
  for (const [entry, mod] of Object.entries({
    '@bewright/preview': workspacePreview,
    'bewright/preview': legacyPreview,
    'src/preview/index.ts': srcPreview,
    'src/preview/camera.ts': srcPreviewCamera,
  })) {
    assert.equal(mod.planPreviewCamera, workspacePreview.planPreviewCamera, `${entry} planPreviewCamera identity`);
  }

  for (const [entry, mod] of Object.entries({
    '@bewright/preview': workspacePreview,
    'bewright/preview': legacyPreview,
    'src/preview/index.ts': srcPreview,
    'src/preview/selection.ts': srcPreviewSelection,
  })) {
    assert.equal(mod.preparePreview, workspacePreview.preparePreview, `${entry} preparePreview identity`);
  }

  for (const [entry, mod] of Object.entries({
    '@bewright/preview': workspacePreview,
    'bewright/mesh': legacyMesh,
    'src/mesh/index.ts': srcMesh,
    'src/mesh/mesher.ts': srcMeshMesher,
  })) {
    assert.equal(mod.mesh, workspacePreview.mesh, `${entry} mesh identity`);
  }

  for (const [entry, mod] of Object.entries({
    '@bewright/preview': workspacePreview,
    'src/mesh/artifacts.ts': srcMeshArtifacts,
  })) {
    assert.equal(mod.packMeshData, workspacePreview.packMeshData, `${entry} packMeshData identity`);
  }

  for (const [entry, mod] of Object.entries({
    '@bewright/preview': workspacePreview,
    'bewright/targets': legacyTargets,
    'src/targets/index.ts': srcTargets,
    'src/targets/bedrock/views.ts': srcTargetsViews,
  })) {
    assert.equal(mod.renderRegionViews, workspacePreview.renderRegionViews, `${entry} renderRegionViews identity`);
  }

  for (const [entry, mod] of Object.entries({
    '@bewright/preview': workspacePreview,
    'src/preview/incremental.ts': srcPreviewIncremental,
  })) {
    assert.equal(mod.IncrementalPreview, workspacePreview.IncrementalPreview, `${entry} IncrementalPreview identity`);
  }
});

test('workspace authoring and legacy entries share definition and scene helpers', () => {
  for (const [entry, mod] of Object.entries({
    '@bewright/authoring': workspaceAuthoring,
    bewright: legacyRoot,
    'bewright/authoring': legacyAuthoring,
    'src/index.ts': srcRoot,
    'src/authoring/index.ts': srcAuthoring,
    'src/content/definition.ts': srcAuthoringDefinition,
  })) {
    assert.equal(mod.defineBuilding, workspaceAuthoring.defineBuilding, `${entry} defineBuilding identity`);
  }
  for (const [entry, mod] of Object.entries({
    '@bewright/authoring': workspaceAuthoring,
    bewright: legacyRoot,
    'bewright/authoring': legacyAuthoring,
    'src/index.ts': srcRoot,
    'src/authoring/index.ts': srcAuthoring,
  })) {
    assert.equal(mod.createScene, workspaceAuthoring.createScene, `${entry} createScene identity`);
  }
  assert.equal(workspaceAuthoring.defineBuilding, srcAuthoringDefinition.defineBuilding);
});

test('workspace runtime entry re-exports shared core and definition helpers', () => {
  for (const [entry, mod] of Object.entries({
    '@bewright/runtime': workspaceRuntime,
    '@bewright/core': workspaceCore,
  })) {
    assert.equal(mod.Structure, workspaceCore.Structure, `${entry} Structure identity`);
    assert.equal(mod.Components, workspaceCore.Components, `${entry} Components identity`);
    assert.equal(mod.block, workspaceCore.block, `${entry} block identity`);
  }
  for (const [entry, mod] of Object.entries({
    '@bewright/runtime': workspaceRuntime,
    '@bewright/authoring': workspaceAuthoring,
  })) {
    assert.equal(mod.defineBuilding, workspaceAuthoring.defineBuilding, `${entry} defineBuilding identity`);
    assert.equal(mod.resolveBuildingArgs, workspaceAuthoring.resolveBuildingArgs, `${entry} resolveBuildingArgs identity`);
  }
  assert.equal(typeof workspaceRuntime.generateBuilding, 'function');
});

test('workspace bedrock package keeps @minecraft/server external as a peer', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../../packages/bedrock/package.json', import.meta.url), 'utf8'),
  ) as {
    exports: Record<string, Record<string, string>>;
    dependencies: Record<string, string>;
    peerDependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(manifest.dependencies['@bewright/runtime'], 'workspace:*');
  assert.equal(manifest.dependencies['@bewright/core'], 'workspace:*');
  assert.equal(manifest.peerDependencies?.['@minecraft/server'], '2.10.0');
  assert.equal(manifest.devDependencies?.['@minecraft/server'], '2.10.0');
  assert.equal(manifest.exports['.']?.['bewright-src'], './src/index.ts');
  assert.equal(manifest.exports['.']?.['types'], './dist/index.d.ts');
  assert.equal(manifest.exports['.']?.['import'], './dist/index.js');

  const indexSource = await readFile(new URL('../../packages/bedrock/src/index.ts', import.meta.url), 'utf8');
  assert.match(indexSource, /export function startBuild/);
  assert.match(indexSource, /export function startPlacement/);
  assert.doesNotMatch(indexSource, /export (?:type )?\{[^}]*\bBuildHost\b/);
  assert.doesNotMatch(indexSource, /export (?:async )?function createBuild/);
  assert.doesNotMatch(indexSource, /export (?:async )?function createPlacementBuild/);
});

test('workspace Java world and legacy entries share conversion and export functions', () => {
  for (const [entry, mod] of Object.entries({
    '@bewright/world/java': workspaceWorldJava,
    bewright: legacyRoot,
    'bewright/targets': legacyTargets,
    'src/targets/java/index.ts': srcTargetsJava,
  })) {
    assert.equal(mod.exportJavaWorld, workspaceWorldJava.exportJavaWorld, `${entry} exportJavaWorld identity`);
    assert.equal(mod.encodeJavaWorld, workspaceWorldJava.encodeJavaWorld, `${entry} encodeJavaWorld identity`);
    assert.equal(mod.toJavaBlockState, workspaceWorldJava.toJavaBlockState, `${entry} toJavaBlockState identity`);
    assert.deepEqual(mod.JAVA_TARGET, workspaceWorldJava.JAVA_TARGET, `${entry} JAVA_TARGET`);
  }
});

test('workspace NBT adapter encodes and decodes named tags independently', () => {
  const bytes = structureNbt.encodeNbt(
    {
      type: 'compound',
      value: {
        name: { type: 'string', value: '测试' },
        count: { type: 'int', value: -7 },
        big: { type: 'long', value: 9007199254740993n },
        values: { type: 'list', elementType: 'string', value: [{ type: 'string', value: 'a' }] },
      },
    },
    '',
  );
  const decoded = structureNbt.decodeNbt(bytes);
  assert.equal(decoded.name, '');
  assert.equal(decoded.tag.type, 'compound');
  if (decoded.tag.type !== 'compound') return;
  assert.deepEqual(decoded.tag.value.name, { type: 'string', value: '测试' });
  assert.deepEqual(decoded.tag.value.count, { type: 'int', value: -7 });
  assert.deepEqual(decoded.tag.value.big, { type: 'long', value: 9007199254740993n });
  assert.equal(decoded.tag.value.values?.type, 'list');
});

test('a structure created through one entry round-trips via template APIs with the same constructor, air and VOID', () => {
  const region = { min: [0, 0, 0] as [number, number, number], max: [3, 1, 1] as [number, number, number] };
  const fillTemplateCells = (structure: InstanceType<typeof workspaceCore.Structure>) => {
    structure.set(0, 0, 0, workspaceCore.block('stone'));
    structure.set(1, 0, 0, workspaceCore.block('air'));
    // (2, 0, 0) is intentionally left VOID.
  };
  const assertTemplateCells = (structure: InstanceType<typeof workspaceCore.Structure>, label: string) => {
    assert.equal(structure.constructor, workspaceCore.Structure, `${label} constructor identity`);
    assert.ok(structure instanceof workspaceCore.Structure, `${label} instanceof workspace Structure`);
    assert.deepEqual(structure.get(0, 0, 0), workspaceCore.block('stone'), `${label} stone`);
    assert.deepEqual(structure.get(1, 0, 0), workspaceCore.block('air'), `${label} explicit air`);
    assert.equal(structure.get(2, 0, 0), null, `${label} VOID`);
  };

  const workspaceWorld = new workspaceCore.Structure();
  fillTemplateCells(workspaceWorld);
  const bytes = workspaceStructure.exportMcstructure(workspaceWorld, region);

  const plain = legacyStructure.readPlainV1(bytes);
  assert.deepEqual(plain.size, [3, 1, 1]);
  assertTemplateCells(plain.structure, 'readPlainV1');

  const opened = workspaceStructure.openMcstructure(bytes);
  const model = opened.toModel();
  assert.deepEqual(model.size, [3, 1, 1]);
  assertTemplateCells(model.structure, 'openMcstructure.toModel');

  const legacyWorld = new legacyRoot.Structure();
  fillTemplateCells(legacyWorld);
  const legacyBytes = legacyStructure.exportMcstructure(legacyWorld, region);
  const fromLegacyWorld = workspaceStructure.openMcstructure(legacyBytes).toModel();
  assert.deepEqual(fromLegacyWorld.size, [3, 1, 1]);
  assertTemplateCells(fromLegacyWorld.structure, 'legacy-created structure');
});

test('workspace LevelDB and Bedrock world entries are wired through the compatibility wrappers', () => {
  assert.equal(typeof workspaceLeveldb.LevelDb.open, 'function');
  assert.equal(typeof workspaceLeveldb.createLevelDb, 'function');
  for (const [entry, mod] of Object.entries({
    '@bewright/world/bedrock': workspaceWorldBedrock,
    bewright: legacyRoot,
    'bewright/targets': legacyTargets,
    'src/targets/bedrock/index.ts': srcTargetsBedrock,
  })) {
    assert.equal(mod.createBedrockWorld, workspaceWorldBedrock.createBedrockWorld, `${entry} createBedrockWorld identity`);
    assert.equal(mod.readWorldBlocks, workspaceWorldBedrock.readWorldBlocks, `${entry} readWorldBlocks identity`);
    assert.equal(mod.writeStructureToWorld, workspaceWorldBedrock.writeStructureToWorld, `${entry} writeStructureToWorld identity`);
  }
});
