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
export type Node =
  | StartNode
  | EndNode
  | SequenceNode
  | ActionNode
  | DecisionNode
  | ExclusiveChoiceNode
  | ParallelNode
  | EventWaitNode
  | TimerNode
  | RepeatNode
  | SubflowNode
  | ErrorScopeNode
  | CompensationScopeNode
  | JoinNode;
/**
 * @minItems 1
 * @maxItems 150
 *
 * Items: Stable semantic identity. Never reused for a different meaning within one model lineage.
 */
export type NodeIdList = [string, ...string[]];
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
 * @maxItems 64
 */
export type Bindings = TypedBinding[];
/**
 * Server-derived deadline: bounded duration or a declared instant fact with its source zone. Never a client clock.
 */
export type DeadlinePolicy =
  | {
      kind: 'duration';
      /**
       * ISO 8601 duration in days, hours, minutes and seconds. The model validator enforces the profile timer horizon.
       */
      duration: string;
    }
  | {
      kind: 'fact-instant';
      /**
       * Typed binding or column name.
       */
      binding: string;
      /**
       * IANA zone name shape. Membership in the deployed tz database is a server domain check.
       */
      sourceZone: string;
    };
/**
 * Typed route between nodes. Only the profile's supported edge kinds are accepted.
 */
export type Edge = RouteEdge | BranchEdge | OutcomeEdge;

/**
 * Canonical workflow model draft/release content (SP06-02 envelope level, profile rice-flow-bounded-v1). Semantic content only; presentation metadata has a separate identity and is not part of this schema. Node oneOf order is referenced by profile contractsHint paths; append new kinds at the end.
 */
export interface WorkflowModel {
  schema: 'rice-flow.workflow-model/1';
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
  dependencies: {
    operationCatalog: VersionRef;
    inputSchema: VersionRef;
    /**
     * @maxItems 32
     */
    decisionReleases: DecisionReleaseRef[];
  };
  /**
   * @maxItems 64
   */
  inputs: InputDeclaration[];
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  start: string;
  /**
   * @minItems 2
   * @maxItems 150
   */
  nodes: [Node, Node, ...Node[]];
  /**
   * @maxItems 300
   */
  edges: Edge[];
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
 * Immutable reference to a registry entry or contract.
 */
export interface VersionRef {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  /**
   * Exact pinned version. Ranges, tags and latest are rejected.
   */
  version: string;
}
/**
 * Exact hash-bound decision release and table identity.
 */
export interface DecisionReleaseRef {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  modelId: string;
  /**
   * Exact pinned version. Ranges, tags and latest are rejected.
   */
  release: string;
  semanticHash: string;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  decisionId: string;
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
export interface StartNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'start';
}
export interface EndNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'end';
  disposition: 'successful' | 'held' | 'escalated' | 'cancelled' | 'failed';
}
export interface SequenceNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'sequence';
  steps: NodeIdList;
}
export interface ActionNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'action';
  operation: VersionRef;
  inputs: Bindings;
  /**
   * Typed binding or column name.
   */
  idempotencyBinding: string;
}
/**
 * Typed binding from a declared input, a prior node output or a typed literal.
 */
export interface TypedBinding {
  /**
   * Typed binding or column name.
   */
  name: string;
  /**
   * Supported profile data types only; anything else is rejected.
   */
  type: 'boolean' | 'string' | 'enum' | 'integer' | 'money-exact-decimal' | 'instant' | 'local-date' | 'time-zone';
  source:
    | {
        kind: 'input';
        /**
         * Typed binding or column name.
         */
        input: string;
      }
    | {
        kind: 'node-output';
        /**
         * Stable semantic identity. Never reused for a different meaning within one model lineage.
         */
        nodeId: string;
        /**
         * Typed binding or column name.
         */
        output: string;
      }
    | {
        kind: 'literal';
        value: LiteralValue;
      };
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
export interface DecisionNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'decision';
  decision: DecisionReleaseRef;
  facts: Bindings;
}
export interface ExclusiveChoiceNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'exclusive-choice';
  /**
   * @minItems 1
   * @maxItems 16
   */
  branches: [
    {
      /**
       * Stable semantic identity. Never reused for a different meaning within one model lineage.
       */
      id: string;
      when: Predicate;
    },
    ...{
      /**
       * Stable semantic identity. Never reused for a different meaning within one model lineage.
       */
      id: string;
      when: Predicate;
    }[]
  ];
}
/**
 * Typed comparison on a declared binding. No executable expression.
 */
export interface Predicate {
  /**
   * Typed binding or column name.
   */
  binding: string;
  op: 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge';
  value: LiteralValue;
}
export interface ParallelNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'parallel';
  /**
   * @minItems 2
   * @maxItems 8
   *
   * Items: Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  branches: [string, string, ...string[]];
  maxConcurrency: number;
}
export interface EventWaitNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'event-wait';
  event: VersionRef;
  /**
   * Typed binding or column name.
   */
  correlationBinding: string;
  deadline: DeadlinePolicy;
}
export interface TimerNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'timer';
  deadline: DeadlinePolicy;
}
export interface RepeatNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'repeat';
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  body: string;
  maxIterations: number;
  exitWhen: Predicate;
  deadline: DeadlinePolicy;
}
export interface SubflowNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'subflow';
  model: {
    /**
     * Stable semantic identity. Never reused for a different meaning within one model lineage.
     */
    modelId: string;
    /**
     * Exact pinned version. Ranges, tags and latest are rejected.
     */
    release: string;
    semanticHash: string;
  };
  inputs: Bindings;
  ownership: 'child-workflow' | 'inline';
}
export interface ErrorScopeNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'error-scope';
  contains: NodeIdList;
  /**
   * @minItems 1
   */
  handles: [
    'validation' | 'denied' | 'transient' | 'unknown-effect' | 'permanent' | 'cancelled',
    ...('validation' | 'denied' | 'transient' | 'unknown-effect' | 'permanent' | 'cancelled')[]
  ];
}
export interface CompensationScopeNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'compensation-scope';
  operation: VersionRef;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  compensates: string;
  inputs: Bindings;
}
export interface JoinNode {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  kind: 'join';
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  parallel: string;
}
export interface RouteEdge {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  from: string;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  to: string;
  kind:
    | 'next'
    | 'result'
    | 'default'
    | 'parallel-branch'
    | 'event'
    | 'timeout'
    | 'late'
    | 'expiry'
    | 'error'
    | 'unknown'
    | 'cancel'
    | 'compensate'
    | 'exhausted';
}
export interface BranchEdge {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  from: string;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  to: string;
  kind: 'branch';
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  branch: string;
}
export interface OutcomeEdge {
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  id: string;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  from: string;
  /**
   * Stable semantic identity. Never reused for a different meaning within one model lineage.
   */
  to: string;
  kind: 'outcome';
  outcome: 'permit' | 'deny' | 'unknown' | 'conflict' | 'error' | 'require-evidence' | 'hold';
}
