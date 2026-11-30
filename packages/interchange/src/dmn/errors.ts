import type { DmnInterchangeDiagnostic } from './types.js';

/** Raised by the reader and writer for a fatal problem; `diagnostics` holds every finding, the first one fatal. */
export class DmnInterchangeError extends Error {
  readonly diagnostics: readonly DmnInterchangeDiagnostic[];
  constructor(diagnostics: readonly DmnInterchangeDiagnostic[]) {
    super(diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ') || 'dmn.interchange.failed');
    this.name = 'DmnInterchangeError';
    this.diagnostics = diagnostics;
  }
}
