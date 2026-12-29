import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { createLevelDb, LevelDb, LevelDbError } from '@bewright/leveldb';

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index++) {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
  CRC_TABLE[index] = crc >>> 0;
}
function crc32c(bytes: Buffer) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function maskedCrc(parts: readonly Buffer[]) {
  const all = Buffer.concat(parts);
  const value = crc32c(all);
  return (((value >>> 15) | (value << 17)) + 0xa282ead8) >>> 0;
}
function varint(value: number) {
  const out: number[] = [];
  let remaining = value >>> 0;
  while (remaining >= 0x80) {
    out.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  out.push(remaining);
  return Buffer.from(out);
}
function recordFraming(payload: Buffer) {
  const header = Buffer.allocUnsafe(7);
  header.writeUInt32LE(maskedCrc([Buffer.from([1]), payload]), 0);
  header.writeUInt16LE(payload.length, 4);
  header[6] = 1;
  return Buffer.concat([header, payload]);
}
function internalKey(key: Buffer, sequence: bigint, type = 1) {
  const out = Buffer.allocUnsafe(key.length + 8);
  key.copy(out);
  out.writeUInt32LE(Number((sequence << 8n | BigInt(type)) & 0xffffffffn), key.length);
  out.writeUInt32LE(Number((sequence << 8n | BigInt(type)) >> 32n), key.length + 4);
  return out;
}
function compareInternal(left: Buffer, right: Buffer) {
  const lu = left.subarray(0, left.length - 8);
  const ru = right.subarray(0, right.length - 8);
  const byKey = Buffer.compare(lu, ru);
  if (byKey) return byKey;
  const lt = left.readBigUInt64LE(left.length - 8);
  const rt = right.readBigUInt64LE(right.length - 8);
  return lt > rt ? -1 : lt < rt ? 1 : 0;
}
function encodeBlock(entries: { key: Buffer; value: Buffer }[]) {
  const chunks: Buffer[] = [];
  let previous: Buffer = Buffer.alloc(0);
  for (const entry of entries) {
    let shared = 0;
    while (shared < previous.length && shared < entry.key.length && previous[shared] === entry.key[shared]) shared++;
    const nonShared = entry.key.subarray(shared);
    chunks.push(varint(shared), varint(nonShared.length), varint(entry.value.length), nonShared, entry.value);
    previous = entry.key;
  }
  const restart = Buffer.alloc(8);
  restart.writeUInt32LE(0, 0);
  restart.writeUInt32LE(1, 4);
  return Buffer.concat([...chunks, restart]);
}
function writeFramedBlock(file: Buffer[], offset: number, raw: Buffer, compression: number) {
  let payload = raw;
  if (compression === 2) payload = deflateSync(raw);
  else if (compression === 4) payload = deflateRawSync(raw);
  else if (compression === 1) {
    // Raw Snappy literal-only stream.
    const length = raw.length;
    const header: number[] = [];
    let remaining = length;
    while (remaining >= 0x80) {
      header.push((remaining & 0x7f) | 0x80);
      remaining >>>= 7;
    }
    header.push(remaining);
    let literal: Buffer;
    if (length <= 60) literal = Buffer.concat([Buffer.from([(length - 1) << 2]), raw]);
    else if (length <= 256) literal = Buffer.concat([Buffer.from([60 << 2, length - 1]), raw]);
    else literal = Buffer.concat([Buffer.from([61 << 2, (length - 1) & 0xff, (length - 1) >> 8]), raw]);
    payload = Buffer.concat([Buffer.from(header), literal]);
  }
  const trailer = Buffer.allocUnsafe(5);
  trailer[0] = compression;
  trailer.writeUInt32LE(maskedCrc([payload, Buffer.from([compression])]), 1);
  file.push(payload, trailer);
  return { offset, size: payload.length };
}
async function writeTable(
  dir: string,
  number: number,
  entries: { key: Buffer; value: Buffer; sequence: bigint; type?: number }[],
  compression = 4,
) {
  const internal = entries
    .map((entry) => ({ internal: internalKey(entry.key, entry.sequence, entry.type ?? 1), value: entry.value }))
    .sort((left, right) => compareInternal(left.internal, right.internal));
  const data = encodeBlock(internal.map((entry) => ({ key: entry.internal, value: entry.value })));
  const chunks: Buffer[] = [];
  const dataHandle = writeFramedBlock(chunks, 0, data, compression);
  const indexBlock = encodeBlock([
    { key: internal[internal.length - 1]!.internal, value: Buffer.concat([varint(dataHandle.offset), varint(dataHandle.size)]) },
  ]);
  const indexHandle = writeFramedBlock(chunks, Buffer.concat(chunks).length, indexBlock, 0);
  const footer = Buffer.alloc(48);
  let offset = 0;
  for (const value of [0, 0, indexHandle.offset, indexHandle.size]) {
    const bytes = varint(value);
    bytes.copy(footer, offset);
    offset += bytes.length;
  }
  footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
  const bytes = Buffer.concat([...chunks, footer]);
  await writeFile(join(dir, `${String(number).padStart(6, '0')}.ldb`), bytes);
  return {
    number,
    size: bytes.length,
    smallest: internal[0]!.internal,
    largest: internal[internal.length - 1]!.internal,
  };
}
async function writeManifest(
  dir: string,
  tables: { number: number; size: number; smallest: Buffer; largest: Buffer }[],
  options: { logNumber?: number; nextFileNumber?: number; lastSequence?: bigint } = {},
) {
  const parts: Buffer[] = [];
  const tag = (value: number, ...rest: Buffer[]) => {
    parts.push(varint(value), ...rest);
    return parts;
  };
  const u64 = (value: bigint) => {
    const out: number[] = [];
    let remaining = value;
    while (remaining >= 0x80n) {
      out.push(Number(remaining & 0x7fn) | 0x80);
      remaining >>= 7n;
    }
    out.push(Number(remaining));
    return Buffer.from(out);
  };
  tag(1, varint(Buffer.from('leveldb.BytewiseComparator').length), Buffer.from('leveldb.BytewiseComparator'));
  tag(2, u64(BigInt(options.logNumber ?? 4)));
  tag(3, u64(BigInt(options.nextFileNumber ?? 5)));
  tag(4, u64(options.lastSequence ?? 10n));
  for (const table of tables) {
    tag(
      7,
      varint(0),
      u64(BigInt(table.number)),
      u64(BigInt(table.size)),
      varint(table.smallest.length),
      table.smallest,
      varint(table.largest.length),
      table.largest,
    );
  }
  const payload = Buffer.concat(parts);
  await writeFile(join(dir, 'MANIFEST-000001'), recordFraming(payload));
  await writeFile(join(dir, 'CURRENT'), 'MANIFEST-000001\n');
}
async function writeWal(
  dir: string,
  logNumber: number,
  sequence: bigint,
  ops: { type: 'put' | 'delete'; key: Buffer; value?: Buffer }[],
) {
  const chunks: Buffer[] = [];
  const header = Buffer.allocUnsafe(12);
  header.writeBigUInt64LE(sequence, 0);
  header.writeUInt32LE(ops.length, 8);
  chunks.push(header);
  for (const op of ops) {
    if (op.type === 'put') {
      chunks.push(Buffer.from([1]), varint(op.key.length), op.key, varint(op.value!.length), op.value!);
    } else {
      chunks.push(Buffer.from([0]), varint(op.key.length), op.key);
    }
  }
  await writeFile(join(dir, `${String(logNumber).padStart(6, '0')}.log`), recordFraming(Buffer.concat(chunks)));
}
function key(value: string) {
  return Buffer.from(value);
}
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'bewright-leveldb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  const table1 = await writeTable(dir, 1, [
    { key: key('alpha'), value: Buffer.from('old-alpha'), sequence: 5n },
    { key: key('beta'), value: Buffer.from('old-beta'), sequence: 4n },
    { key: Buffer.from([0x00, 0xfe, 0x80]), value: Buffer.from('binary'), sequence: 6n },
    { key: key('removed'), value: Buffer.from('gone'), sequence: 7n },
  ]);
  const table2 = await writeTable(dir, 2, [
    { key: key('alpha'), value: Buffer.from('new-alpha'), sequence: 8n },
    { key: key('beta'), value: Buffer.alloc(0), sequence: 9n, type: 0 },
    { key: key('charlie'), value: Buffer.from('table-charlie'), sequence: 3n },
    { key: key('foxtrot'), value: Buffer.from('table-foxtrot'), sequence: 2n },
  ]);
  await writeManifest(dir, [table1, table2], { lastSequence: 25n });
  await writeWal(dir, 4, 20n, [
    { type: 'put', key: key('alpha'), value: Buffer.from('wal-alpha') },
    { type: 'delete', key: key('charlie') },
    { type: 'put', key: key('echo'), value: Buffer.from('wal-echo') },
    { type: 'delete', key: key('removed') },
  ]);
  return { dir, table1, table2 };
}

test('LevelDB merges tables, layers, tombstones and the WAL consistently for point and range reads', async (t) => {
  const { dir } = await fixture(t);
  const db = LevelDb.open(dir, { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.get('alpha')?.toString(), 'wal-alpha');
  assert.equal(db.get('beta'), undefined, 'newer table tombstone hides older table value');
  assert.equal(db.get('charlie'), undefined, 'WAL delete hides table value');
  assert.equal(db.get('removed'), undefined, 'WAL delete hides table value');
  assert.equal(db.get('echo')?.toString(), 'wal-echo');
  assert.equal(db.get('foxtrot')?.toString(), 'table-foxtrot');
  assert.equal(db.get(Buffer.from([0x00, 0xfe, 0x80]))?.toString(), 'binary');
  const scanned = db.entries();
  assert.deepEqual(
    scanned.map((entry) => [entry.key.toString('latin1'), entry.value.toString()]),
    [
      [Buffer.from([0x00, 0xfe, 0x80]).toString('latin1'), 'binary'],
      ['alpha', 'wal-alpha'],
      ['echo', 'wal-echo'],
      ['foxtrot', 'table-foxtrot'],
    ],
  );
  const prefix = db.entries('f');
  assert.deepEqual(prefix.map((entry) => entry.key.toString()), ['foxtrot']);
  const bounds = db.entries();
  assert.equal(bounds.length, scanned.length);
});

test('LevelDB commit appends WAL and manifest, preserves table bytes, verifies and supports deletes', async (t) => {
  const { dir, table1, table2 } = await fixture(t);
  const before1 = createHash('sha256').update(await readFile(join(dir, '000001.ldb'))).digest('hex');
  const before2 = createHash('sha256').update(await readFile(join(dir, '000002.ldb'))).digest('hex');
  const manifestBefore = await readFile(join(dir, 'MANIFEST-000001'));
  const db = LevelDb.open(dir, { readOnly: false });
  try {
    const opKey = Buffer.from([0x00, 0x00, 0x7f]);
    const result = db.commit(
      [
        { type: 'put', key: opKey, value: Buffer.from('new-binary') },
        { type: 'delete', key: key('foxtrot') },
        { type: 'put', key: key('echo'), value: Buffer.from('updated-echo') },
      ],
      { verify: true },
    );
    assert.equal(result.operations, 3);
    assert.equal(result.sequence, 28n);
    assert.equal(db.get(opKey)?.toString(), 'new-binary');
    assert.equal(db.get('foxtrot'), undefined);
    assert.equal(db.get('echo')?.toString(), 'updated-echo');
  } finally {
    db.close();
  }
  assert.equal(createHash('sha256').update(await readFile(join(dir, '000001.ldb'))).digest('hex'), before1);
  assert.equal(createHash('sha256').update(await readFile(join(dir, '000002.ldb'))).digest('hex'), before2);
  const manifestAfter = await readFile(join(dir, 'MANIFEST-000001'));
  assert.ok(manifestAfter.subarray(0, manifestBefore.length).equals(manifestBefore), 'manifest edits append');
  const reopened = LevelDb.open(dir, { readOnly: true });
  try {
    assert.equal(reopened.get(Buffer.from([0x00, 0x00, 0x7f]))?.toString(), 'new-binary');
    assert.equal(reopened.get('foxtrot'), undefined);
    assert.equal(reopened.get('alpha')?.toString(), 'wal-alpha');
  } finally {
    reopened.close();
  }
  assert.ok(table1.number === 1 && table2.number === 2);
});

test('LevelDB supports all table compression tags and reports unsupported/corrupt/missing distinctly', async (t) => {
  for (const compression of [0, 1, 2, 4]) {
    const dir = await mkdtemp(join(tmpdir(), `bewright-leveldb-c${compression}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const table = await writeTable(dir, 1, [{ key: key('x'), value: Buffer.from(`v${compression}`), sequence: 1n }], compression);
    await writeManifest(dir, [table], { logNumber: 2, lastSequence: 1n });
    const db = LevelDb.open(dir, { readOnly: true });
    assert.equal(db.get('x')?.toString(), `v${compression}`, `compression ${compression}`);
    db.close();
  }

  await assert.rejects(
    () => Promise.resolve().then(() => LevelDb.open('/tmp/opencode/definitely-missing-leveldb', { readOnly: true })),
    (error: unknown) => error instanceof LevelDbError && error.kind === 'not-found',
  );

  {
    const dir = await mkdtemp(join(tmpdir(), 'bewright-leveldb-missing-table-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const table = await writeTable(dir, 1, [{ key: key('x'), value: Buffer.from('v'), sequence: 1n }]);
    await writeManifest(dir, [table], { logNumber: 2, lastSequence: 1n });
    await rm(join(dir, '000001.ldb'));
    assert.throws(
      () => LevelDb.open(dir, { readOnly: true }),
      (error: unknown) => error instanceof LevelDbError && error.kind === 'not-found',
    );
  }

  {
    const dir = await mkdtemp(join(tmpdir(), 'bewright-leveldb-corrupt-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const table = await writeTable(dir, 1, [{ key: key('x'), value: Buffer.from('v'), sequence: 1n }]);
    await writeManifest(dir, [table], { logNumber: 2, lastSequence: 1n });
    const path = join(dir, '000001.ldb');
    const bytes = await readFile(path);
    bytes[0] ^= 0xff;
    await writeFile(path, bytes);
    const db = LevelDb.open(dir, { readOnly: true });
    assert.throws(
      () => db.get('x'),
      (error: unknown) => error instanceof LevelDbError && error.kind === 'corrupt',
    );
    db.close();
  }

  {
    const dir = await mkdtemp(join(tmpdir(), 'bewright-leveldb-unsupported-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const payload = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x07, 0x00]);
    const handle = { offset: 0, size: payload.length };
    const trailer = Buffer.alloc(5);
    trailer[0] = 9;
    trailer.writeUInt32LE(maskedCrc([payload, Buffer.from([9])]), 1);
    const data = Buffer.concat([payload, trailer]);
    const index = encodeBlock([
      { key: internalKey(key('x'), 1n), value: Buffer.concat([varint(handle.offset), varint(handle.size)]) },
    ]);
    const indexOffset = data.length;
    const indexTrailer = Buffer.alloc(5);
    indexTrailer[0] = 0;
    indexTrailer.writeUInt32LE(maskedCrc([index, Buffer.from([0])]), 1);
    const indexPart = Buffer.concat([index, indexTrailer]);
    const footer = Buffer.alloc(48);
    let footerOffset = 0;
    for (const value of [0, 0, indexOffset, index.length]) {
      const bytes = varint(value);
      bytes.copy(footer, footerOffset);
      footerOffset += bytes.length;
    }
    footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
    await writeFile(join(dir, '000001.ldb'), Buffer.concat([data, indexPart, footer]));
    await writeManifest(
      dir,
      [{ number: 1, size: data.length + indexPart.length + 48, smallest: internalKey(key('x'), 1n), largest: internalKey(key('x'), 1n) }],
      { logNumber: 2, lastSequence: 1n },
    );
    const db = LevelDb.open(dir, { readOnly: true });
    assert.throws(
      () => db.get('x'),
      (error: unknown) => error instanceof LevelDbError && error.kind === 'unsupported',
    );
    db.close();
  }

  {
    const dir = await mkdtemp(join(tmpdir(), 'bewright-leveldb-corrupt-log-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = createLevelDb(dir);
    db.commit([{ type: 'put', key: 'a', value: 'b' }], { verify: false });
    db.close();
    const logPath = join(dir, '000001.log');
    const log = await readFile(logPath);
    log[log.length - 1] ^= 0xff;
    await writeFile(logPath, log);
    assert.throws(
      () => LevelDb.open(dir, { readOnly: true }),
      (error: unknown) => error instanceof LevelDbError && error.kind === 'corrupt',
    );
  }
});

test('LevelDB merges multiple WAL files with same keys, tombstones and newer sequences', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bewright-leveldb-multilog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeManifest(dir, [], { logNumber: 4, nextFileNumber: 6, lastSequence: 25n });
  await writeWal(dir, 4, 20n, [
    { type: 'put', key: key('same'), value: Buffer.from('four') },
    { type: 'put', key: key('gone'), value: Buffer.from('old') },
    { type: 'put', key: key('kept'), value: Buffer.from('k4') },
  ]);
  await writeWal(dir, 5, 25n, [
    { type: 'put', key: key('same'), value: Buffer.from('five') },
    { type: 'delete', key: key('gone') },
    { type: 'put', key: key('other'), value: Buffer.from('o5') },
  ]);
  const db = LevelDb.open(dir, { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.currentSequence, 27n);
  assert.equal(db.get('same')?.toString(), 'five');
  assert.equal(db.get('gone'), undefined);
  assert.equal(db.get('kept')?.toString(), 'k4');
  assert.deepEqual(
    db.entries().map(({ key: entryKey, value }) => [entryKey.toString(), value.toString()]),
    [
      ['kept', 'k4'],
      ['other', 'o5'],
      ['same', 'five'],
    ],
  );
});

test('LevelDB round-trips fragmented multi-block WAL records lazily on point and prefix reads', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bewright-leveldb-large-wal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = createLevelDb(dir);
  const big = Buffer.alloc(160 * 1024);
  for (let index = 0; index < big.length; index++) big[index] = (index * 31) & 0xff;
  db.commit(
    [
      { type: 'put', key: 'big', value: big },
      { type: 'put', key: 'tail', value: 'ok' },
    ],
    { verify: true },
  );
  assert.ok(db.get('big')?.equals(big));
  db.close();
  const log = await readFile(join(dir, '000001.log'));
  assert.ok(log.length > 32 * 1024, 'record spans multiple 32 KiB log blocks');
  const reopened = LevelDb.open(dir, { readOnly: true });
  try {
    assert.ok(reopened.get('big')?.equals(big));
    assert.equal(reopened.get('tail')?.toString(), 'ok');
    let seen: Buffer | undefined;
    reopened.scanPrefix('b', (entryKey, value) => {
      assert.equal(entryKey.toString(), 'big');
      seen = Buffer.from(value);
    });
    assert.ok(seen?.equals(big));
  } finally {
    reopened.close();
  }
  const writer = LevelDb.open(dir, { readOnly: false });
  writer.commit([{ type: 'delete', key: 'big' }], { verify: true });
  writer.close();
  const final = LevelDb.open(dir, { readOnly: true });
  try {
    assert.equal(final.get('big'), undefined);
    assert.deepEqual(final.entries('b'), []);
    assert.equal(final.get('tail')?.toString(), 'ok');
  } finally {
    final.close();
  }
});
