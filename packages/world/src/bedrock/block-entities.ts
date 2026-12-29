import { decodeNbtLittle, encodeNbtLittle, type NbtTag } from '@bewright/structure/nbt';
import { LevelDbError } from '@bewright/leveldb';
import { intField, nbtInt } from './common.js';

export type NbtRootRecord = { tag: NbtTag; raw: Buffer };

export function parseConsecutiveNbtRoots(bytes: Buffer, context = 'NBT record'): NbtRootRecord[] {
  const roots: NbtRootRecord[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    let decoded;
    try {
      decoded = decodeNbtLittle(bytes, offset);
    } catch (error) {
      throw new LevelDbError(
        `corrupt world: invalid ${context} at offset ${offset}: ${error instanceof Error ? error.message : String(error)}`,
        'corrupt',
      );
    }
    if (decoded.bytesConsumed <= 0)
      throw new LevelDbError(`corrupt world: ${context} parser did not advance`, 'corrupt');
    roots.push({
      tag: decoded.tag,
      raw: Buffer.from(bytes.subarray(offset, offset + decoded.bytesConsumed)),
    });
    offset += decoded.bytesConsumed;
  }
  return roots;
}

export function blockEntityPosition(tag: NbtTag): [number, number, number] | undefined {
  if (tag.type !== 'compound') return undefined;
  const x = intField(tag, 'x');
  const y = intField(tag, 'y');
  const z = intField(tag, 'z');
  if (x === undefined || y === undefined || z === undefined) return undefined;
  return [x, y, z];
}

export function entityRootSummary(tag: NbtTag): {
  identifier: string | null;
  position: [number, number, number] | null;
  uniqueId: bigint | null;
} {
  if (tag.type !== 'compound') return { identifier: null, position: null, uniqueId: null };
  const value = tag.value;
  const stringField = (key: string) => {
    const field = value[key];
    return field?.type === 'string' ? field.value : null;
  };
  const identifier = stringField('identifier') ?? stringField('Identifier') ?? stringField('id');
  const posField = value.Pos;
  let position: [number, number, number] | null = null;
  if (posField?.type === 'list' && posField.value.length >= 3) {
    const numbers = posField.value.slice(0, 3).map((item) => {
      if (item.type === 'float' || item.type === 'double') return item.value;
      if (item.type === 'int' || item.type === 'short' || item.type === 'byte') return item.value;
      return undefined;
    });
    if (numbers.every((item): item is number => item !== undefined))
      position = [numbers[0]!, numbers[1]!, numbers[2]!];
  }
  const uniqueField = value.UniqueID;
  const uniqueId = uniqueField?.type === 'long' ? uniqueField.value : null;
  return { identifier, position, uniqueId };
}

export function blockEntityRootSummary(tag: NbtTag): {
  id: string | null;
  position: [number, number, number] | null;
  customName: string | null;
} {
  if (tag.type !== 'compound') return { id: null, position: null, customName: null };
  const value = tag.value;
  const id = value.id?.type === 'string' ? value.id.value : null;
  const customName = value.CustomName?.type === 'string' ? value.CustomName.value : null;
  const position = blockEntityPosition(tag) ?? null;
  return { id, position, customName };
}

export function setBlockEntityPosition(tag: NbtTag, x: number, y: number, z: number): NbtTag {
  if (tag.type !== 'compound') throw new LevelDbError('block_entity_data must be a compound tag', 'corrupt');
  return {
    type: 'compound',
    value: { ...tag.value, x: nbtInt(x), y: nbtInt(y), z: nbtInt(z) },
  };
}

export function mergeBlockEntityRecord(
  existing: Buffer | undefined,
  additions: readonly { position: [number, number, number]; tag: NbtTag }[],
): Buffer {
  const addedKeys = new Set(additions.map(({ position }) => position.join(',')));
  const kept: Buffer[] = [];
  if (existing) {
    for (const root of parseConsecutiveNbtRoots(existing, 'BlockEntity record')) {
      const position = blockEntityPosition(root.tag);
      if (position && addedKeys.has(position.join(','))) continue;
      kept.push(root.raw);
    }
  }
  for (const addition of additions) {
    kept.push(encodeNbtLittle(setBlockEntityPosition(addition.tag, ...addition.position)));
  }
  return Buffer.concat(kept);
}
