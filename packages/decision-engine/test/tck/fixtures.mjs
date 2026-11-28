// Canonical synthetic policy builders have one product-owned pure implementation.
// The remaining helpers below are TCK interchange fixtures, not native authority.
export { bind, input, lit, model, table, test } from './scenarios/scenario-catalogue.ts';

export const pin = (model_, evaluator) => ({ ...model_, evaluator: { id: evaluator.id, kind: evaluator.kind, version: evaluator.version } });

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const NS15 = 'https://www.omg.org/spec/DMN/20230324/MODEL/';

/**
 * One-decision DMN table: inputs [{ expr, typeRef }], outputs [{ name, typeRef, def? }],
 * rules [{ id, in: [...], out: [...] }], inputData [{ name, typeRef }] (required inputs of the decision).
 */
export function xmlTable({
  hit = 'UNIQUE',
  variableType = '',
  inputs,
  outputs,
  rules,
  inputData,
  items = '',
  ns = NS15,
  extraDecisions = '',
  requiresDecisions = [],
  decisionId = 'd',
  decisionName = 'D',
  head = '<?xml version="1.0" encoding="UTF-8"?>',
}) {
  const ins = inputs.map((i, n) => `<input id="in${n}"><inputExpression typeRef="${i.typeRef}"><text>${esc(i.expr)}</text></inputExpression></input>`).join('');
  const outs = outputs
    .map(
      (o, n) =>
        `<output id="out${n}"${o.name ? ` name="${o.name}"` : ''} typeRef="${o.typeRef}">${o.def !== undefined ? `<defaultOutputEntry><text>${esc(o.def)}</text></defaultOutputEntry>` : ''}</output>`,
    )
    .join('');
  const rs = rules
    .map(
      (r) =>
        `<rule id="${r.id}">${r.in.map((t) => `<inputEntry><text>${esc(t)}</text></inputEntry>`).join('')}${r.out.map((t) => `<outputEntry><text>${esc(t)}</text></outputEntry>`).join('')}</rule>`,
    )
    .join('');
  const data = inputData.map((d) => `<inputData id="i_${d.name.replace(/\W/g, '_')}" name="${d.name}"><variable name="${d.name}" typeRef="${d.typeRef}"/></inputData>`).join('');
  const reqs = [
    ...inputData.map((d) => `<informationRequirement><requiredInput href="#i_${d.name.replace(/\W/g, '_')}"/></informationRequirement>`),
    ...requiresDecisions.map((id) => `<informationRequirement><requiredDecision href="#${id}"/></informationRequirement>`),
  ].join('');
  const hp = hit === null ? '' : ` hitPolicy="${hit}"`;
  const vt = variableType ? ` typeRef="${variableType}"` : '';
  return `${head}
<definitions xmlns="${ns}" id="defs" name="edge" namespace="https://rice-flow.invalid/edge">
${items}${data}
<decision id="${decisionId}" name="${decisionName}"><variable name="${decisionName}"${vt}/>${reqs}<decisionTable id="t"${hp}>${ins}${outs}${rs}</decisionTable></decision>
${extraDecisions}
</definitions>`;
}
