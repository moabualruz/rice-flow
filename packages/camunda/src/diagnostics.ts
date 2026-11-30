// Conversion diagnostics. Codes are stable: tests and API consumers match on them. A lossy conversion always reports one,
// so nothing is dropped silently.

export type Severity = 'error' | 'warning' | 'info';

export interface ConversionDiagnostic {
  readonly code: string;
  readonly severity: Severity;
  readonly message: string;
  /** The BPMN element id the diagnostic is about, when there is one. */
  readonly element?: string;
  /** True when the construct is kept only as inert extension data or not kept at all. */
  readonly lossy?: boolean;
}

export class Diagnostics {
  readonly list: ConversionDiagnostic[] = [];

  report(diagnostic: ConversionDiagnostic): void {
    this.list.push(diagnostic);
  }

  error(code: string, message: string, element?: string): void {
    this.report({ code, severity: 'error', message, ...(element ? { element } : {}) });
  }

  warning(code: string, message: string, element?: string, lossy = false): void {
    this.report({ code, severity: 'warning', message, ...(element ? { element } : {}), ...(lossy ? { lossy } : {}) });
  }

  info(code: string, message: string, element?: string, lossy = false): void {
    this.report({ code, severity: 'info', message, ...(element ? { element } : {}), ...(lossy ? { lossy } : {}) });
  }

  get hasErrors(): boolean {
    return this.list.some((d) => d.severity === 'error');
  }
}
