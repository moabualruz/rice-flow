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

export function isStoreError(error: unknown, code?: StoreErrorCode): error is StoreError {
  return error instanceof StoreError && (code === undefined || error.code === code);
}
