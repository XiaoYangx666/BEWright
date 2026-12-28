import type { Box, Vec3 } from '../../core/structure.js';
import { plainV1Reader } from '../../structure/mcstructure-reader.js';

export { readPlainV1 } from '../../structure/mcstructure-reader.js';

function checkI32(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < -2147483648 || value > 2147483647)
    throw new Error(`${label} exceeds 32-bit integer world coordinates`);
}

/** Adapt an ordinary v1 model to the legacy world's chunk-aligned writer. */
export function preparePlainV1Structure(bytes: Buffer, position: readonly [number, number, number]) {
  const reader = plainV1Reader(bytes);
  const { size } = reader;
  const [sizeX, sizeY, sizeZ] = size;
  const [positionX, positionY, positionZ] = position;
  if (!position.every(Number.isSafeInteger)) throw new Error('Placement position must be integer world coordinates');
  checkI32(positionX, 'placement x');
  checkI32(positionY, 'placement y');
  checkI32(positionZ, 'placement z');
  checkI32(positionX + sizeX - 1, 'placement max x');
  checkI32(positionY + sizeY - 1, 'placement max y');
  checkI32(positionZ + sizeZ - 1, 'placement max z');

  const minX = Math.floor(positionX / 16) * 16;
  const minZ = Math.floor(positionZ / 16) * 16;
  const maxX = Math.ceil((positionX + sizeX) / 16) * 16;
  const maxZ = Math.ceil((positionZ + sizeZ) / 16) * 16;
  checkI32(minX, 'aligned min x');
  checkI32(minZ, 'aligned min z');
  const width = maxX - minX;
  const depth = maxZ - minZ;
  if (width <= 0 || width > 2147483647 || depth <= 0 || depth > 2147483647)
    throw new Error('Aligned placement box size overflows 32-bit limits');

  return {
    ...reader.decode(position),
    size,
    region: {
      min: [minX, positionY, minZ],
      max: [maxX, positionY + sizeY, maxZ],
    } satisfies Box,
    writerOrigin: [minX, positionY, minZ] as Vec3,
  };
}
