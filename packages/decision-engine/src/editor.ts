// Syntax diagnostics for decision-table cells, for web and native editors. Owned and portable: it uses
// only the bounded FEEL-subset reader (no evaluator, no Node built-ins, no third-party engine), so an
// editor can never accept an entry that import, activation or evaluation would reject.
import { FeelSubsetError, parseInputExpression, parseOutputEntry, parseUnaryTests } from './feel.js';

export type EntryKind = 'input-entry' | 'input-expression' | 'output-entry';

export interface EntryDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly offset: number;
}

/** Returns [] for an entry inside the profile, otherwise one diagnostic with a stable code and offset. */
export function diagnoseEntry(text: string, kind: EntryKind, declaredNames: ReadonlyArray<string> = []): EntryDiagnostic[] {
  try {
    if (kind === 'input-entry') parseUnaryTests(text, declaredNames);
    else if (kind === 'input-expression') parseInputExpression(text, declaredNames);
    else parseOutputEntry(text, declaredNames);
    return [];
  } catch (error) {
    if (error instanceof FeelSubsetError) return [{ code: error.code, message: error.message, offset: error.offset }];
    return [{ code: 'feel.syntax', message: 'Entry could not be read', offset: 0 }];
  }
}
