// Pure canonical synthetic policy builders. Shared by the owned PC corpus and its TCK consumers.
// These values confer no source approval, domain authority, provider result or physical clearance.
export interface ScenarioLiteral {
  readonly type: string;
  readonly value?: unknown;
  readonly input?: string;
}
export interface ScenarioTest {
  readonly op: string;
  readonly value?: ScenarioLiteral;
  readonly values?: readonly ScenarioLiteral[];
  readonly min?: ScenarioLiteral;
  readonly max?: ScenarioLiteral;
  readonly inclusive?: boolean;
}
export interface ScenarioInput {
  readonly name: string;
  readonly type: string;
  readonly factPath: string;
  readonly required: boolean;
  readonly nullable: boolean;
  readonly unknown?: string;
  readonly values?: readonly string[];
}
interface DecisionBinding {
  readonly name: string;
  readonly decision: string;
  readonly output: string;
}
type Column = string | DecisionBinding;
type Assignments = Readonly<Record<string, ScenarioLiteral>>;
type ScenarioRule = readonly [string, Readonly<Record<string, ScenarioTest>>, Assignments];
type NoMatch = { readonly kind: 'hold' } | { readonly kind: 'default'; readonly then: Assignments };

export const lit = {
  str: (value: string): ScenarioLiteral => ({ type: 'string', value }),
  bool: (value: boolean): ScenarioLiteral => ({ type: 'boolean', value }),
  int: (value: number): ScenarioLiteral => ({ type: 'integer', value }),
  money: (currency: string, minorUnits: number): ScenarioLiteral => ({ type: 'money-exact-decimal', value: { currency, minorUnits } }),
  date: (value: string): ScenarioLiteral => ({ type: 'local-date', value }),
  instant: (value: string): ScenarioLiteral => ({ type: 'instant', value }),
  zone: (value: string): ScenarioLiteral => ({ type: 'time-zone', value }),
  enum: (value: string): ScenarioLiteral => ({ type: 'enum', value }),
  null: (): ScenarioLiteral => ({ type: 'null' }),
  fact: (input: string): ScenarioLiteral => ({ type: 'fact', input }),
};
export const test = {
  any: (): ScenarioTest => ({ op: 'any' }),
  isNull: (): ScenarioTest => ({ op: 'is-null' }),
  eq: (value: ScenarioLiteral): ScenarioTest => ({ op: 'eq', value }),
  ne: (value: ScenarioLiteral): ScenarioTest => ({ op: 'ne', value }),
  lt: (value: ScenarioLiteral): ScenarioTest => ({ op: 'lt', value }),
  le: (value: ScenarioLiteral): ScenarioTest => ({ op: 'le', value }),
  gt: (value: ScenarioLiteral): ScenarioTest => ({ op: 'gt', value }),
  ge: (value: ScenarioLiteral): ScenarioTest => ({ op: 'ge', value }),
  in: (...values: ScenarioLiteral[]): ScenarioTest => ({ op: 'in', values }),
  notIn: (...values: ScenarioLiteral[]): ScenarioTest => ({ op: 'not-in', values }),
  between: (min: ScenarioLiteral, max: ScenarioLiteral, inclusive = true): ScenarioTest => ({ op: 'between', min, max, inclusive }),
  notBetween: (min: ScenarioLiteral, max: ScenarioLiteral, inclusive = true): ScenarioTest => ({ op: 'not-between', min, max, inclusive }),
};
export function input(
  name: string,
  type: string,
  {
    required = true,
    nullable = false,
    unknown = 'hold',
    factPath = name,
    values,
  }: { readonly required?: boolean; readonly nullable?: boolean; readonly unknown?: string; readonly factPath?: string; readonly values?: readonly string[] } = {},
): ScenarioInput {
  if (type === 'enum' && values === undefined) throw new Error(`enum input ${name} needs its closed value set`);
  return { name, type, factPath, required, nullable, ...(required ? { unknown } : {}), ...(values ? { values } : {}) };
}
export const bind = (name: string, decision: string, output: string): DecisionBinding => ({ name, decision, output });
const columnName = (column: Column) => (typeof column === 'string' ? column : column.name);
export function table(
  id: string,
  {
    name = id,
    hit = 'UNIQUE',
    inputs,
    outputs,
    rules,
    noMatch = { kind: 'hold' },
    requires = [],
  }: {
    readonly name?: string;
    readonly hit?: string;
    readonly inputs: readonly Column[];
    readonly outputs: readonly (readonly [id: string, type: string, values?: readonly string[]])[];
    readonly rules: readonly ScenarioRule[];
    readonly noMatch?: NoMatch;
    readonly requires?: readonly string[];
  },
) {
  const assign = (values: Assignments) => Object.entries(values).map(([output, value]) => ({ output, value }));
  const assigned = (outputId: string) => [
    ...new Set(
      [...rules.map((rule) => rule[2][outputId]), ...(noMatch.kind === 'default' ? [noMatch.then[outputId]] : [])]
        .filter((value): value is ScenarioLiteral => value?.type === 'enum')
        .map((value) => value.value),
    ),
  ];
  return {
    id,
    name,
    hitPolicy: hit,
    inputs,
    outputs: outputs.map(([outputId, type, values]) => ({ id: outputId, type, ...(type === 'enum' ? { values: values ?? assigned(outputId) } : {}) })),
    rules: rules.map(([ruleId, when, then]) => ({
      id: ruleId,
      when: inputs.map((column) => ({ input: columnName(column), test: when[columnName(column)] ?? test.any() })),
      then: assign(then),
    })),
    noMatch: noMatch.kind === 'default' ? { kind: 'default', then: assign(noMatch.then) } : noMatch,
    requires,
  };
}
export function model(
  modelId: string,
  {
    inputs,
    decisions,
    zone = 'America/Toronto',
    revision = 1,
  }: { readonly inputs: readonly ScenarioInput[]; readonly decisions: readonly ReturnType<typeof table>[]; readonly zone?: string; readonly revision?: number },
) {
  return {
    schema: 'rice-flow.decision-model/1',
    modelId,
    revision,
    baseRevision: revision === 1 ? null : revision - 1,
    profile: { id: 'rice-flow-bounded-v1', configurationVersion: 1 },
    evaluator: { id: '@moabualruz/rice-flow-decision-engine', kind: 'bounded-table', version: '1.0.0' },
    context: { clock: 'recorded-decision-instant', zone },
    inputs,
    decisions,
  };
}
