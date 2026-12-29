import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LevelDb } from '@bewright/leveldb';

export type PreservationInfo = {
  levelDatSha256: string;
  levelDatBytes: number;
  /** Player record keys (`player_<xuid>` / `~local_player`), or null when unavailable. */
  players: string[] | null;
};

export async function preservationInfo(world: string): Promise<PreservationInfo> {
  const levelDat = await readFile(join(world, 'level.dat'));
  const sha256 = createHash('sha256').update(levelDat).digest('hex');
  const db = LevelDb.open(join(world, 'db'), { readOnly: true });
  try {
    const players: string[] = [];
    if (db.get('~local_player') !== undefined) players.push('~local_player');
    db.scanPrefix('player_', (key) => {
      players.push(key.toString('utf8'));
    });
    players.sort();
    return { levelDatSha256: sha256, levelDatBytes: levelDat.length, players };
  } finally {
    db.close();
  }
}

export type PreservationReport = {
  levelDatUnchanged: boolean;
  levelDat: { before: string; after: string; bytes: number };
  players: { before: string[] | null; after: string[] | null; preserved: boolean | null };
};

export function comparePreservation(before: PreservationInfo, after: PreservationInfo): PreservationReport {
  const samePlayers =
    before.players && after.players
      ? before.players.length === after.players.length &&
        before.players.every((id, index) => id === after.players![index])
      : null;
  return {
    levelDatUnchanged: before.levelDatSha256 === after.levelDatSha256,
    levelDat: { before: before.levelDatSha256, after: after.levelDatSha256, bytes: before.levelDatBytes },
    players: { before: before.players, after: after.players, preserved: samePlayers },
  };
}
