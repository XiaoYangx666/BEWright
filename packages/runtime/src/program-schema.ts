import type { Box } from '@bewright/core';

/** Scalar literal, variable reference, or binary operator expression. */
export type Expr = number | string | [ExprOperator, Expr, Expr];

/** Whitelisted binary expression operators. `rand` is deterministic under the program seed. */
export type ExprOperator = '+' | '-' | '*' | '%' | '<' | '==' | 'rand';

/** Local three-coordinate point expression; values must stay within ±1,000,000. */
export type Point = [Expr, Expr, Expr];

export type LetInstruction = { op: 'let'; name: string; value: Expr };
export type RepeatInstruction = {
  op: 'repeat';
  index: string;
  count: Expr;
  body: Instruction[];
};
export type IfInstruction = {
  op: 'if';
  test: Expr;
  then: Instruction[];
  else?: Instruction[];
};
export type FillInstruction = { op: 'fill'; min: Point; max: Point; block: string };
export type SetInstruction = { op: 'set'; at: Point; block: string };
export type AnchorInstruction = { op: 'anchor'; name: string; at: Point };

/** Strict whitelisted instruction set for ProgramV1. */
export type Instruction =
  | LetInstruction
  | RepeatInstruction
  | IfInstruction
  | FillInstruction
  | SetInstruction
  | AnchorInstruction;

export type ProgramParam = {
  type: 'int';
  default: number;
  min: number;
  max: number;
};

/** Version 1 JSON program contract; fills use half-open `[min, max)` local coordinates. */
export type ProgramV1 = {
  version: 1;
  id: string;
  bounds: Box;
  params?: Record<string, ProgramParam>;
  body: Instruction[];
};

export type ProgramLimits = {
  maxBytes: number;
  maxDepth: number;
  maxNodes: number;
  maxOperations: number;
  maxIterations: number;
  maxBlocks: number;
  maxChunks: number;
  maxAnchors: number;
  opsPerStep: number;
};

export const DEFAULT_PROGRAM_LIMITS: Readonly<ProgramLimits> = Object.freeze({
  maxBytes: 65536,
  maxDepth: 32,
  maxNodes: 4096,
  maxOperations: 100000,
  maxIterations: 4096,
  maxBlocks: 32768,
  maxChunks: 64,
  maxAnchors: 128,
  opsPerStep: 128,
});

/** Inclusive local coordinate limit for bounds and evaluated instruction points. */
export const PROGRAM_COORDINATE_LIMIT = 1_000_000;

export type ProgramErrorCode = 'SYNTAX' | 'INVALID' | 'LIMIT' | 'RUNTIME';

/** Structured parser/validator/executor error with a JSONPath-like location. */
export class ProgramError extends Error {
  readonly code: ProgramErrorCode;
  readonly path: string;

  constructor(code: ProgramErrorCode, path: string, message: string) {
    super(message);
    this.name = 'ProgramError';
    this.code = code;
    this.path = path;
  }
}
