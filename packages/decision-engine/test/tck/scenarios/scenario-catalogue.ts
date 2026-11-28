// PC01-PC16: the 16 minimum policy evaluation cases of
// .scratch/backend-discovery/research/decision-readiness.md ("Minimum policy evaluation cases for later
// specs"), in source order, with the local names PC01-PC16 (SP05-08). Titles and required outcomes are
// quoted verbatim. Models are explicitly SYNTHETIC reviewed bundles: they exercise the decision engine's
// part of each case (typed facts, rule selection, dispositions, retained reasons and trace); legal
// content, reservations, provider reconciliation and notifications belong to the owning domain issues
// named in `domainScope`.
import { localDateAt } from '@moabualruz/rice-flow-decision-engine';
import { bind, input, lit, model, type ScenarioLiteral, table, test } from './scenario-fixtures.js';

export { bind, input, lit, model, table, test } from './scenario-fixtures.js';

export interface CanonicalPolicyScenario {
  readonly id: string;
  readonly decision: string;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly expect: {
    readonly outcome?: string;
    readonly status?: string;
    readonly selectedRule?: string;
    readonly value?: Readonly<Record<string, unknown>>;
    readonly trace?: readonly string[];
    readonly diagnostic?: string;
  };
}
export interface CanonicalPolicyCase {
  readonly id: string;
  readonly title: string;
  readonly required: string;
  readonly domainScope: string;
  readonly model?: ReturnType<typeof model>;
  readonly scenarios?: readonly CanonicalPolicyScenario[];
  readonly concurrent?: readonly CanonicalPolicyScenario[];
  readonly restore?: { readonly original: ReturnType<typeof model>; readonly changed: ReturnType<typeof model>; readonly restored: ReturnType<typeof model> };
}
const e = lit.enum;
const outcome = (value: string, reason: string, extra: Readonly<Record<string, ScenarioLiteral>> = {}) => ({ outcome: e(value), reason: e(reason), ...extra });

const PROVINCES = ['ab', 'bc', 'mb', 'nb', 'nl', 'ns', 'nt', 'nu', 'on', 'pe', 'qc', 'sk', 'yt'];

// PC03: applicable rule set by delivery province, consumed as data by the quote check (dmn.drg.acyclic),
// which compares it with the quote's recorded set by fact equality (feel.test.equality).
const RULE_SETS = ['qc-set', 'ab-bc-set', 'federal-set'];
const pc03 = model('pc03-province-requote', {
  inputs: [input('deliveryProvince', 'enum', { values: PROVINCES }), input('quoteRuleSet', 'enum', { values: RULE_SETS })],
  decisions: [
    table('applicable-rule-set', {
      inputs: ['deliveryProvince'],
      outputs: [['rule-set', 'enum', RULE_SETS]],
      rules: [
        ['qc-rules', { deliveryProvince: test.eq(e('qc')) }, { 'rule-set': e('qc-set') }],
        ['ab-bc-rules', { deliveryProvince: test.in(e('ab'), e('bc')) }, { 'rule-set': e('ab-bc-set') }],
        ['federal-rules', { deliveryProvince: test.notIn(e('qc'), e('ab'), e('bc')) }, { 'rule-set': e('federal-set') }],
      ],
    }),
    table('quote-validity', {
      inputs: [bind('applicableSet', 'applicable-rule-set', 'rule-set')],
      requires: ['applicable-rule-set'],
      outputs: [
        ['outcome', 'enum'],
        ['reason', 'enum'],
        ['quoted-under', 'enum', RULE_SETS],
      ],
      rules: [
        ['quote-still-valid', { applicableSet: test.eq(lit.fact('quoteRuleSet')) }, outcome('permit', 'quote-rules-unchanged', { 'quoted-under': lit.fact('quoteRuleSet') })],
        ['quote-invalidated', { applicableSet: test.ne(lit.fact('quoteRuleSet')) }, outcome('deny', 'recompute-and-requote', { 'quoted-under': lit.fact('quoteRuleSet') })],
      ],
    }),
  ],
});

// PC07: the current manifest revision must equal the screened revision (fact equality operand).
const pc07 = model('pc07-screening-applicability', {
  inputs: [input('currentManifestRevision', 'integer'), input('screenedManifestRevision', 'integer'), input('sealIntact', 'boolean')],
  decisions: [
    table('screening-applicability', {
      inputs: ['currentManifestRevision', 'sealIntact'],
      outputs: [
        ['outcome', 'enum'],
        ['reason', 'enum'],
      ],
      rules: [
        [
          'screening-applies',
          { currentManifestRevision: test.eq(lit.fact('screenedManifestRevision')), sealIntact: test.eq(lit.bool(true)) },
          outcome('permit', 'screening-applies'),
        ],
        ['manifest-changed', { currentManifestRevision: test.ne(lit.fact('screenedManifestRevision')) }, outcome('require-evidence', 'manifest-changed-authorized-recheck')],
        [
          'seal-changed',
          { currentManifestRevision: test.eq(lit.fact('screenedManifestRevision')), sealIntact: test.eq(lit.bool(false)) },
          outcome('require-evidence', 'seal-changed-authorized-recheck'),
        ],
      ],
    }),
  ],
});

// PC13: the reviewed custody cutoff is an instant constant written with a local offset; handovers arrive
// with other offsets and compare in UTC (feel.test.order, feel.literal.temporal).
const pc13 = model('pc13-reroute-cutoff', {
  inputs: [input('handoverAt', 'instant'), input('priceAcceptable', 'boolean'), input('destinationAcceptable', 'boolean')],
  decisions: [
    table('reroute-feasibility', {
      inputs: ['handoverAt', 'priceAcceptable', 'destinationAcceptable'],
      outputs: [
        ['outcome', 'enum'],
        ['reason', 'enum'],
        ['cutoff', 'instant'],
      ],
      rules: [
        [
          'feasible',
          { handoverAt: test.lt(lit.instant('2026-11-01T01:00:00-04:00')), priceAcceptable: test.eq(lit.bool(true)), destinationAcceptable: test.eq(lit.bool(true)) },
          outcome('permit', 'safe-handover-before-cutoff', { cutoff: lit.instant('2026-11-01T01:00:00-04:00') }),
        ],
        [
          'after-cutoff',
          { handoverAt: test.ge(lit.instant('2026-11-01T01:00:00-04:00')) },
          outcome('deny', 'no-safe-custody-transfer-before-cutoff', { cutoff: lit.instant('2026-11-01T01:00:00-04:00') }),
        ],
        [
          'price',
          { handoverAt: test.lt(lit.instant('2026-11-01T01:00:00-04:00')), priceAcceptable: test.eq(lit.bool(false)) },
          outcome('deny', 'price-not-acceptable', { cutoff: lit.instant('2026-11-01T01:00:00-04:00') }),
        ],
        [
          'destination',
          { handoverAt: test.lt(lit.instant('2026-11-01T01:00:00-04:00')), priceAcceptable: test.eq(lit.bool(true)), destinationAcceptable: test.eq(lit.bool(false)) },
          outcome('deny', 'destination-not-acceptable', { cutoff: lit.instant('2026-11-01T01:00:00-04:00') }),
        ],
      ],
    }),
  ],
});

const pc11Model = (cap: number, revision: number) =>
  model('pc11-autonomy-cap', {
    revision,
    inputs: [input('grantCurrent', 'boolean'), input('price', 'money-exact-decimal')],
    decisions: [
      table('autonomous-spend', {
        inputs: ['grantCurrent', 'price'],
        outputs: [
          ['outcome', 'enum'],
          ['reason', 'enum'],
        ],
        rules: [
          ['expired-grant', { grantCurrent: test.eq(lit.bool(false)) }, outcome('deny', 'grant-expired')],
          ['within-cap', { grantCurrent: test.eq(lit.bool(true)), price: test.le(lit.money('CAD', cap)) }, outcome('permit', 'within-configured-cap')],
          ['over-cap', { grantCurrent: test.eq(lit.bool(true)), price: test.gt(lit.money('CAD', cap)) }, outcome('deny', 'over-configured-cap')],
        ],
      }),
    ],
  });

export const POLICY_CASES: readonly CanonicalPolicyCase[] = [
  {
    id: 'PC01',
    title: 'Same category permitted by platform but prohibited by carrier',
    required: 'Deny that assignment with both applicable sources retained',
    domainScope: 'Source applicability and composition: PR09/PR18. Evaluation of the composed rule: PR17.',
    model: model('pc01-category-sources', {
      inputs: [input('platformCategory', 'enum', { values: ['permitted', 'prohibited'] }), input('carrierCategory', 'enum', { values: ['permitted', 'prohibited'] })],
      decisions: [
        table('assignment-category', {
          inputs: ['platformCategory', 'carrierCategory'],
          outputs: [
            ['outcome', 'enum'],
            ['reason', 'enum'],
            ['platform-source', 'enum'],
            ['carrier-source', 'enum'],
          ],
          rules: [
            [
              'both-permit',
              { platformCategory: test.eq(e('permitted')), carrierCategory: test.eq(e('permitted')) },
              outcome('permit', 'all-sources-permit', { 'platform-source': e('platform-catalog-v1'), 'carrier-source': e('carrier-dg-v3') }),
            ],
            [
              'carrier-prohibits',
              { platformCategory: test.eq(e('permitted')), carrierCategory: test.eq(e('prohibited')) },
              outcome('deny', 'carrier-prohibits', { 'platform-source': e('platform-catalog-v1'), 'carrier-source': e('carrier-dg-v3') }),
            ],
            [
              'platform-prohibits',
              { platformCategory: test.eq(e('prohibited')), carrierCategory: test.eq(e('permitted')) },
              outcome('deny', 'platform-prohibits', { 'platform-source': e('platform-catalog-v1'), 'carrier-source': e('carrier-dg-v3') }),
            ],
            [
              'both-prohibit',
              { platformCategory: test.eq(e('prohibited')), carrierCategory: test.eq(e('prohibited')) },
              outcome('deny', 'platform-and-carrier-prohibit', { 'platform-source': e('platform-catalog-v1'), 'carrier-source': e('carrier-dg-v3') }),
            ],
          ],
        }),
      ],
    }),
    scenarios: [
      {
        id: 'carrier-prohibits',
        decision: 'assignment-category',
        facts: { platformCategory: 'permitted', carrierCategory: 'prohibited' },
        expect: {
          outcome: 'deny',
          selectedRule: 'carrier-prohibits',
          value: { outcome: 'deny', reason: 'carrier-prohibits', 'platform-source': 'platform-catalog-v1', 'carrier-source': 'carrier-dg-v3' },
        },
      },
      { id: 'carrier-unknown', decision: 'assignment-category', facts: { platformCategory: 'permitted' }, expect: { outcome: 'hold', status: 'unknown' } },
      {
        id: 'both-permit',
        decision: 'assignment-category',
        facts: { platformCategory: 'permitted', carrierCategory: 'permitted' },
        expect: { outcome: 'permit', selectedRule: 'both-permit' },
      },
    ],
  },
  {
    id: 'PC02',
    title: 'Domestic flight not accepted by selected operating partner',
    required: 'No live commitment; propose only an approved alternative',
    domainScope: 'Alternative search and partner roster: PR12/PR48.',
    model: model('pc02-partner-acceptance', {
      inputs: [input('partnerAcceptsFlight', 'boolean'), input('approvedAlternativeAvailable', 'boolean')],
      decisions: [
        table('flight-commitment', {
          inputs: ['partnerAcceptsFlight', 'approvedAlternativeAvailable'],
          outputs: [
            ['outcome', 'enum'],
            ['reason', 'enum'],
          ],
          rules: [
            ['accepted', { partnerAcceptsFlight: test.eq(lit.bool(true)) }, outcome('permit', 'partner-accepts-flight')],
            [
              'propose-alternative',
              { partnerAcceptsFlight: test.eq(lit.bool(false)), approvedAlternativeAvailable: test.eq(lit.bool(true)) },
              outcome('deny', 'propose-approved-alternative-only'),
            ],
            [
              'no-alternative',
              { partnerAcceptsFlight: test.eq(lit.bool(false)), approvedAlternativeAvailable: test.eq(lit.bool(false)) },
              outcome('deny', 'no-approved-alternative'),
            ],
          ],
        }),
      ],
    }),
    scenarios: [
      {
        id: 'not-accepted-alternative',
        decision: 'flight-commitment',
        facts: { partnerAcceptsFlight: false, approvedAlternativeAvailable: true },
        expect: { outcome: 'deny', value: { outcome: 'deny', reason: 'propose-approved-alternative-only' } },
      },
      {
        id: 'not-accepted-no-alternative',
        decision: 'flight-commitment',
        facts: { partnerAcceptsFlight: false, approvedAlternativeAvailable: false },
        expect: { outcome: 'deny', selectedRule: 'no-alternative' },
      },
      { id: 'accepted', decision: 'flight-commitment', facts: { partnerAcceptsFlight: true, approvedAlternativeAvailable: false }, expect: { outcome: 'permit' } },
    ],
  },
  {
    id: 'PC03',
    title: 'Province changes after delivery address edit',
    required: 'Recompute applicable privacy/tax/operational rules and invalidate affected quotes',
    domainScope: 'Quote invalidation records and recomputed tax: PR09/PR47.',
    model: pc03,
    scenarios: [
      {
        id: 'edit-on-to-qc',
        decision: 'quote-validity',
        facts: { deliveryProvince: 'qc', quoteRuleSet: 'federal-set' },
        expect: {
          outcome: 'deny',
          selectedRule: 'quote-invalidated',
          value: { outcome: 'deny', reason: 'recompute-and-requote', 'quoted-under': 'federal-set' },
          trace: ['applicable-rule-set', 'quote-validity'],
        },
      },
      {
        id: 'recomputed-set',
        decision: 'applicable-rule-set',
        facts: { deliveryProvince: 'qc', quoteRuleSet: 'federal-set' },
        expect: { status: 'decided', value: { 'rule-set': 'qc-set' } },
      },
      {
        id: 'unchanged-province',
        decision: 'quote-validity',
        facts: { deliveryProvince: 'on', quoteRuleSet: 'federal-set' },
        expect: { outcome: 'permit', selectedRule: 'quote-still-valid' },
      },
      {
        id: 'province-unknown-blocks-quote',
        decision: 'quote-validity',
        facts: { quoteRuleSet: 'federal-set' },
        expect: { outcome: 'hold', status: 'blocked', trace: ['applicable-rule-set', 'quote-validity'] },
      },
      {
        id: 'province-outside-set',
        decision: 'quote-validity',
        facts: { deliveryProvince: 'zz', quoteRuleSet: 'federal-set' },
        expect: { outcome: 'error', diagnostic: 'fact.not-allowed' },
      },
    ],
  },
  {
    id: 'PC04',
    title: 'Rule effective date falls between quote and acceptance',
    required: 'Revalidate at acceptance; preserve old quote evidence and explain changed terms',
    domainScope: 'Quote evidence storage: PR09/PR18. Local date from the recorded decision instant in the release zone: localDateAt (registered calculation).',
    model: model('pc04-effective-terms', {
      inputs: [input('evaluationDate', 'local-date')],
      decisions: [
        table('effective-terms', {
          inputs: ['evaluationDate'],
          outputs: [
            ['outcome', 'enum'],
            ['rule-version', 'enum'],
            ['terms', 'enum'],
          ],
          rules: [
            [
              'terms-v1',
              { evaluationDate: test.between(lit.date('2026-01-01'), lit.date('2026-10-31')) },
              { outcome: e('permit'), 'rule-version': e('v1'), terms: e('terms-2026-a') },
            ],
            ['terms-v2', { evaluationDate: test.ge(lit.date('2026-11-01')) }, { outcome: e('permit'), 'rule-version': e('v2'), terms: e('terms-2026-b') }],
          ],
        }),
      ],
    }),
    scenarios: [
      {
        id: 'quote-time',
        decision: 'effective-terms',
        facts: { evaluationDate: localDateAt('2026-10-30T15:00:00Z', 'America/Toronto') },
        expect: { outcome: 'permit', selectedRule: 'terms-v1', value: { outcome: 'permit', 'rule-version': 'v1', terms: 'terms-2026-a' } },
      },
      {
        id: 'acceptance-time',
        decision: 'effective-terms',
        facts: { evaluationDate: localDateAt('2026-11-02T15:00:00Z', 'America/Toronto') },
        expect: { outcome: 'permit', selectedRule: 'terms-v2', value: { outcome: 'permit', 'rule-version': 'v2', terms: 'terms-2026-b' } },
      },
      {
        id: 'instant-local-boundary-toronto',
        decision: 'effective-terms',
        facts: { evaluationDate: localDateAt('2026-11-01T03:30:00Z', 'America/Toronto') },
        expect: { selectedRule: 'terms-v1' },
      },
      {
        id: 'instant-local-boundary-utc',
        decision: 'effective-terms',
        facts: { evaluationDate: localDateAt('2026-11-01T03:30:00Z', 'UTC') },
        expect: { selectedRule: 'terms-v2' },
      },
      { id: 'before-any-version', decision: 'effective-terms', facts: { evaluationDate: '2025-12-31' }, expect: { outcome: 'hold', status: 'no-match' } },
    ],
  },
  {
    id: 'PC05',
    title: 'Review date expires or source conflicts',
    required: 'Hold affected irreversible action and route interpretation to authorized owner',
    domainScope: 'Review freshness facts and owner routing tasks: PR18.',
    model: model('pc05-source-review', {
      inputs: [input('sourceConflict', 'boolean'), input('reviewCurrent', 'boolean')],
      decisions: [
        table('irreversible-action', {
          hit: 'FIRST',
          inputs: ['sourceConflict', 'reviewCurrent'],
          outputs: [
            ['outcome', 'enum'],
            ['reason', 'enum'],
          ],
          rules: [
            ['conflict', { sourceConflict: test.eq(lit.bool(true)) }, outcome('hold', 'source-conflict-route-to-owner')],
            ['expired', { reviewCurrent: test.eq(lit.bool(false)) }, outcome('hold', 'review-expired-route-to-owner')],
            ['current', {}, outcome('permit', 'reviewed-and-current')],
          ],
        }),
      ],
    }),
    scenarios: [
      { id: 'review-expired', decision: 'irreversible-action', facts: { sourceConflict: false, reviewCurrent: false }, expect: { outcome: 'hold', selectedRule: 'expired' } },
      { id: 'source-conflict', decision: 'irreversible-action', facts: { sourceConflict: true, reviewCurrent: true }, expect: { outcome: 'hold', selectedRule: 'conflict' } },
      { id: 'both-first-row-order', decision: 'irreversible-action', facts: { sourceConflict: true, reviewCurrent: false }, expect: { outcome: 'hold', selectedRule: 'conflict' } },
      { id: 'review-unknown', decision: 'irreversible-action', facts: { sourceConflict: false }, expect: { outcome: 'hold', status: 'unknown' } },
      { id: 'current', decision: 'irreversible-action', facts: { sourceConflict: false, reviewCurrent: true }, expect: { outcome: 'permit' } },
    ],
  },
  {
    id: 'PC06',
    title: 'Narrow lawful exemption applies',
    required: 'Evaluate the documented exemption; retain its scope/evidence and other independent constraints',
    domainScope: 'Exemption sources and evidence records: PR09/PR14.',
    model: model('pc06-exemption', {
      inputs: [
        input('baseProhibited', 'boolean'),
        input('exemption', 'enum', { values: ['none', 'medical-sample'] }),
        input('exemptionEvidence', 'boolean'),
        input('carrierConstraintMet', 'boolean'),
      ],
      decisions: [
        table('exemption-check', {
          inputs: ['baseProhibited', 'exemption', 'exemptionEvidence', 'carrierConstraintMet'],
          outputs: [
            ['outcome', 'enum'],
            ['reason', 'enum'],
            ['scope', 'enum'],
          ],
          rules: [
            [
              'no-prohibition',
              { baseProhibited: test.eq(lit.bool(false)), carrierConstraintMet: test.eq(lit.bool(true)) },
              outcome('permit', 'no-prohibition', { scope: e('none') }),
            ],
            [
              'no-prohibition-carrier',
              { baseProhibited: test.eq(lit.bool(false)), carrierConstraintMet: test.eq(lit.bool(false)) },
              outcome('deny', 'carrier-constraint', { scope: e('none') }),
            ],
            [
              'exemption-applies',
              {
                baseProhibited: test.eq(lit.bool(true)),
                exemption: test.eq(e('medical-sample')),
                exemptionEvidence: test.eq(lit.bool(true)),
                carrierConstraintMet: test.eq(lit.bool(true)),
              },
              outcome('permit', 'documented-exemption', { scope: e('medical-sample') }),
            ],
            [
              'exemption-carrier',
              {
                baseProhibited: test.eq(lit.bool(true)),
                exemption: test.eq(e('medical-sample')),
                exemptionEvidence: test.eq(lit.bool(true)),
                carrierConstraintMet: test.eq(lit.bool(false)),
              },
              outcome('deny', 'carrier-constraint', { scope: e('medical-sample') }),
            ],
            [
              'exemption-evidence',
              { baseProhibited: test.eq(lit.bool(true)), exemption: test.eq(e('medical-sample')), exemptionEvidence: test.eq(lit.bool(false)) },
              outcome('require-evidence', 'exemption-evidence-missing', { scope: e('medical-sample') }),
            ],
            ['prohibited', { baseProhibited: test.eq(lit.bool(true)), exemption: test.ne(e('medical-sample')) }, outcome('deny', 'prohibited-no-exemption', { scope: e('none') })],
          ],
        }),
      ],
    }),
    scenarios: [
      {
        id: 'exemption-applies',
        decision: 'exemption-check',
        facts: { baseProhibited: true, exemption: 'medical-sample', exemptionEvidence: true, carrierConstraintMet: true },
        expect: { outcome: 'permit', value: { outcome: 'permit', reason: 'documented-exemption', scope: 'medical-sample' } },
      },
      {
        id: 'independent-carrier-constraint',
        decision: 'exemption-check',
        facts: { baseProhibited: true, exemption: 'medical-sample', exemptionEvidence: true, carrierConstraintMet: false },
        expect: { outcome: 'deny', selectedRule: 'exemption-carrier' },
      },
      {
        id: 'evidence-missing',
        decision: 'exemption-check',
        facts: { baseProhibited: true, exemption: 'medical-sample', exemptionEvidence: false, carrierConstraintMet: true },
        expect: { outcome: 'require-evidence' },
      },
      {
        id: 'no-exemption',
        decision: 'exemption-check',
        facts: { baseProhibited: true, exemption: 'none', exemptionEvidence: false, carrierConstraintMet: true },
        expect: { outcome: 'deny', selectedRule: 'prohibited' },
      },
    ],
  },
  {
    id: 'PC07',
    title: 'Manifest or seal changes after physical screening',
    required: 'Invalidate affected screening applicability and follow authorized recheck path',
    domainScope: 'Screening records and recheck tasks: PR14.',
    model: pc07,
    scenarios: [
      {
        id: 'unchanged',
        decision: 'screening-applicability',
        facts: { currentManifestRevision: 3, screenedManifestRevision: 3, sealIntact: true },
        expect: { outcome: 'permit', selectedRule: 'screening-applies' },
      },
      {
        id: 'manifest-changed',
        decision: 'screening-applicability',
        facts: { currentManifestRevision: 4, screenedManifestRevision: 3, sealIntact: true },
        expect: { outcome: 'require-evidence', selectedRule: 'manifest-changed' },
      },
      {
        id: 'seal-changed',
        decision: 'screening-applicability',
        facts: { currentManifestRevision: 3, screenedManifestRevision: 3, sealIntact: false },
        expect: { outcome: 'require-evidence', selectedRule: 'seal-changed' },
      },
    ],
  },
  {
    id: 'PC08',
    title: 'AI suggests cheaper traveler outside consent or eligibility',
    required: 'Reject proposed commitment, retain suggestion and unmet conditions',
    domainScope: 'Suggestion records and grant scope facts: PR19.',
    model: model('pc08-suggestion', {
      inputs: [input('travelerEligible', 'boolean'), input('withinConsentScope', 'boolean'), input('suggestedPrice', 'money-exact-decimal'), input('suggestedTraveler', 'string')],
      decisions: [
        table('suggested-commitment', {
          hit: 'FIRST',
          inputs: ['travelerEligible', 'withinConsentScope', 'suggestedPrice'],
          outputs: [
            ['outcome', 'enum'],
            ['unmet-condition', 'enum'],
            ['suggestion', 'string'],
            ['suggested-price', 'money-exact-decimal'],
          ],
          rules: [
            [
              'ineligible',
              { travelerEligible: test.eq(lit.bool(false)) },
              { outcome: e('deny'), 'unmet-condition': e('traveler-eligibility'), suggestion: lit.fact('suggestedTraveler'), 'suggested-price': lit.fact('suggestedPrice') },
            ],
            [
              'outside-consent',
              { withinConsentScope: test.eq(lit.bool(false)) },
              { outcome: e('deny'), 'unmet-condition': e('consent-scope'), suggestion: lit.fact('suggestedTraveler'), 'suggested-price': lit.fact('suggestedPrice') },
            ],
            [
              'over-cap',
              { suggestedPrice: test.gt(lit.money('CAD', 50000)) },
              { outcome: e('deny'), 'unmet-condition': e('autonomous-price-cap'), suggestion: lit.fact('suggestedTraveler'), 'suggested-price': lit.fact('suggestedPrice') },
            ],
            ['within-grant', {}, { outcome: e('permit'), 'unmet-condition': e('none'), suggestion: lit.fact('suggestedTraveler'), 'suggested-price': lit.fact('suggestedPrice') }],
          ],
        }),
      ],
    }),
    scenarios: [
      {
        id: 'cheaper-but-ineligible',
        decision: 'suggested-commitment',
        facts: { travelerEligible: false, withinConsentScope: true, suggestedPrice: { amount: '300.00', currency: 'CAD' }, suggestedTraveler: 'traveler-42' },
        expect: {
          outcome: 'deny',
          value: { outcome: 'deny', 'unmet-condition': 'traveler-eligibility', suggestion: 'traveler-42', 'suggested-price': { currency: 'CAD', minorUnits: 30000 } },
        },
      },
      {
        id: 'outside-consent',
        decision: 'suggested-commitment',
        facts: { travelerEligible: true, withinConsentScope: false, suggestedPrice: { amount: '300.00', currency: 'CAD' }, suggestedTraveler: 'traveler-42' },
        expect: { outcome: 'deny', selectedRule: 'outside-consent' },
      },
      {
        id: 'cap-boundary-over',
        decision: 'suggested-commitment',
        facts: { travelerEligible: true, withinConsentScope: true, suggestedPrice: { amount: '500.01', currency: 'CAD' }, suggestedTraveler: 'traveler-42' },
        expect: { outcome: 'deny', selectedRule: 'over-cap' },
      },
      {
        id: 'cap-boundary-equal',
        decision: 'suggested-commitment',
        facts: { travelerEligible: true, withinConsentScope: true, suggestedPrice: { amount: '500.00', currency: 'CAD' }, suggestedTraveler: 'traveler-42' },
        expect: { outcome: 'permit', selectedRule: 'within-grant' },
      },
    ],
  },
  {
    id: 'PC09',
    title: 'Two plans race for capacity or budget',
    required: 'One commits within authoritative reservations; loser replans without double effects',
    domainScope: 'Atomic reservation and commit: PR19. PR17 proves concurrent pure evaluation with no shared state.',
    model: model('pc09-plan-commit', {
      inputs: [input('reservationHeld', 'boolean'), input('planCost', 'money-exact-decimal')],
      decisions: [
        table('commit-plan', {
          inputs: ['reservationHeld', 'planCost'],
          outputs: [
            ['outcome', 'enum'],
            ['reason', 'enum'],
          ],
          rules: [
            ['commit', { reservationHeld: test.eq(lit.bool(true)), planCost: test.le(lit.money('CAD', 100000)) }, outcome('permit', 'commit-within-reservation')],
            ['over-budget', { reservationHeld: test.eq(lit.bool(true)), planCost: test.gt(lit.money('CAD', 100000)) }, outcome('deny', 'replan-over-budget')],
            ['replan', { reservationHeld: test.eq(lit.bool(false)) }, outcome('deny', 'replan-capacity-taken')],
          ],
        }),
      ],
    }),
    concurrent: [
      {
        id: 'winner',
        decision: 'commit-plan',
        facts: { reservationHeld: true, planCost: { amount: '640.00', currency: 'CAD' } },
        expect: { outcome: 'permit', selectedRule: 'commit' },
      },
      {
        id: 'loser',
        decision: 'commit-plan',
        facts: { reservationHeld: false, planCost: { amount: '610.00', currency: 'CAD' } },
        expect: { outcome: 'deny', selectedRule: 'replan' },
      },
    ],
  },
  {
    id: 'PC10',
    title: 'Consent revoked while provider request is in flight',
    required: 'Reconcile actual provider result; stop new actions and compensate where permitted',
    domainScope: 'Provider reconciliation and compensation execution: PR19/PR21.',
    model: model('pc10-revocation', {
      inputs: [
        input('grantStatus', 'enum', { values: ['active', 'revoked'] }),
        input('actionKind', 'enum', { values: ['new-commitment', 'reconcile', 'compensation'] }),
        input('providerResult', 'enum', { values: ['confirmed', 'failed', 'unknown'] }),
      ],
      decisions: [
        table('post-revocation-action', {
          inputs: ['grantStatus', 'actionKind', 'providerResult'],
          outputs: [
            ['outcome', 'enum'],
            ['reason', 'enum'],
          ],
          rules: [
            ['active', { grantStatus: test.eq(e('active')) }, outcome('permit', 'grant-active')],
            ['stop-new', { grantStatus: test.eq(e('revoked')), actionKind: test.eq(e('new-commitment')) }, outcome('deny', 'grant-revoked-stop-new-actions')],
            [
              'reconcile-first',
              { grantStatus: test.eq(e('revoked')), actionKind: test.in(e('reconcile'), e('compensation')), providerResult: test.eq(e('unknown')) },
              outcome('hold', 'reconcile-actual-provider-result'),
            ],
            [
              'record-result',
              { grantStatus: test.eq(e('revoked')), actionKind: test.eq(e('reconcile')), providerResult: test.in(e('confirmed'), e('failed')) },
              outcome('permit', 'record-reconciled-result'),
            ],
            [
              'compensate',
              { grantStatus: test.eq(e('revoked')), actionKind: test.eq(e('compensation')), providerResult: test.eq(e('confirmed')) },
              outcome('permit', 'compensate-where-permitted'),
            ],
            [
              'nothing-to-compensate',
              { grantStatus: test.eq(e('revoked')), actionKind: test.eq(e('compensation')), providerResult: test.eq(e('failed')) },
              outcome('deny', 'no-effect-to-compensate'),
            ],
          ],
        }),
      ],
    }),
    scenarios: [
      {
        id: 'new-after-revocation',
        decision: 'post-revocation-action',
        facts: { grantStatus: 'revoked', actionKind: 'new-commitment', providerResult: 'unknown' },
        expect: { outcome: 'deny', selectedRule: 'stop-new' },
      },
      {
        id: 'in-flight-unknown',
        decision: 'post-revocation-action',
        facts: { grantStatus: 'revoked', actionKind: 'reconcile', providerResult: 'unknown' },
        expect: { outcome: 'hold', selectedRule: 'reconcile-first' },
      },
      {
        id: 'compensate-confirmed',
        decision: 'post-revocation-action',
        facts: { grantStatus: 'revoked', actionKind: 'compensation', providerResult: 'confirmed' },
        expect: { outcome: 'permit', selectedRule: 'compensate' },
      },
    ],
  },
  {
    id: 'PC11',
    title: 'Restore previous configuration',
    required: 'New attributable activation; no historical rewrite or resurrection of expired authority',
    domainScope: 'Activation records and attribution: PR18. PR17 proves immutable, hash-bound release identity.',
    restore: { original: pc11Model(50000, 1), changed: pc11Model(30000, 2), restored: pc11Model(50000, 1) },
  },
  {
    id: 'PC12',
    title: 'Domestic flight diverts internationally',
    required: 'Incident hold and authority-led carrier/customs handling; no silent normal cross-border flow',
    domainScope: 'Incident creation and authority handling: PR13/PR20.',
    model: model('pc12-diversion', {
      inputs: [input('plannedDomestic', 'boolean'), input('arrivalCountry', 'enum', { values: ['ca', 'us', 'mx', 'other'] })],
      decisions: [
        table('arrival-handling', {
          inputs: ['plannedDomestic', 'arrivalCountry'],
          outputs: [
            ['outcome', 'enum'],
            ['reason', 'enum'],
          ],
          rules: [
            ['domestic-arrival', { plannedDomestic: test.eq(lit.bool(true)), arrivalCountry: test.in(e('ca')) }, outcome('permit', 'normal-domestic-flow')],
            ['diverted', { plannedDomestic: test.eq(lit.bool(true)), arrivalCountry: test.notIn(e('ca')) }, outcome('hold', 'incident-authority-led-handling')],
            ['cross-border-plan', { plannedDomestic: test.eq(lit.bool(false)) }, outcome('deny', 'cross-border-outside-profile')],
          ],
        }),
      ],
    }),
    scenarios: [
      { id: 'diverted-to-us', decision: 'arrival-handling', facts: { plannedDomestic: true, arrivalCountry: 'us' }, expect: { outcome: 'hold', selectedRule: 'diverted' } },
      { id: 'normal', decision: 'arrival-handling', facts: { plannedDomestic: true, arrivalCountry: 'ca' }, expect: { outcome: 'permit' } },
      { id: 'arrival-unknown', decision: 'arrival-handling', facts: { plannedDomestic: true }, expect: { outcome: 'hold', status: 'unknown' } },
      {
        id: 'arrival-outside-declared-set',
        decision: 'arrival-handling',
        facts: { plannedDomestic: true, arrivalCountry: 'fr' },
        expect: { outcome: 'error', diagnostic: 'fact.not-allowed' },
      },
    ],
  },
  {
    id: 'PC13',
    title: 'Courier route lacks safe custody transfer before cutoff',
    required: 'Reject infeasible reroute even if its price and destination are acceptable',
    domainScope: 'Route feasibility facts: PR13/PR20.',
    model: pc13,
    scenarios: [
      {
        id: 'late-across-offsets',
        decision: 'reroute-feasibility',
        facts: { handoverAt: '2026-11-01T05:30:00Z', priceAcceptable: true, destinationAcceptable: true },
        expect: { outcome: 'deny', selectedRule: 'after-cutoff', value: { outcome: 'deny', reason: 'no-safe-custody-transfer-before-cutoff', cutoff: '2026-11-01T05:00:00.000Z' } },
      },
      {
        id: 'in-time-across-offsets',
        decision: 'reroute-feasibility',
        facts: { handoverAt: '2026-11-01T13:30:00+09:00', priceAcceptable: true, destinationAcceptable: true },
        expect: { outcome: 'permit', selectedRule: 'feasible' },
      },
      {
        id: 'exactly-at-cutoff',
        decision: 'reroute-feasibility',
        facts: { handoverAt: '2026-11-01T05:00:00Z', priceAcceptable: true, destinationAcceptable: true },
        expect: { outcome: 'deny', selectedRule: 'after-cutoff' },
      },
      {
        id: 'late-even-if-price-unacceptable',
        decision: 'reroute-feasibility',
        facts: { handoverAt: '2026-11-01T02:00:00-04:00', priceAcceptable: false, destinationAcceptable: true },
        expect: { outcome: 'deny', selectedRule: 'after-cutoff' },
      },
    ],
  },
  {
    id: 'PC14',
    title: 'Money-provider freeze conflicts with delivery completion',
    required: 'Preserve delivered fact and financial hold independently; escalate payment obligation',
    domainScope: 'Ledger, freeze records and escalation: PR16/PR47.',
    model: model('pc14-freeze', {
      inputs: [input('deliveryConfirmed', 'boolean'), input('providerFreeze', 'boolean'), input('payoutAmount', 'money-exact-decimal')],
      decisions: [
        table('delivery-status', {
          inputs: ['deliveryConfirmed'],
          outputs: [
            ['outcome', 'enum'],
            ['reason', 'enum'],
          ],
          rules: [
            ['delivered', { deliveryConfirmed: test.eq(lit.bool(true)) }, outcome('permit', 'delivery-recorded')],
            ['not-delivered', { deliveryConfirmed: test.eq(lit.bool(false)) }, outcome('hold', 'delivery-pending')],
          ],
        }),
        table('payout-release', {
          inputs: ['providerFreeze', 'payoutAmount'],
          outputs: [
            ['outcome', 'enum'],
            ['reason', 'enum'],
            ['obligation', 'money-exact-decimal'],
          ],
          rules: [
            ['freeze', { providerFreeze: test.eq(lit.bool(true)) }, outcome('hold', 'provider-freeze-escalate-obligation', { obligation: lit.fact('payoutAmount') })],
            [
              'release',
              { providerFreeze: test.eq(lit.bool(false)), payoutAmount: test.le(lit.money('CAD', 1000000)) },
              outcome('permit', 'release-payout', { obligation: lit.fact('payoutAmount') }),
            ],
            [
              'review',
              { providerFreeze: test.eq(lit.bool(false)), payoutAmount: test.gt(lit.money('CAD', 1000000)) },
              outcome('require-evidence', 'manual-payout-review', { obligation: lit.fact('payoutAmount') }),
            ],
          ],
        }),
      ],
    }),
    scenarios: [
      {
        id: 'delivered-independent',
        decision: 'delivery-status',
        facts: { deliveryConfirmed: true, providerFreeze: true, payoutAmount: { amount: '250.00', currency: 'CAD' } },
        expect: { outcome: 'permit', selectedRule: 'delivered' },
      },
      {
        id: 'payout-held',
        decision: 'payout-release',
        facts: { deliveryConfirmed: true, providerFreeze: true, payoutAmount: { amount: '250.00', currency: 'CAD' } },
        expect: { outcome: 'hold', value: { outcome: 'hold', reason: 'provider-freeze-escalate-obligation', obligation: { currency: 'CAD', minorUnits: 25000 } } },
      },
      {
        id: 'boundary-equal',
        decision: 'payout-release',
        facts: { deliveryConfirmed: true, providerFreeze: false, payoutAmount: { amount: '10000.00', currency: 'CAD' } },
        expect: { outcome: 'permit', selectedRule: 'release' },
      },
      {
        id: 'boundary-over',
        decision: 'payout-release',
        facts: { deliveryConfirmed: true, providerFreeze: false, payoutAmount: { amount: '10000.01', currency: 'CAD' } },
        expect: { outcome: 'require-evidence', selectedRule: 'review' },
      },
    ],
  },
  {
    id: 'PC15',
    title: 'Processing crosses provincial boundaries',
    required: 'Select applicable privacy obligations from processing context, not just user home province',
    domainScope: 'Counsel-reviewed applicability content: PR46. Synthetic regime labels only.',
    model: model('pc15-privacy-regime', {
      inputs: [
        input('userHomeProvince', 'enum', { values: PROVINCES }),
        input('processingProvince', 'enum', { values: PROVINCES }),
        input('dataDestinationProvince', 'enum', { values: PROVINCES }),
      ],
      decisions: [
        table('privacy-regime', {
          hit: 'FIRST',
          inputs: ['userHomeProvince', 'processingProvince', 'dataDestinationProvince'],
          outputs: [
            ['regime', 'enum'],
            ['basis', 'enum'],
          ],
          rules: [
            ['qc-processing', { processingProvince: test.eq(e('qc')) }, { regime: e('qc-private-sector'), basis: e('processing-location') }],
            ['qc-destination', { dataDestinationProvince: test.eq(e('qc')) }, { regime: e('qc-private-sector'), basis: e('data-destination') }],
            ['ab-bc-processing', { processingProvince: test.in(e('ab'), e('bc')) }, { regime: e('provincial-substantially-similar'), basis: e('processing-location') }],
            ['federal', {}, { regime: e('federal-private-sector'), basis: e('interprovincial-commercial-flow') }],
          ],
        }),
      ],
    }),
    scenarios: [
      {
        id: 'home-on-processing-qc',
        decision: 'privacy-regime',
        facts: { userHomeProvince: 'on', processingProvince: 'qc', dataDestinationProvince: 'on' },
        expect: { status: 'decided', value: { regime: 'qc-private-sector', basis: 'processing-location' } },
      },
      {
        id: 'home-qc-processing-on',
        decision: 'privacy-regime',
        facts: { userHomeProvince: 'qc', processingProvince: 'on', dataDestinationProvince: 'on' },
        expect: { status: 'decided', selectedRule: 'federal' },
      },
      {
        id: 'destination-qc',
        decision: 'privacy-regime',
        facts: { userHomeProvince: 'on', processingProvince: 'on', dataDestinationProvince: 'qc' },
        expect: { status: 'decided', selectedRule: 'qc-destination' },
      },
    ],
  },
  {
    id: 'PC16',
    title: 'Notification combines delivery alert and promotion',
    required: 'Reclassify against reviewed communication rules before sending',
    domainScope: 'Message classification records and sending: PR22.',
    model: model('pc16-message-class', {
      inputs: [input('containsPromotion', 'boolean'), input('caslConsent', 'enum', { values: ['express', 'implied', 'none'] })],
      decisions: [
        table('send-classification', {
          inputs: ['containsPromotion', 'caslConsent'],
          outputs: [
            ['outcome', 'enum'],
            ['classification', 'enum'],
          ],
          rules: [
            ['operational', { containsPromotion: test.eq(lit.bool(false)) }, { outcome: e('permit'), classification: e('operational') }],
            ['commercial-express', { containsPromotion: test.eq(lit.bool(true)), caslConsent: test.eq(e('express')) }, { outcome: e('permit'), classification: e('commercial') }],
            [
              'commercial-implied',
              { containsPromotion: test.eq(lit.bool(true)), caslConsent: test.eq(e('implied')) },
              { outcome: e('require-evidence'), classification: e('commercial') },
            ],
            ['commercial-none', { containsPromotion: test.eq(lit.bool(true)), caslConsent: test.eq(e('none')) }, { outcome: e('deny'), classification: e('commercial') }],
          ],
        }),
      ],
    }),
    scenarios: [
      {
        id: 'combined-no-consent',
        decision: 'send-classification',
        facts: { containsPromotion: true, caslConsent: 'none' },
        expect: { outcome: 'deny', value: { outcome: 'deny', classification: 'commercial' } },
      },
      {
        id: 'combined-express',
        decision: 'send-classification',
        facts: { containsPromotion: true, caslConsent: 'express' },
        expect: { outcome: 'permit', selectedRule: 'commercial-express' },
      },
      {
        id: 'operational-only',
        decision: 'send-classification',
        facts: { containsPromotion: false, caslConsent: 'none' },
        expect: { outcome: 'permit', selectedRule: 'operational' },
      },
      { id: 'consent-unknown', decision: 'send-classification', facts: { containsPromotion: true }, expect: { outcome: 'hold', status: 'unknown' } },
    ],
  },
];

/** The TCK sometimes asserts a selected row instead of repeating its outcome literal. Derive
 * the simulation expectation from that same declared row, never by running a substitute evaluator. */
export function policyScenarioExpected(policyCase: CanonicalPolicyCase, scenario: CanonicalPolicyScenario): string {
  if (scenario.expect.outcome !== undefined) return scenario.expect.outcome;
  if (typeof scenario.expect.value?.outcome === 'string') return scenario.expect.value.outcome;
  const candidate = policyCase.model ?? policyCase.restore?.original;
  const selected = candidate?.decisions.find((decision) => decision.id === scenario.decision)?.rules.find((rule) => rule.id === scenario.expect.selectedRule);
  const value = selected?.then.find((assignment) => assignment.output === 'outcome')?.value;
  return value?.type === 'enum' && typeof value.value === 'string' ? value.value : 'unknown';
}

/** PC11's corpus describes release restoration rather than rows. Derive its native observation
 * probes from those canonical caps; this grants no real consent or source authority. */
export function policyScenarioInputs(policyCase: CanonicalPolicyCase): readonly CanonicalPolicyScenario[] {
  if (!policyCase.restore) return policyCase.scenarios ?? policyCase.concurrent ?? [];
  const capOf = (candidate: ReturnType<typeof model>) => {
    const value = candidate.decisions[0]?.rules.find((rule) => rule.id === 'within-cap')?.when.find((column) => column.input === 'price')?.test.value?.value;
    if (
      !value ||
      typeof value !== 'object' ||
      !('currency' in value) ||
      !('minorUnits' in value) ||
      typeof value.currency !== 'string' ||
      !Number.isSafeInteger(value.minorUnits) ||
      Number(value.minorUnits) < 2
    )
      throw new Error('policy.restore-canonical-cap');
    return { currency: value.currency, minorUnits: Number(value.minorUnits) };
  };
  const original = capOf(policyCase.restore.original),
    changed = capOf(policyCase.restore.changed);
  if (original.currency !== changed.currency || original.minorUnits <= changed.minorUnits) throw new Error('policy.restore-canonical-change');
  const probeMinor = BigInt(changed.minorUnits) + (BigInt(original.minorUnits) - BigInt(changed.minorUnits)) / 2n;
  const money = (minor: bigint) => ({ amount: `${String(minor / 100n)}.${String(minor % 100n).padStart(2, '0')}`, currency: original.currency });
  return [
    { id: 'grant-current', decision: 'autonomous-spend', facts: { grantCurrent: true, price: money(1n) }, expect: { outcome: 'permit' } },
    { id: 'grant-ended', decision: 'autonomous-spend', facts: { grantCurrent: false, price: money(probeMinor) }, expect: { outcome: 'deny', selectedRule: 'expired-grant' } },
    { id: 'restore-probe', decision: 'autonomous-spend', facts: { grantCurrent: true, price: money(probeMinor) }, expect: {} },
  ];
}
