import type { DmnVersion } from './types.js';

/** The namespace URIs of each supported DMN version. DC and DI did not change after DMN 1.2. */
export const DMN_NAMESPACES: Readonly<Record<DmnVersion, { readonly model: string; readonly dmndi: string; readonly feel: string }>> = Object.freeze({
  '1.3': Object.freeze({
    model: 'https://www.omg.org/spec/DMN/20191111/MODEL/',
    dmndi: 'https://www.omg.org/spec/DMN/20191111/DMNDI/',
    feel: 'https://www.omg.org/spec/DMN/20191111/FEEL/',
  }),
  '1.4': Object.freeze({
    model: 'https://www.omg.org/spec/DMN/20211108/MODEL/',
    dmndi: 'https://www.omg.org/spec/DMN/20191111/DMNDI/',
    feel: 'https://www.omg.org/spec/DMN/20211108/FEEL/',
  }),
  '1.5': Object.freeze({
    model: 'https://www.omg.org/spec/DMN/20230324/MODEL/',
    dmndi: 'https://www.omg.org/spec/DMN/20230324/DMNDI/',
    feel: 'https://www.omg.org/spec/DMN/20230324/FEEL/',
  }),
});

export const DC_NAMESPACE = 'http://www.omg.org/spec/DMN/20180521/DC/';
export const DI_NAMESPACE = 'http://www.omg.org/spec/DMN/20180521/DI/';
export const DMN_VERSIONS: readonly DmnVersion[] = Object.freeze(['1.3', '1.4', '1.5']);

/** The DMN version whose MODEL namespace is `uri`, or undefined. */
export function dmnVersionOf(uri: string): DmnVersion | undefined {
  return DMN_VERSIONS.find((version) => DMN_NAMESPACES[version].model === uri);
}
