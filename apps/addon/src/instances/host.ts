import type { BlockState, Box, Vec3 } from './types.js';
import type { InstancePropertyStore } from './store.js';

export type WorldBlockRead = Readonly<{
  state: BlockState;
  /** Non-empty when this cell has data that a plain state write cannot restore. */
  unsupportedRestore?: string;
}>;

export type WorldReadOptions = Readonly<{
  /** Skip special-component inspection when the caller only needs the state. */
  checkRestore?: boolean;
}>;

export interface InstanceWorldHost {
  readBlock(location: Vec3, options?: WorldReadOptions): WorldBlockRead;
  writeBox(box: Box, state: BlockState): void;
  /** Optional early validation/resolution of a state written by the manager. */
  validateState?(state: BlockState): void;
  /** Optional normalization to the game's complete state (including default keys). */
  resolveState?(state: BlockState): BlockState;
}

export interface InstanceManagerHost {
  kv: InstancePropertyStore;
  world: InstanceWorldHost;
  schedule(callback: () => void): void;
  currentTick(): number;
  now?(): number;
  log?(level: 'info' | 'warn' | 'error', message: string): void;
}
