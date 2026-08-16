'use strict';

const assert = require('node:assert');
const { describe, it } = require('node:test');
const { recommendation, scoreCareerProfile, statusLabel } = require('../dual-agent/domain/agent2');

function experience(overrides) {
    return Object.assign({
        rank: 1,
        industry: { status: 'exact_l2', node_id: 'i1', evidence: ['汽车电子'] },
        products: [{ node_id: 'p1', status: 'exact_l2', evidence: ['毫米波雷达'] }],
        functions: [{ node_id: 'f1', status: 'exact_l2', evidence: ['结构设计'] }],
    }, overrides);
}

function config(overrides) {
    return Object.assign({
        requiredDimensions: ['industry', 'product', 'function'],
        dimensions: {
            industry: { acceptanceMode: 'strict_l2' },
            product: { acceptanceMode: 'strict_l2' },
            function: { acceptanceMode: 'strict_l2' },
        },
    }, overrides);
}

function score(input) {
    return scoreCareerProfile(Object.assign({
        jdScoringConfig: config(),
        careerProfile: { experiences: [experience()] },
    }, input));
}

describe('recommendation', function() {
    it('maps score bands to labels', function() {
        assert.strictEqual(recommendation(95), '强烈推荐');
        assert.strictEqual(recommendation(90), '强烈推荐');
        assert.strictEqual(recommendation(85), '优先推荐');
        assert.strictEqual(recommendation(70), '推荐');
        assert.strictEqual(recommendation(65), '可联系');
        assert.strictEqual(recommendation(55), '需核实后联系');
        assert.strictEqual(recommendation(45), '低匹配');
        assert.strictEqual(recommendation(0), '不推荐');
    });
});

describe('statusLabel', function() {
    it('translates known statuses', function() {
        assert.strictEqual(statusLabel('pass'), '通过');
        assert.strictEqual(statusLabel('fail'), '未通过');
        assert.strictEqual(statusLabel('exact_l2'), '完全匹配');
        assert.strictEqual(statusLabel('not_required'), '不要求');
        assert.strictEqual(statusLabel('one_level_below'), '低一级');
    });

    it('falls back to 待核实 for unknown or missing statuses', function() {
        assert.strictEqual(statusLabel('unknown'), '待核实');
        assert.strictEqual(statusLabel('something-else'), '待核实');
        assert.strictEqual(statusLabel(undefined), '待核实');
    });
});

describe('scoreCareerProfile base score', function() {
    it('gives 70 when both product and function match exactly', function() {
        assert.strictEqual(score().scoreBreakdown.baseScore, 70);
    });

    it('gives 65 when only one of product/function matches exactly', function() {
        const result = score({
            careerProfile: { experiences: [experience({ products: [{ node_id: 'p1', status: 'mismatch', evidence: [] }] })] },
        });
        assert.strictEqual(result.scoreBreakdown.baseScore, 65);
        assert.strictEqual(result.directionMatch.product, 'mismatch');
    });

    it('gives 60 when neither product nor function matches exactly', function() {
        const result = score({
            careerProfile: { experiences: [experience({
                products: [{ node_id: 'p1', status: 'mismatch', evidence: [] }],
                functions: [{ node_id: 'f1', status: 'mismatch', evidence: [] }],
            })] },
        });
        assert.strictEqual(result.scoreBreakdown.baseScore, 60);
    });

    it('scores product-agnostic JDs on the function dimension only', function() {
        const result = scoreCareerProfile({
            jdScoringConfig: config({ requiredDimensions: ['function'] }),
            careerProfile: { experiences: [experience({ products: [] })] },
        });
        assert.strictEqual(result.scoreBreakdown.baseScore, 70);
        assert.strictEqual(result.directionMatch.product, 'not_required');
        assert.deepStrictEqual(result.gate.requiredDimensions, ['function']);
    });

    it('always requires the function dimension', function() {
        const result = scoreCareerProfile({
            jdScoringConfig: config({ requiredDimensions: ['industry'] }),
            careerProfile: { experiences: [experience()] },
        });
        assert.deepStrictEqual(result.gate.requiredDimensions, ['industry', 'function']);
    });

    it('drops unsupported dimension names from the config', function() {
        const result = scoreCareerProfile({
            jdScoringConfig: config({ requiredDimensions: ['galaxy', 'function'] }),
            careerProfile: { experiences: [experience()] },
        });
        assert.deepStrictEqual(result.gate.requiredDimensions, ['function']);
    });
});

describe('scoreCareerProfile dimension acceptance', function() {
    it('accepts parent-only matches under allow_parent', function() {
        const result = scoreCareerProfile({
            jdScoringConfig: config({
                dimensions: {
                    industry: { acceptanceMode: 'strict_l2' },
                    product: { acceptanceMode: 'allow_parent' },
                    function: { acceptanceMode: 'strict_l2' },
                },
            }),
            careerProfile: { experiences: [experience({ products: [{ node_id: 'p1', status: 'parent_only', evidence: ['雷达'] }] })] },
        });
        assert.strictEqual(result.directionMatch.product, 'parent_only');
        assert.strictEqual(result.scoreBreakdown.baseScore, 65);
    });

    it('rejects parent-only matches under strict_l2', function() {
        const result = score({
            careerProfile: { experiences: [experience({ products: [{ node_id: 'p1', status: 'parent_only', evidence: ['雷达'] }] })] },
        });
        assert.strictEqual(result.directionMatch.product, 'unknown');
    });

    it('only accepts allow-listed node ids under allow_list', function() {
        const allowList = config({
            dimensions: {
                industry: { acceptanceMode: 'strict_l2' },
                product: { acceptanceMode: 'allow_list', acceptedNodeIds: ['p9'] },
                function: { acceptanceMode: 'strict_l2' },
            },
        });
        const rejected = scoreCareerProfile({ jdScoringConfig: allowList, careerProfile: { experiences: [experience()] } });
        assert.strictEqual(rejected.directionMatch.product, 'unknown');
        const accepted = scoreCareerProfile({
            jdScoringConfig: allowList,
            careerProfile: { experiences: [experience({ products: [{ node_id: 'p9', status: 'exact_l2', evidence: ['雷达'] }] })] },
        });
        assert.strictEqual(accepted.directionMatch.product, 'exact_l2');
    });

    it('normalises unrecognised statuses to unknown', function() {
        const result = score({
            careerProfile: { experiences: [experience({ functions: [{ node_id: 'f1', status: 'perfect', evidence: ['x'] }] })] },
        });
        assert.strictEqual(result.directionMatch.function, 'unknown');
    });

    it('reports industry as exact rather than exact_l2', function() {
        assert.strictEqual(score().directionMatch.industry, 'exact');
    });

    it('aggregates products and functions across all experiences', function() {
        const result = score({
            careerProfile: { experiences: [
                experience({ rank: 1, products: [{ node_id: 'p0', status: 'mismatch', evidence: [] }] }),
                experience({ rank: 2 }),
            ] },
        });
        assert.strictEqual(result.directionMatch.product, 'exact_l2');
    });

    it('flags when no single experience covers every required dimension', function() {
        const result = score({
            careerProfile: { experiences: [
                experience({ rank: 1, functions: [] }),
                experience({ rank: 2, products: [], industry: { status: 'unknown' } }),
            ] },
        });
        assert.strictEqual(result.directionMatch.sameExperience, false);
    });

    it('confirms sameExperience when one experience covers everything', function() {
        assert.strictEqual(score().directionMatch.sameExperience, true);
    });

    it('treats a missing profile as an empty one', function() {
        const result = scoreCareerProfile({ jdScoringConfig: config() });
        assert.strictEqual(result.directionMatch.function, 'unknown');
        assert.strictEqual(result.finalScore, 60);
    });
});

describe('scoreCareerProfile bonuses', function() {
    it('scales the direction-years bonus by verified ratio', function() {
        const bonusFor = (verifiedMonths) => score({ directionYears: { targetYears: 5, verifiedMonths } }).scoreBreakdown.directionYearsBonus;
        assert.strictEqual(bonusFor(60), 8);
        assert.strictEqual(bonusFor(42), 6);
        assert.strictEqual(bonusFor(24), 3);
        assert.strictEqual(bonusFor(12), 0);
    });

    it('skips the years bonus when the JD sets no target', function() {
        assert.strictEqual(score({ directionYears: { verifiedMonths: 60 } }).scoreBreakdown.directionYearsBonus, 0);
    });

    it('scales the must bonus by satisfied ratio', function() {
        const bonusFor = (satisfied) => score({ mustResult: { total: 10, satisfied } }).scoreBreakdown.mustBonus;
        assert.strictEqual(bonusFor(10), 8);
        assert.strictEqual(bonusFor(7), 6);
        assert.strictEqual(bonusFor(4), 3);
        assert.strictEqual(bonusFor(1), 0);
    });

    it('skips the must bonus when there are no must items', function() {
        assert.strictEqual(score({ mustResult: { total: 0, satisfied: 0 } }).scoreBreakdown.mustBonus, 0);
    });

    it('applies rank adjustments', function() {
        const adjustmentFor = (rankMatch) => score({ rankMatch }).scoreBreakdown.rankAdjustment;
        assert.strictEqual(adjustmentFor('exact'), 5);
        assert.strictEqual(adjustmentFor('one_level_below'), 2);
        assert.strictEqual(adjustmentFor('one_level_above'), -3);
        assert.strictEqual(adjustmentFor('two_levels_off'), -3);
        assert.strictEqual(adjustmentFor('mismatch'), -6);
        assert.strictEqual(adjustmentFor('unknown'), 0);
        assert.strictEqual(adjustmentFor(undefined), 0);
    });

    it('clamps target-company, prefer and job-hop adjustments', function() {
        const breakdown = score({
            targetCompanyBonus: 99,
            preferBonus: 99,
            jobHopAdjustment: -99,
        }).scoreBreakdown;
        assert.strictEqual(breakdown.targetCompanyBonus, 4);
        assert.strictEqual(breakdown.preferBonus, 3);
        assert.strictEqual(breakdown.jobHopAdjustment, -3);
    });

    it('ignores positive job-hop adjustments and negative bonuses', function() {
        const breakdown = score({ targetCompanyBonus: -5, preferBonus: -5, jobHopAdjustment: 5 }).scoreBreakdown;
        assert.strictEqual(breakdown.targetCompanyBonus, 0);
        assert.strictEqual(breakdown.preferBonus, 0);
        assert.strictEqual(breakdown.jobHopAdjustment, 0);
    });

    it('sums the breakdown into rawScore and clamps finalScore to 60..100', function() {
        const result = score({
            directionYears: { targetYears: 5, verifiedMonths: 60 },
            mustResult: { total: 10, satisfied: 10 },
            rankMatch: 'exact',
            targetCompanyBonus: 4,
            preferBonus: 3,
        });
        assert.strictEqual(result.rawScore, 98);
        assert.strictEqual(result.finalScore, 98);
        assert.strictEqual(result.overallRecommendation, '强烈推荐');
    });

    it('never drops the final score below 60 even with penalties', function() {
        const result = score({
            careerProfile: { experiences: [experience({
                products: [{ node_id: 'p1', status: 'mismatch', evidence: [] }],
                functions: [{ node_id: 'f1', status: 'mismatch', evidence: [] }],
            })] },
            rankMatch: 'mismatch',
            jobHopAdjustment: -3,
        });
        assert.strictEqual(result.rawScore, 51);
        assert.strictEqual(result.finalScore, 60);
    });
});

describe('scoreCareerProfile output shape', function() {
    it('leaves gates unapplied — deterministic rules own them', function() {
        const result = score();
        assert.deepStrictEqual(result.gate.hardGate, 'not_applied');
        assert.deepStrictEqual(result.gate.directionGate, 'not_applied');
        assert.deepStrictEqual(result.reasons, []);
    });

    it('caps evidence, unknowns and contact flags at five entries', function() {
        const many = ['1', '2', '3', '4', '5', '6', '7'];
        const result = score({ evidence: many, unknowns: many, contactFlags: many });
        assert.strictEqual(result.evidence.length, 5);
        assert.strictEqual(result.unknowns.length, 5);
        assert.strictEqual(result.contactFlags.length, 5);
    });

    it('builds a sort key ordered by gates, dimensions, experience then score', function() {
        const result = score({
            directionYears: { targetYears: 5, verifiedMonths: 60 },
            mustResult: { total: 4, satisfied: 4 },
            rankMatch: 'exact',
        });
        assert.strictEqual(result.sortKey.length, 9);
        assert.deepStrictEqual(result.sortKey.slice(0, 5), [0, 0, 3, 3, 3]);
        assert.strictEqual(result.sortKey[5], 60);
        assert.strictEqual(result.sortKey[6], 4);
        assert.strictEqual(result.sortKey[7], 3);
        assert.strictEqual(result.sortKey[8], result.finalScore);
    });

    it('ranks rank-match tiers in the sort key', function() {
        assert.strictEqual(score({ rankMatch: 'one_level_below' }).sortKey[7], 2);
        assert.strictEqual(score({ rankMatch: 'unknown' }).sortKey[7], 1);
        assert.strictEqual(score({ rankMatch: 'mismatch' }).sortKey[7], 0);
    });

    it('echoes direction-years and must results with defaults', function() {
        const result = score();
        assert.deepStrictEqual(result.directionYears, { targetYears: 0, verifiedMonths: 0, status: 'unknown' });
        assert.deepStrictEqual(result.mustResult, { total: 0, satisfied: 0 });
        assert.strictEqual(result.directionMatch.industryEvidenceStrength, 'none');
    });
});
