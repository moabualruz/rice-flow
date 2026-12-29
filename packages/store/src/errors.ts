// One error type for every store failure. The API maps `code` to its surface: `invalid-query`, `invalid-argument`,
// `invalid-record` and `invalid-cursor` are client errors (400), `not-found` is 404, `invalid-state` and `conflict` are
// 409, `unavailable` is 503.
export type StoreErrorCode =
  | 'invalid-query'
  | 'invalid-argument'
  | 'invalid-record'
  | 'invalid-cursor'
  | 'not-found'
  | 'invalid-state'
  | 'conflict'
  | 'unsupported'
  | 'unavailable';

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  constructor(code: StoreErrorCode, message: string) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

/** Positions refused in an otherwise complete bulk response. */
export class BulkError extends StoreError {
  constructor(
    message: string,
    readonly failed: number[],
  ) {
    super('unavailable', message);
  }
}

/** By shape, not `instanceof`: a store error may come from another copy of this package (a bundled or linked build). */
export function isStoreError(error: unknown, code?: StoreErrorCode): error is StoreError {
  if (!(error instanceof Error) || error.name !== 'StoreError') return false;
  const actual = (error as { code?: unknown }).code;
  return typeof actual === 'string' && (code === undefined || actual === code);
}
