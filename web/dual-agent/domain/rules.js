'use strict';

const { recommendation, statusLabel } = require('./agent2');

function evaluateHardGate(results, requirements) {
    var byId = new Map((results || []).map(function(item) { return [String(item.id), item]; }));
    var failures = 0;
    var cappedUnknowns = 0;
    var legalFailure = false;
    var contactFlags = [];
    (requirements || []).forEach(function(requirement) {
        var result = byId.get(String(requirement.id)) || { status: 'unknown' };
        if (result.status === 'fail') {
            failures++;
            if (requirement.legal || requirement.type === 'legal_license') legalFailure = true;
        } else if (result.status === 'unknown') {
            if (requirement.unknownPolicy === 'cap59') cappedUnknowns++;
            if (requirement.unknownPolicy === 'fail') failures++;
            if (requirement.unknownPolicy === 'flag_only') contactFlags.push(requirement.id);
        }
    });
    if (legalFailure) return { status: 'fail', fixedScore: 0, unknowns: cappedUnknowns, failures: failures, contactFlags: contactFlags };
    if (failures >= 2) return { status: 'fail', fixedScore: 19, unknowns: cappedUnknowns, failures: failures, contactFlags: contactFlags };
    if (failures === 1) return { status: 'fail', fixedScore: 29, unknowns: cappedUnknowns, failures: failures, contactFlags: contactFlags };
    return { status: cappedUnknowns ? 'unknown' : 'pass',
        fixedScore: cappedUnknowns >= 2 ? 50 : (cappedUnknowns === 1 ? 55 : null),
        maxScore: null, unknowns: cappedUnknowns, failures: 0, contactFlags: contactFlags };
}

function evaluateDirection(directionMatch, required) {
    var requiredDimensions = required || ['function'];
    var statuses = requiredDimensions.map(function(dimension) {
        return directionMatch && directionMatch[dimension] || 'unknown';
    });
    var functionMismatch = requiredDimensions.includes('function') && directionMatch.function === 'mismatch';
    var productMismatch = requiredDimensions.includes('product') && directionMatch.product === 'mismatch';
    var industryMismatch = requiredDimensions.includes('industry') && directionMatch.industry === 'mismatch';
    var unknowns = statuses.filter(function(status) { return status === 'unknown'; }).length;
    if (directionMatch && directionMatch.sameExperience === false) unknowns++;
    var fixedScore = null;
    if (functionMismatch) fixedScore = 25;
    else if (productMismatch && industryMismatch) fixedScore = 35;
    else if (productMismatch) fixedScore = 40;
    else if (industryMismatch) fixedScore = 45;
    else if (unknowns >= 2) fixedScore = 50;
    else if (unknowns === 1) fixedScore = 55;
    return {
        status: statuses.some(function(status) { return status === 'mismatch'; }) ? 'fail'
            : (unknowns ? 'unknown' : 'pass'),
        fixedScore: fixedScore,
        maxScore: null,
        unknowns: unknowns,
    };
}

function buildReasons(output) {
    var reasons = [
        '硬性条件：' + statusLabel(output.gate.hardGate),
        '方向匹配：产品' + statusLabel(output.directionMatch.product)
            + '，职能' + statusLabel(output.directionMatch.function)
            + '，职级' + statusLabel(output.directionMatch.rank),
    ];
    if (output.directionYears.targetYears > 0) {
        reasons.push('相关方向经验：已核验' + output.directionYears.verifiedMonths
            + '个月，要求' + output.directionYears.targetYears + '年');
    }
    var parts = Object.entries(output.scoreBreakdown || {}).filter(function(entry) {
        return Number(entry[1] || 0) !== 0;
    }).map(function(entry) {
        var labels = { baseScore: '基础分', directionYearsBonus: '经验', mustBonus: '必选项',
            rankAdjustment: '职级', targetCompanyBonus: '目标公司', preferBonus: '加分项',
            jobHopAdjustment: '跳槽频率' };
        var value = Number(entry[1]);
        return (labels[entry[0]] || entry[0]) + (entry[0] === 'baseScore' ? value : (value > 0 ? '+' + value : value));
    });
    if (parts.length) reasons.push('评分构成：' + parts.join('，'));
    if ((output.evidence || []).length) reasons.push('主要依据：' + output.evidence.slice(0, 2).join('；'));
    if ((output.unknowns || []).length) reasons.push('待核实：' + output.unknowns.slice(0, 2).join('；'));
    return reasons.slice(0, 5);
}

function applyDeterministicRules(softResult, input) {
    var config = input.jdScoringConfig || {};
    var required = (softResult.gate && softResult.gate.requiredDimensions)
        || config.requiredDimensions || ['function'];
    var hard = evaluateHardGate(input.hardRequirementResults, config.hardRequirements);
    var direction = evaluateDirection(softResult.directionMatch, required);
    var finalScore = Number(softResult.finalScore || 0);
    var fixedScore = hard.fixedScore !== null ? hard.fixedScore : direction.fixedScore;
    if (fixedScore !== null) finalScore = fixedScore;
    else {
        var unknownPenalty = (hard.unknowns + direction.unknowns) * 5;
        finalScore = Math.max(0, finalScore - unknownPenalty);
        var caps = [hard.maxScore, direction.maxScore].filter(function(value) { return value !== null; });
        if (caps.length) finalScore = Math.min(finalScore, Math.min.apply(Math, caps));
    }
    var output = Object.assign({}, softResult, {
        finalScore: Math.round(finalScore),
        overallRecommendation: recommendation(finalScore),
        gate: { hardGate: hard.status, directionGate: direction.status, requiredDimensions: required },
        contactFlags: (softResult.contactFlags || []).concat(hard.contactFlags || []),
    });
    if (fixedScore !== null) {
        output.rawScore = Math.round(finalScore);
        output.scoreBreakdown = {
            baseScore: 0, directionYearsBonus: 0, mustBonus: 0, rankAdjustment: 0,
            targetCompanyBonus: 0, preferBonus: 0, jobHopAdjustment: 0,
        };
    }
    output.sortKey = (softResult.sortKey || []).slice();
    output.sortKey[0] = hard.status === 'pass' ? 2 : (hard.status === 'unknown' ? 1 : 0);
    output.sortKey[1] = direction.status === 'pass' ? 2 : (direction.status === 'unknown' ? 1 : 0);
    output.sortKey[output.sortKey.length - 1] = output.finalScore;
    output.reasons = buildReasons(output);
    return output;
}

module.exports = { applyDeterministicRules, evaluateDirection, evaluateHardGate };
