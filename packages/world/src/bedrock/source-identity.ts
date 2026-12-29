import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { preservationInfo } from './preserve.js';
import { validateWorldDirectory } from './world.js';

/** Maximum size for always-hashed metadata/WAL files (`CURRENT`, `MANIFEST-*`, `.log`). */
const METADATA_HASH_CAP_BYTES = 16 * 1024 * 1024;
/** Total per-snapshot budget for hashing non-metadata `db/` files (e.g. `.ldb`). */
const FULL_DB_HASH_BUDGET_BYTES = 32 * 1024 * 1024;

export type DbFileIdentity = Readonly<{
  name: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  digestMode: 'full' | 'none';
  sha256: string | null;
}>;

export type SourceIdentity = Readonly<{
  path: string;
  levelDatSha256: string | null;
  playerKeyCount: number;
  current: string | null;
  dbFiles: readonly DbFileIdentity[];
}>;

function isMetadataFile(name: string): boolean {
  return name === 'CURRENT' || name.startsWith('MANIFEST-') || name.endsWith('.log');
}

async function sha256File(filePath: string): Promise<string> {
  return await new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

export function sameSourceIdentity(a: SourceIdentity, b: SourceIdentity): boolean {
  return isDeepStrictEqual(a, b);
}

/**
 * Capture a lightweight, tamper-sensitive fingerprint of an offline Bedrock world.
 *
 * - `CURRENT`, `MANIFEST-*`, and `.log` files are always SHA-256 hashed (up to 16 MiB each).
 * - Other `db/` files (`.ldb`, etc.) are SHA-256 hashed while within the 32 MiB per-snapshot
 *   budget, catching same-size in-place mutations even when timestamps are unchanged.
 * - For very large worlds exceeding the budget, remaining files still record `size`, `mtimeMs`,
 *   and `ctimeMs` without scanning the entire database on every call.
 */
export async function captureSourceIdentity(worldPath: string): Promise<SourceIdentity> {
  const valid = await validateWorldDirectory(worldPath);
  const preserve = await preservationInfo(valid);
  const dbDir = join(valid, 'db');
  const currentRaw = await readFile(join(dbDir, 'CURRENT'), 'utf8').catch(() => null);
  const entries = (await readdir(dbDir)).sort();
  const files: DbFileIdentity[] = [];
  let remainingBudget = FULL_DB_HASH_BUDGET_BYTES;

  for (const name of entries) {
    const filePath = join(dbDir, name);
    const s = await stat(filePath).catch(() => undefined);
    if (!s?.isFile()) continue;

    let digestMode: 'full' | 'none' = 'none';
    let sha256: string | null = null;
    if (isMetadataFile(name)) {
      if (s.size <= METADATA_HASH_CAP_BYTES) {
        sha256 = await sha256File(filePath);
        digestMode = 'full';
      }
    } else if (s.size <= remainingBudget) {
      sha256 = await sha256File(filePath);
      digestMode = 'full';
      remainingBudget -= s.size;
    }

    files.push(
      Object.freeze({
        name,
        size: s.size,
        mtimeMs: s.mtimeMs,
        ctimeMs: s.ctimeMs,
        digestMode,
        sha256,
      }),
    );
  }

  const levelHash =
    preserve.levelDatSha256 ??
    (await readFile(join(valid, 'level.dat'))
      .then((b) => createHash('sha256').update(b).digest('hex'))
      .catch(() => null));

  return Object.freeze({
    path: valid,
    levelDatSha256: levelHash,
    playerKeyCount: preserve.players?.length ?? 0,
    current: currentRaw === null ? null : currentRaw.trim(),
    dbFiles: Object.freeze(files),
  });
}
