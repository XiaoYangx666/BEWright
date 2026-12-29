export type LevelDbErrorKind =
  | 'not-found'
  | 'corrupt'
  | 'unsupported'
  | 'io'
  | 'invalid-argument'
  | 'read-only'
  | 'already-exists'
  | 'compression';

export class LevelDbError extends Error {
  readonly kind: LevelDbErrorKind;
  readonly path?: string;

  constructor(message: string, kind: LevelDbErrorKind, options: { path?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'LevelDbError';
    this.kind = kind;
    this.path = options.path;
  }
}

export function leveldbError(
  message: string,
  kind: LevelDbErrorKind,
  options: { path?: string; cause?: unknown } = {},
): LevelDbError {
  return new LevelDbError(message, kind, options);
}

export function asLevelDbError(
  error: unknown,
  operation: string,
  path?: string,
): LevelDbError {
  if (error instanceof LevelDbError) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const detail = error instanceof Error ? error.message : String(error);
  if (code === 'ENOENT') {
    return new LevelDbError(`${operation}${path ? ` ${path}` : ''}: ${detail}`, 'not-found', { path, cause: error });
  }
  return new LevelDbError(`${operation}${path ? ` ${path}` : ''}: ${detail}`, 'io', { path, cause: error });
}
