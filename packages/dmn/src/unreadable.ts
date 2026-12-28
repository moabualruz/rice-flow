import type { CompiledDmn, DmnDiagnostic } from './types.js';

/**
 * Every expression and table of the main model that could not be read. An evaluation answers null for them with the same reason; a
 * deployment can refuse the model before anybody asks it.
 */
export function unreadable(compiled: CompiledDmn): DmnDiagnostic[] {
  const found: DmnDiagnostic[] = [];
  for (const element of Object.values(compiled.models[compiled.namespace].elements)) {
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(visit);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
      const { kind, error } = value as { kind?: unknown; error?: unknown };
      if (kind === 'literal' && typeof error === 'string')
        found.push({ code: 'dmn.unreadable', message: `${element.kind} ${element.name}: ${error}`, element: element.id, namespace: compiled.namespace });
      // A compiled FEEL program holds a syntax tree, nothing of ours.
      else if (kind !== 'expression' && kind !== 'unaryTests') Object.values(value).forEach(visit);
    };
    if ('logic' in element) visit(element.logic);
  }
  return found;
}
