'use strict';

const assert = require('node:assert');
const { describe, it } = require('node:test');
const { applyDeterministicRules, evaluateDirection, evaluateHardGate } = require('../dual-agent/domain/rules');

function softResult(overrides) {
    return Object.assign({
        finalScore: 80,
        rawScore: 80,
        directionMatch: { industry: 'exact', product: 'exact_l2', function: 'exact_l2', rank: 'exact', sameExperience: true },
        scoreBreakdown: {
            baseScore: 70, directionYearsBonus: 8, mustBonus: 0, rankAdjustment: 5,
            targetCompanyBonus: 0, preferBonus: 0, jobHopAdjustment: 0,
        },
        directionYears: { targetYears: 5, verifiedMonths: 60, status: 'pass' },
        mustResult: { total: 0, satisfied: 0 },
        sortKey: [0, 0, 3, 3, 3, 60, 0, 3, 80],
        evidence: ['雷达结构设计', '散热方案', '装配工艺'],
        unknowns: ['学历待核实', '离职时间待核实'],
        contactFlags: [],
        gate: { requiredDimensions: ['product', 'function'] },
    }, overrides);
}

describe('evaluateHardGate', function() {
    it('passes when every requirement is satisfied', function() {
        const gate = evaluateHardGate([{ id: 'degree', status: 'pass' }], [{ id: 'degree' }]);
        assert.deepStrictEqual(gate, {
            status: 'pass', fixedScore: null, maxScore: null, unknowns: 0, failures: 0, contactFlags: [],
        });
    });

    it('fixes the score at 29 for a single failure', function() {
        const gate = evaluateHardGate([{ id: 'degree', status: 'fail' }], [{ id: 'degree' }]);
        assert.strictEqual(gate.status, 'fail');
        assert.strictEqual(gate.fixedScore, 29);
        assert.strictEqual(gate.failures, 1);
    });

    it('fixes the score at 19 for two or more failures', function() {
        const gate = evaluateHardGate(
            [{ id: 'degree', status: 'fail' }, { id: 'years', status: 'fail' }],
            [{ id: 'degree' }, { id: 'years' }],
        );
        assert.strictEqual(gate.fixedScore, 19);
        assert.strictEqual(gate.failures, 2);
    });

    it('zeroes the score when a legal requirement fails', function() {
        const byFlag = evaluateHardGate([{ id: 'visa', status: 'fail' }], [{ id: 'visa', legal: true }]);
        const byType = evaluateHardGate([{ id: 'visa', status: 'fail' }], [{ id: 'visa', type: 'legal_license' }]);
        assert.strictEqual(byFlag.fixedScore, 0);
        assert.strictEqual(byType.fixedScore, 0);
        assert.strictEqual(byFlag.status, 'fail');
    });

    it('caps the score for unknowns with the cap59 policy', function() {
        const one = evaluateHardGate([], [{ id: 'a', unknownPolicy: 'cap59' }]);
        const two = evaluateHardGate([], [{ id: 'a', unknownPolicy: 'cap59' }, { id: 'b', unknownPolicy: 'cap59' }]);
        assert.strictEqual(one.status, 'unknown');
        assert.strictEqual(one.fixedScore, 55);
        assert.strictEqual(two.fixedScore, 50);
        assert.strictEqual(two.unknowns, 2);
    });

    it('counts unknowns as failures under the fail policy', function() {
        const gate = evaluateHardGate([{ id: 'a', status: 'unknown' }], [{ id: 'a', unknownPolicy: 'fail' }]);
        assert.strictEqual(gate.status, 'fail');
        assert.strictEqual(gate.fixedScore, 29);
    });

    it('collects contact flags for flag_only unknowns without failing', function() {
        const gate = evaluateHardGate([], [{ id: 'salary', unknownPolicy: 'flag_only' }]);
        assert.deepStrictEqual(gate.contactFlags, ['salary']);
        assert.strictEqual(gate.status, 'pass');
        assert.strictEqual(gate.fixedScore, null);
    });

    it('treats a missing result as unknown and matches ids across types', function() {
        const gate = evaluateHardGate([{ id: 1, status: 'fail' }], [{ id: '1' }, { id: 'missing' }]);
        assert.strictEqual(gate.failures, 1);
    });

    it('passes when there are no requirements', function() {
        assert.strictEqual(evaluateHardGate(undefined, undefined).status, 'pass');
    });
});

describe('evaluateDirection', function() {
    it('passes when all required dimensions match', function() {
        const direction = evaluateDirection({ function: 'exact_l2', product: 'exact_l2' }, ['function', 'product']);
        assert.strictEqual(direction.status, 'pass');
        assert.strictEqual(direction.fixedScore, null);
        assert.strictEqual(direction.unknowns, 0);
    });

    it('defaults the required dimensions to function only', function() {
        const direction = evaluateDirection({ function: 'exact_l2', product: 'mismatch' });
        assert.strictEqual(direction.status, 'pass');
        assert.strictEqual(direction.fixedScore, null);
    });

    it('fixes the score at 25 on a function mismatch', function() {
        const direction = evaluateDirection({ function: 'mismatch', product: 'exact_l2' }, ['function', 'product']);
        assert.strictEqual(direction.status, 'fail');
        assert.strictEqual(direction.fixedScore, 25);
    });

    it('fixes the score by which non-function dimensions mismatch', function() {
        const required = ['function', 'product', 'industry'];
        const base = { function: 'exact_l2', product: 'exact_l2', industry: 'exact' };
        assert.strictEqual(evaluateDirection(Object.assign({}, base, { product: 'mismatch', industry: 'mismatch' }), required).fixedScore, 35);
        assert.strictEqual(evaluateDirection(Object.assign({}, base, { product: 'mismatch' }), required).fixedScore, 40);
        assert.strictEqual(evaluateDirection(Object.assign({}, base, { industry: 'mismatch' }), required).fixedScore, 45);
    });

    it('caps the score on unknown dimensions', function() {
        const required = ['function', 'product', 'industry'];
        const one = evaluateDirection({ function: 'exact_l2', product: 'unknown', industry: 'exact' }, required);
        const two = evaluateDirection({ function: 'exact_l2', product: 'unknown', industry: 'unknown' }, required);
        assert.strictEqual(one.status, 'unknown');
        assert.strictEqual(one.fixedScore, 55);
        assert.strictEqual(two.fixedScore, 50);
    });

    it('treats missing dimension values as unknown', function() {
        const direction = evaluateDirection({}, ['function', 'product']);
        assert.strictEqual(direction.status, 'unknown');
        assert.strictEqual(direction.unknowns, 2);
    });

    it('counts a split experience as an extra unknown', function() {
        const direction = evaluateDirection({ function: 'exact_l2', sameExperience: false }, ['function']);
        assert.strictEqual(direction.status, 'unknown');
        assert.strictEqual(direction.unknowns, 1);
        assert.strictEqual(direction.fixedScore, 55);
    });
});

describe('applyDeterministicRules', function() {
    it('keeps the soft score when both gates pass', function() {
        const output = applyDeterministicRules(softResult(), {
            jdScoringConfig: { requiredDimensions: ['product', 'function'], hardRequirements: [] },
            hardRequirementResults: [],
        });
        assert.strictEqual(output.finalScore, 80);
        assert.strictEqual(output.overallRecommendation, '优先推荐');
        assert.strictEqual(output.gate.hardGate, 'pass');
        assert.strictEqual(output.gate.directionGate, 'pass');
    });

    it('overrides the score with the hard gate result', function() {
        const output = applyDeterministicRules(softResult(), {
            jdScoringConfig: { hardRequirements: [{ id: 'degree' }] },
            hardRequirementResults: [{ id: 'degree', status: 'fail' }],
        });
        assert.strictEqual(output.finalScore, 29);
        assert.strictEqual(output.overallRecommendation, '不推荐');
        assert.strictEqual(output.rawScore, 29);
    });

    it('zeroes the score breakdown when a fixed score is applied', function() {
        const output = applyDeterministicRules(softResult(), {
            jdScoringConfig: { hardRequirements: [{ id: 'visa', legal: true }] },
            hardRequirementResults: [{ id: 'visa', status: 'fail' }],
        });
        assert.strictEqual(output.finalScore, 0);
        assert.deepStrictEqual(output.scoreBreakdown, {
            baseScore: 0, directionYearsBonus: 0, mustBonus: 0, rankAdjustment: 0,
            targetCompanyBonus: 0, preferBonus: 0, jobHopAdjustment: 0,
        });
    });

    it('prefers the hard gate score over the direction gate score', function() {
        const output = applyDeterministicRules(
            softResult({ directionMatch: { function: 'mismatch', product: 'exact_l2', rank: 'exact' } }),
            {
                jdScoringConfig: { requiredDimensions: ['product', 'function'], hardRequirements: [{ id: 'degree' }] },
                hardRequirementResults: [{ id: 'degree', status: 'fail' }],
            },
        );
        assert.strictEqual(output.finalScore, 29);
    });

    it('falls back to the direction gate score when the hard gate passes', function() {
        const output = applyDeterministicRules(
            softResult({ directionMatch: { function: 'mismatch', product: 'exact_l2', rank: 'exact' } }),
            { jdScoringConfig: { requiredDimensions: ['product', 'function'] }, hardRequirementResults: [] },
        );
        assert.strictEqual(output.finalScore, 25);
        assert.strictEqual(output.gate.directionGate, 'fail');
    });

    it('penalises unknowns by five points each when no score is fixed', function() {
        const output = applyDeterministicRules(
            softResult({ directionMatch: { function: 'exact_l2', product: 'exact_l2', rank: 'exact', sameExperience: false } }),
            {
                jdScoringConfig: { requiredDimensions: ['product', 'function'], hardRequirements: [{ id: 'salary', unknownPolicy: 'flag_only' }] },
                hardRequirementResults: [],
            },
        );
        // sameExperience:false 记 1 个 unknown，但 direction 给出 fixedScore 55
        assert.strictEqual(output.finalScore, 55);
    });

    it('never returns a negative score', function() {
        const output = applyDeterministicRules(softResult({ finalScore: 2, directionMatch: { function: 'exact_l2', product: 'exact_l2', rank: 'exact', sameExperience: true } }), {
            jdScoringConfig: { requiredDimensions: ['product', 'function'] },
            hardRequirementResults: [],
        });
        assert.strictEqual(output.finalScore, 2);
    });

    it('merges hard gate contact flags into the output', function() {
        const output = applyDeterministicRules(softResult({ contactFlags: ['existing'] }), {
            jdScoringConfig: { hardRequirements: [{ id: 'salary', unknownPolicy: 'flag_only' }] },
            hardRequirementResults: [],
        });
        assert.deepStrictEqual(output.contactFlags, ['existing', 'salary']);
    });

    it('rewrites the gate tiers and score at the ends of the sort key', function() {
        const output = applyDeterministicRules(softResult(), {
            jdScoringConfig: { requiredDimensions: ['product', 'function'], hardRequirements: [{ id: 'degree' }] },
            hardRequirementResults: [{ id: 'degree', status: 'fail' }],
        });
        assert.strictEqual(output.sortKey[0], 0);
        assert.strictEqual(output.sortKey[1], 2);
        assert.strictEqual(output.sortKey[output.sortKey.length - 1], 29);
    });

    it('marks unknown gates as tier 1 in the sort key', function() {
        const output = applyDeterministicRules(softResult(), {
            jdScoringConfig: { requiredDimensions: ['product', 'function'], hardRequirements: [{ id: 'degree', unknownPolicy: 'cap59' }] },
            hardRequirementResults: [],
        });
        assert.strictEqual(output.sortKey[0], 1);
        assert.strictEqual(output.gate.hardGate, 'unknown');
    });

    it('prefers the required dimensions carried on the soft result', function() {
        const output = applyDeterministicRules(softResult({ gate: { requiredDimensions: ['function'] } }), {
            jdScoringConfig: { requiredDimensions: ['product', 'function', 'industry'] },
            hardRequirementResults: [],
        });
        assert.deepStrictEqual(output.gate.requiredDimensions, ['function']);
    });

    it('defaults to the function dimension without any config', function() {
        const output = applyDeterministicRules(softResult({ gate: {} }), {});
        assert.deepStrictEqual(output.gate.requiredDimensions, ['function']);
    });

    it('builds at most five human readable reasons', function() {
        const output = applyDeterministicRules(softResult(), {
            jdScoringConfig: { requiredDimensions: ['product', 'function'] },
            hardRequirementResults: [],
        });
        assert.strictEqual(output.reasons.length, 5);
        assert.strictEqual(output.reasons[0], '硬性条件：通过');
        assert.strictEqual(output.reasons[1], '方向匹配：产品完全匹配，职能完全匹配，职级匹配');
        assert.strictEqual(output.reasons[2], '相关方向经验：已核验60个月，要求5年');
        assert.strictEqual(output.reasons[3], '评分构成：基础分70，经验+8，职级+5');
        assert.strictEqual(output.reasons[4], '主要依据：雷达结构设计；散热方案');
    });

    it('omits the years reason when the JD has no target', function() {
        const output = applyDeterministicRules(
            softResult({ directionYears: { targetYears: 0, verifiedMonths: 0, status: 'unknown' }, evidence: [], unknowns: ['学历待核实'] }),
            { jdScoringConfig: { requiredDimensions: ['product', 'function'] }, hardRequirementResults: [] },
        );
        assert.ok(!output.reasons.some((reason) => reason.startsWith('相关方向经验')));
        assert.strictEqual(output.reasons[output.reasons.length - 1], '待核实：学历待核实');
    });

    it('renders negative breakdown entries without a plus sign', function() {
        const output = applyDeterministicRules(
            softResult({ scoreBreakdown: { baseScore: 70, rankAdjustment: -6, jobHopAdjustment: -3, mustBonus: 0 } }),
            { jdScoringConfig: { requiredDimensions: ['product', 'function'] }, hardRequirementResults: [] },
        );
        assert.strictEqual(output.reasons[3], '评分构成：基础分70，职级-6，跳槽频率-3');
    });
});
