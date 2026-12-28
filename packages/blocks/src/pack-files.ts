import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';

export function readJsonc<T>(data: Buffer): T {
  const cleaned = data
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (token) => (token.startsWith('"') ? token : ' '));
  return JSON.parse(cleaned.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (token) => (token === ',' ? '' : token))) as T;
}

function optionalFile(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Read loose assets and the version-1 archive used by Bedrock pack optimization. */
export class PackFiles {
  private readonly archives = new Map<string, Map<string, Buffer>>();

  constructor(private readonly root: string) {}

  read(path: string): Buffer | undefined {
    if (!path || path.startsWith('/') || /[:\\]/.test(path) || path.split('/').includes('..'))
      throw new Error(`Invalid Bedrock pack path: ${path}`);
    const loose = optionalFile(resolve(this.root, path));
    if (loose?.length) return loose;
    const directory = dirname(path).replaceAll('\\', '/');
    return this.archive(directory).get(posix.basename(path));
  }

  archive(directory: string): ReadonlyMap<string, Buffer> {
    const cached = this.archives.get(directory);
    if (cached) return cached;
    const entries = new Map<string, Buffer>();
    const path = resolve(this.root, '__brarchive', `${directory}.brarchive`);
    const data = optionalFile(path);
    if (data) {
      if (data.length < 16 || data.readBigUInt64BE(0) !== 0x7d2725b1a0527026n || data.readUInt32LE(12) !== 1)
        throw new Error(`Unsupported Bedrock archive: ${path}`);
      const count = data.readUInt32LE(8);
      const payload = 16 + count * 256;
      if (payload > data.length) throw new Error(`Truncated Bedrock archive: ${path}`);
      for (let i = 0; i < count; i++) {
        const row = 16 + i * 256;
        const length = data[row]!;
        const offset = payload + data.readUInt32LE(row + 248);
        const end = offset + data.readUInt32LE(row + 252);
        if (length > 247 || end > data.length) throw new Error(`Invalid entry in Bedrock archive: ${path}`);
        entries.set(data.toString('utf8', row + 1, row + 1 + length), data.subarray(offset, end));
      }
    }
    this.archives.set(directory, entries);
    return entries;
  }
}
