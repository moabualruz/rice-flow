import { InterpreterFault } from '../interpreter/contracts.js';

export interface MessageProjection {
  readonly receiptRef: string;
  readonly status: 'received' | 'accepted' | 'applied' | 'rejected' | 'late';
  readonly operationRef: string | null;
  readonly evidenceRef: string;
  readonly businessAuthority: false;
}
export function validateReceiptRef(ref: unknown): asserts ref is string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the reference rule rejects control characters by matching them
  if (typeof ref !== 'string' || ref.length < 1 || ref.length > 256 || /[\u0000-\u001f\u007f]/u.test(ref)) throw new InterpreterFault('validation', 'workflow.receipt-reference');
}
/** Serialize asynchronous handler mutation; a rejected handler cannot poison later handlers. */
export function serializedHandlers() {
  let tail: Promise<unknown> = Promise.resolve(),
    active = 0,
    closing = false;
  return {
    validate(ref: unknown) {
      validateReceiptRef(ref);
      if (closing) throw new InterpreterFault('transient', 'workflow.rollover-in-progress');
    },
    run<A>(body: () => Promise<A>): Promise<A> {
      if (closing) return Promise.reject(new InterpreterFault('transient', 'workflow.rollover-in-progress'));
      active++;
      const result = tail.then(body);
      tail = result
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          active--;
        });
      return result;
    },
    async drain() {
      await tail;
    },
    freeze() {
      if (active !== 0) throw new InterpreterFault('validation', 'workflow.handlers-not-drained');
      closing = true;
    },
    get active() {
      return active;
    },
    get closing() {
      return closing;
    },
  };
}
