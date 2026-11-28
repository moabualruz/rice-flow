/* Generated from the canonical model schema and the rice-flow-bounded-v1 profile. Do not edit; run npm run generate -w @moabualruz/rice-flow-model. */

/**
 * Closed value set of one enum input or output (type.enum), versioned with the model revision. Values are unique stable ids; order is display order and membership is the semantics.
 *
 * @minItems 1
 * @maxItems 64
 *
 * Items: Stable semantic identity. Never reused for a different meaning within one model lineage.
 */
export type EnumValues = [string, ...string[]];
/**
 * A declared input fact by binding name, or a required decision's output.
 */
export type InputColumn = string | DecisionOutputColumn;
/**
 * Structured input test. Unknown facts follow the input declaration policy, never this test. eq and ne compare with a typed literal or a declared input fact of the column's type (feel.test.equality); in and not-in take literal lists (null allowed in eq, ne, in and not-in). Order tests (lt, le, gt, ge), between and not-between take non-null literals, apply only to integer, money (one currency), local-date and instant columns and compare one kind only (instants in UTC after normalization; feel.test.order, feel.test.range). ne, not-in and not-between are the reviewed negations of eq, in and between (feel.bool.combination); null inputs follow the profile's three-valued semantics.
 */
export type Test =
  | {
      op: 'any';
    }
  | {
      op: 'is-null';
    }
  | {
      op: 'eq' | 'ne';
      value: ConstantOrFact;
    }
  | {
      op: 'in' | 'not-in';
      values: LiteralList;
    }
  | {
      op: 'lt' | 'le' | 'gt' | 'ge';
      value: LiteralValue;
    }
  | {
      op: 'between' | 'not-between';
      min: LiteralValue;
      max: LiteralValue;
      inclusive: boolean;
    };
/**
 * Output expression: a typed literal of the output's type (or null), or a declared fact reference.
 */
export type ConstantOrFact =
  | StringLiteral
  | BooleanLiteral
  | IntegerLiteral
  | MoneyLiteral
  | LocalDateLiteral
  | InstantLiteral
  | TimeZoneLiteral
  | EnumLiteral
  | NullLiteral
  | FactReference;
/**
 * Bounded disjunctive list of typed literals (feel.test.literal-list) for in and not-in.
 *
 * @minItems 1
 * @maxItems 64
 */
export type LiteralList = [LiteralValue, ...LiteralValue[]];
/**
 * Typed literal. Explicit null is distinct from a missing value and from unknown.
 */
export type LiteralValue =
  | StringLiteral
  | BooleanLiteral
  | IntegerLiteral
  | MoneyLiteral
  | LocalDateLiteral
  | InstantLiteral
  | TimeZoneLiteral
  | EnumLiteral
  | NullLiteral;
/**
 * @minItems 1
 * @maxItems 6
 */
export type OutputAssignments = [OutputAssignment, ...OutputAssignment[]];

/**
 * Canonical bounded DMN 1.5 decision model envelope (SP05 initial profile, rice-flow-bounded-v1). Structured tests only; no FEEL functions, scripts, ambient time or host callbacks.
 */
export interface DecisionModel {
  schema: 'rice-flow.decision-model/1';
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  modelId: string;
  /**
   * Non-negative safe integer revision.
   */
  revision: number;
  /**
   * Base revision; null only for the first draft of a lineage.
   */
  baseRevision: number | null;
  profile: ProfileRef;
  /**
   * Exact evaluator identity (id, kind and version) pinned by a release, one of the profile dmn.evaluator-identity list. Silent substitution is prohibited. Only an identity whose profile role is activatable may back an active release (isActivatableEvaluator); a differential-oracle identity validates for differential evidence only.
   */
  evaluator:
    | {
        id: '@moabualruz/rice-flow-decision-engine';
        kind: 'bounded-table';
        version: '1.0.0';
      }
    | {
        id: '@floken-io/dmn';
        kind: 'floken-guarded';
        version: '0.0.3';
      };
  /**
   * Evaluation clock and zone. Local-date facts are interpreted in this explicit zone at the recorded decision instant.
   */
  context: {
    clock: 'recorded-decision-instant';
    /**
     * IANA zone name shape. Membership in the deployed tz database is a server domain check.
     */
    zone: string;
  };
  /**
   * @minItems 1
   * @maxItems 32
   */
  inputs: [InputDeclaration, ...InputDeclaration[]];
  /**
   * @minItems 1
   * @maxItems 16
   */
  decisions: [DecisionTable, ...DecisionTable[]];
  /**
   * Optional client-reported digest. Servers recompute it and never trust this value.
   */
  semanticHash?: string;
}
/**
 * The single supported model profile and its bounds configuration version.
 */
export interface ProfileRef {
  id: 'rice-flow-bounded-v1';
  configurationVersion: 1;
}
/**
 * Typed input fact. required=false allows a missing fact; nullable=true allows explicit null. unknown is the explicit non-permissive route (hold, deny or error) when a required fact is missing, so it is present exactly when required is true (decision D3); an optional input has no unknown route because a missing optional fact is a legitimate absence. An enum input declares its closed value set in values; other types take none.
 */
export interface InputDeclaration {
  /**
   * Typed binding or column name.
   */
  name: string;
  /**
   * Supported profile data types only; anything else is rejected.
   */
  type: 'boolean' | 'string' | 'enum' | 'integer' | 'money-exact-decimal' | 'instant' | 'local-date' | 'time-zone';
  /**
   * Declared fact path. Selects only declared facts; never an arbitrary expression.
   */
  factPath: string;
  required: boolean;
  nullable: boolean;
  unknown?: 'hold' | 'deny' | 'error';
  values?: EnumValues;
}
export interface DecisionTable {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  /**
   * Single-line display label. Labels never change execution semantics.
   */
  name: string;
  hitPolicy: 'UNIQUE' | 'FIRST';
  /**
   * @minItems 1
   * @maxItems 12
   */
  inputs: [InputColumn, ...InputColumn[]];
  /**
   * @minItems 1
   * @maxItems 6
   */
  outputs: [OutputDeclaration, ...OutputDeclaration[]];
  /**
   * @maxItems 200
   */
  rules: {
    /**
     * Stable semantic identity. Never reused for a different meaning within one model lineage.
     */
    id: string;
    /**
     * @maxItems 12
     */
    when: {
      /**
       * Typed binding or column name.
       */
      input: string;
      test: Test;
    }[];
    then: OutputAssignments;
  }[];
  /**
   * No match yields a typed hold unless the reviewed table defines an explicit default output.
   */
  noMatch:
    | {
        kind: 'hold';
      }
    | {
        kind: 'default';
        then: OutputAssignments;
      };
  /**
   * Acyclic dependencies on other decisions in this model. A DecisionOutputColumn may bind only a decision listed here, so data flows along this graph; the validator rejects cycles and enforces the profile dependency depth.
   *
   * @maxItems 16
   *
   * Items: Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  requires: string[];
}
/**
 * Input column bound to a typed output of a decision listed in this decision's requires (dmn.drg.acyclic data flow). Typed by that output, including its enum set. Its name must not reuse a declared input name. If the required decision does not decide, this decision is blocked and propagates that outcome.
 */
export interface DecisionOutputColumn {
  /**
   * Typed binding or column name.
   */
  name: string;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  decision: string;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  output: string;
}
/**
 * Typed output column. An enum output declares its closed value set in values; other types take none.
 */
export interface OutputDeclaration {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  /**
   * Supported profile data types only; anything else is rejected.
   */
  type: 'boolean' | 'string' | 'enum' | 'integer' | 'money-exact-decimal' | 'instant' | 'local-date' | 'time-zone';
  values?: EnumValues;
}
export interface StringLiteral {
  type: 'string';
  value: string;
}
export interface BooleanLiteral {
  type: 'boolean';
  value: boolean;
}
export interface IntegerLiteral {
  type: 'integer';
  value: number;
}
export interface MoneyLiteral {
  type: 'money-exact-decimal';
  value: MinorUnitMoney;
}
/**
 * Exact money as checked currency plus non-negative safe integer minor units. Never a float.
 */
export interface MinorUnitMoney {
  /**
   * Supported ISO 4217 currency. Must equal the API contract currency table (equivalence-tested).
   */
  currency: 'AED' | 'BHD' | 'CAD' | 'EGP' | 'EUR' | 'GBP' | 'JOD' | 'JPY' | 'KWD' | 'OMR' | 'QAR' | 'SAR' | 'USD';
  minorUnits: number;
}
/**
 * Calendar date constant (feel.literal.temporal); compared in calendar order with local-date values only.
 */
export interface LocalDateLiteral {
  type: 'local-date';
  /**
   * Date-only value without zone. Calendar validity is checked by the model identity validator.
   */
  value: string;
}
/**
 * Instant constant (feel.literal.temporal); compared in UTC with instant values only.
 */
export interface InstantLiteral {
  type: 'instant';
  /**
   * UTC instant with an explicit offset or Z and optional milliseconds (exactly three digits). Calendar validity and the -12:00..+14:00 offset range are checked by the model identity validator with the API Instant rule; values compare in UTC after normalization.
   */
  value: string;
}
export interface TimeZoneLiteral {
  type: 'time-zone';
  /**
   * IANA zone name shape. Membership in the deployed tz database is a server domain check.
   */
  value: string;
}
/**
 * Enum constant; must be a member of the declared set of the tested input or assigned output (feel.literal.enum).
 */
export interface EnumLiteral {
  type: 'enum';
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  value: string;
}
export interface NullLiteral {
  type: 'null';
}
/**
 * Reference to a declared input fact by binding name (feel.output.constant-or-fact). The input has the output's type; an enum input's set is a subset of the output's set. A nullable or optional input can yield null.
 */
export interface FactReference {
  type: 'fact';
  /**
   * Typed binding or column name.
   */
  input: string;
}
export interface OutputAssignment {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  output: string;
  value: ConstantOrFact;
}
