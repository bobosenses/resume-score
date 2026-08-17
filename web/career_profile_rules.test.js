'use strict';

const assert = require('assert');
const { applyDeterministicRules } = require('./career_profile_rules');

var softResult = {
    finalScore: 88,
    rawScore: 88,
    directionMatch: { product: 'exact_l2', function: 'exact_l2', rank: 'exact' },
    directionYears: { targetYears: 0, verifiedMonths: 0, status: 'unknown' },
    scoreBreakdown: { baseScore: 88 },
    reasons: [],
    unknowns: [],
};

var hardFail = applyDeterministicRules(softResult, {
    jdScoringConfig: {
        requiredDimensions: ['product', 'function'],
        hardRequirements: [{ id: 'degree' }],
    },
    hardRequirementResults: [{ id: 'degree', label: '学历', status: 'fail', failureScore: 28 }],
});
assert.strictEqual(hardFail.finalScore, 29);
assert.strictEqual(hardFail.gate.hardGate, 'fail');

var hardUnknown = applyDeterministicRules(softResult, {
    jdScoringConfig: {
        requiredDimensions: ['product', 'function'],
        hardRequirements: [{ id: 'degree', unknownPolicy: 'cap59' }],
    },
    hardRequirementResults: [{ id: 'degree', label: '学历', status: 'unknown', unknownPolicy: 'cap59' }],
});
assert.strictEqual(hardUnknown.finalScore, 55);
assert.strictEqual(hardUnknown.gate.hardGate, 'unknown');

var directionFail = applyDeterministicRules({
    ...softResult,
    directionMatch: { product: 'exact_l2', function: 'mismatch', rank: 'exact' },
}, {
    jdScoringConfig: { requiredDimensions: ['product', 'function'] },
    hardRequirementResults: [],
});
assert.strictEqual(directionFail.finalScore, 25);
assert.strictEqual(directionFail.gate.directionGate, 'fail');

var crossExperience = applyDeterministicRules({
    ...softResult,
    directionMatch: { product: 'exact_l2', function: 'exact_l2', rank: 'exact', sameExperience: false },
}, {
    jdScoringConfig: { requiredDimensions: ['product', 'function'] },
    hardRequirementResults: [],
});
assert.strictEqual(crossExperience.finalScore, 88);
assert.strictEqual(crossExperience.gate.directionGate, 'pass');
assert.deepStrictEqual(crossExperience.scoreBreakdown, {
    baseScore: 88,
});

var fixedUnknownScores = [52, 58].map(function(score) {
    return applyDeterministicRules({
        ...softResult,
        finalScore: score,
        rawScore: score,
        directionMatch: { product: 'unknown', function: 'exact_l2', rank: 'exact' },
    }, {
        jdScoringConfig: { requiredDimensions: ['product', 'function'] },
        hardRequirementResults: [],
    }).finalScore;
});
assert.deepStrictEqual(fixedUnknownScores, [55, 55]);

console.log('career_profile_rules tests passed');
