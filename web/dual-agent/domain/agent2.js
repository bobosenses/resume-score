'use strict';

const DIMENSIONS = ['industry', 'product', 'function'];
const MATCH_STATUSES = new Set(['exact_l2', 'parent_only', 'sibling_l2', 'mismatch', 'unknown']);

function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, Number(value) || 0));
}

function acceptanceAllows(status, nodeId, config) {
    var mode = config && config.acceptanceMode || 'strict_l2';
    var accepted = new Set((config && config.acceptedNodeIds || []).map(String));
    if (mode === 'allow_list') return accepted.has(String(nodeId))
        && (status === 'exact_l2' || status === 'exact');
    if (mode === 'strict_l2') return status === 'exact_l2' || status === 'exact';
    if (mode === 'allow_parent') return status === 'exact_l2' || status === 'parent_only';
    if (mode === 'allow_l1') return status === 'exact_l2' || status === 'exact'
        || status === 'parent_only' || status === 'sibling_l2';
    return false;
}

function dimensionTier(status, required, config) {
    if (!required) return 2;
    if (status === 'exact_l2' || status === 'exact') return 3;
    if ((status === 'parent_only' || status === 'sibling_l2' || status === 'allowed_adjacent')
        && acceptanceAllows(status, '', config)) return 2;
    if (status === 'unknown') return 1;
    return 0;
}

function profileItems(profile, dimension) {
    if (dimension === 'industry') {
        return (profile.experiences || []).map(function(experience) {
            return experience.industry || { status: 'unknown' };
        });
    }
    var key = dimension === 'product' ? 'products' : 'functions';
    return (profile.experiences || []).reduce(function(items, experience) {
        return items.concat(experience[key] || []);
    }, []);
}

function evaluateDimension(profile, dimension, config, required) {
    var items = profileItems(profile, dimension);
    var normalized = items.map(function(item) {
        return {
            experienceRank: item.experience_rank || item.rank || null,
            nodeId: item.node_id || item.nodeId || null,
            status: MATCH_STATUSES.has(item.status) ? item.status : 'unknown',
            evidence: Array.isArray(item.evidence) ? item.evidence : [],
        };
    });
    var accepted = normalized.filter(function(item) {
        return acceptanceAllows(item.status, item.nodeId, config);
    });
    var status;
    if (!required) status = 'not_required';
    else if (accepted.some(function(item) { return item.status === 'exact_l2' || item.status === 'exact'; })) status = dimension === 'industry' ? 'exact' : 'exact_l2';
    else if (accepted.length) status = accepted[0].status;
    else if (normalized.some(function(item) { return item.status === 'mismatch'; })) status = 'mismatch';
    else status = 'unknown';
    return {
        status: status,
        tier: dimensionTier(status, required, config),
        evidence: accepted.reduce(function(all, item) { return all.concat(item.evidence); }, []).slice(0, 5),
        candidates: normalized,
    };
}

function hasSameExperienceCombination(profile, dimensionConfig, required) {
    return (profile.experiences || []).some(function(experience) {
        return required.every(function(dimension) {
            var result = evaluateDimension({ experiences: [experience] }, dimension,
                dimensionConfig[dimension] || {}, true);
            return result.status !== 'unknown' && result.status !== 'mismatch';
        });
    });
}

function evaluateHardGate(input, config) {
    var results = Array.isArray(input.hardRequirementResults) ? input.hardRequirementResults : [];
    var requirements = Array.isArray(config.hardRequirements) ? config.hardRequirements : [];
    var byId = new Map(results.map(function(item) { return [String(item.id), item]; }));
    var failures = 0;
    var capUnknown = 0;
    var legalFailure = false;
    for (var requirement of requirements) {
        var result = byId.get(String(requirement.id)) || { status: 'unknown' };
        if (result.status === 'fail') {
            failures++;
            if (requirement.legal || requirement.type === 'legal_license') legalFailure = true;
        } else if (result.status === 'unknown' && requirement.unknownPolicy === 'cap59') {
            capUnknown++;
        }
    }
    if (legalFailure) return { status: 'fail', score: 0, failures: failures, unknowns: capUnknown };
    if (failures >= 2) return { status: 'fail', score: 19, failures: failures, unknowns: capUnknown };
    if (failures === 1) return { status: 'fail', score: 29, failures: failures, unknowns: capUnknown };
    if (capUnknown >= 2) return { status: 'unknown', score: 50, failures: 0, unknowns: capUnknown };
    if (capUnknown === 1) return { status: 'unknown', score: 55, failures: 0, unknowns: capUnknown };
    return { status: 'pass', score: null, failures: 0, unknowns: 0 };
}

function directionFailureScore(matches, required) {
    var functionMismatch = required.includes('function') && matches.function.status === 'mismatch';
    var productMismatch = required.includes('product') && matches.product.status === 'mismatch';
    var industryMismatch = required.includes('industry') && matches.industry.status === 'mismatch';
    var unknowns = required.filter(function(dimension) { return matches[dimension].status === 'unknown'; }).length;
    if (functionMismatch) return 25;
    if (required.includes('function') && matches.function.tier > 0 && productMismatch && industryMismatch) return 35;
    if (required.includes('function') && matches.function.tier > 0 && productMismatch) return 40;
    if (required.includes('function') && matches.function.tier > 0 && industryMismatch) return 45;
    if (unknowns >= 2) return 50;
    if (unknowns === 1) return 55;
    return null;
}

function directionGate(matches, required) {
    var mismatch = required.some(function(dimension) { return matches[dimension].status === 'mismatch'; });
    var unknown = required.some(function(dimension) { return matches[dimension].status === 'unknown'; });
    if (matches.sameExperience === false && !mismatch) unknown = true;
    return { status: mismatch ? 'fail' : (unknown ? 'unknown' : 'pass'), fixedScore: directionFailureScore(matches, required) };
}

function bonusByRatio(ratio, values) {
    if (ratio >= 1) return values[0];
    if (ratio >= 0.7) return values[1];
    if (ratio >= 0.4) return values[2];
    return 0;
}

function rankAdjustment(value) {
    if (!value || value === 'unknown') return 0;
    if (value === 'exact') return 5;
    if (value === 'one_level_below') return 2;
    if (value === 'one_level_above') return -3;
    if (value === 'two_levels_off') return -3;
    if (value === 'mismatch') return -6;
    return 0;
}

function recommendation(score) {
    if (score >= 90) return '强烈推荐';
    if (score >= 80) return '优先推荐';
    if (score >= 70) return '推荐';
    if (score >= 60) return '可联系';
    if (score >= 50) return '需核实后联系';
    if (score >= 40) return '低匹配';
    return '不推荐';
}

function statusLabel(status) {
    return {
        pass: '通过', fail: '未通过', unknown: '待核实',
        exact_l2: '完全匹配', parent_only: '上级方向匹配', sibling_l2: '相邻方向',
        mismatch: '不匹配', not_required: '不要求', exact: '匹配',
        one_level_below: '低一级', one_level_above: '高一级', two_levels_off: '相差两级',
    }[status] || '待核实';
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
    var parts = Object.entries(output.scoreBreakdown).filter(function(entry) {
        return Number(entry[1] || 0) !== 0;
    }).map(function(entry) {
        var labels = {
            baseScore: '基础分', directionYearsBonus: '经验', mustBonus: '必选项',
            rankAdjustment: '职级', targetCompanyBonus: '目标公司', preferBonus: '加分项',
            jobHopAdjustment: '跳槽频率',
        };
        var value = Number(entry[1]);
        return (labels[entry[0]] || entry[0]) + (entry[0] === 'baseScore' ? value : (value > 0 ? '+' + value : value));
    });
    if (parts.length) reasons.push('评分构成：' + parts.join('，'));
    if (output.evidence.length) reasons.push('主要依据：' + output.evidence.slice(0, 2).join('；'));
    if (output.unknowns.length) reasons.push('待核实：' + output.unknowns.slice(0, 2).join('；'));
    return reasons.slice(0, 5);
}

function tierForStatus(status, dimension, required, config) {
    if (!required) return 2;
    return dimensionTier(status, true, config);
}

function scoreCareerProfile(input) {
    var config = input.jdScoringConfig || {};
    var profile = input.careerProfile || { experiences: [] };
    var required = (config.requiredDimensions || ['function']).filter(function(item) { return DIMENSIONS.includes(item); });
    if (!required.includes('function')) required.push('function');
    var dimensionConfig = config.dimensions || config;
    var matches = {};
    for (var dimension of DIMENSIONS) {
        matches[dimension] = evaluateDimension(profile, dimension, dimensionConfig[dimension] || {}, required.includes(dimension));
    }
    matches.sameExperience = hasSameExperienceCombination(profile, dimensionConfig, required);
    var breakdown = {
        baseScore: 0,
        directionYearsBonus: 0,
        mustBonus: 0,
        rankAdjustment: 0,
        targetCompanyBonus: 0,
        preferBonus: 0,
        jobHopAdjustment: 0,
    };
    var productExact = !required.includes('product') || matches.product.status === 'exact_l2';
    var functionExact = matches.function.status === 'exact_l2';
    if (required.includes('product')) {
        breakdown.baseScore = productExact && functionExact ? 70 : (productExact || functionExact ? 65 : 60);
    } else {
        breakdown.baseScore = functionExact ? 70 : 60;
    }
    var years = input.directionYears || {};
    var targetMonths = Number(years.targetYears || 0) * 12;
    var verifiedMonths = Number(years.verifiedMonths || 0);
    breakdown.directionYearsBonus = targetMonths > 0 ? bonusByRatio(verifiedMonths / targetMonths, [8, 6, 3]) : 0;
    var must = input.mustResult || { total: 0, satisfied: 0 };
    breakdown.mustBonus = must.total > 0 ? bonusByRatio(Number(must.satisfied || 0) / Number(must.total), [8, 6, 3]) : 0;
    breakdown.rankAdjustment = rankAdjustment(input.rankMatch);
    breakdown.targetCompanyBonus = clamp(input.targetCompanyBonus, 0, 4);
    breakdown.preferBonus = clamp(input.preferBonus, 0, 3);
    breakdown.jobHopAdjustment = clamp(Number(input.jobHopAdjustment || 0), -3, 0);
    var rawScore = Object.values(breakdown).reduce(function(sum, value) { return sum + Number(value || 0); }, 0);
    var finalScore = clamp(rawScore, 60, 100);
    return buildOutput(finalScore, rawScore, required, matches, breakdown, input, verifiedMonths, Number(must.satisfied || 0));
}

function buildOutput(finalScore, rawScore, required, matches, breakdown, input, verifiedMonths, mustSatisfied) {
    var sortKey = [
        0,
        0,
        tierForStatus(matches.function.status, 'function', true, ((input.jdScoringConfig || {}).dimensions || {}).function || {}),
        tierForStatus(matches.product.status, 'product', required.includes('product'), ((input.jdScoringConfig || {}).dimensions || {}).product || {}),
        tierForStatus(matches.industry.status, 'industry', required.includes('industry'), ((input.jdScoringConfig || {}).dimensions || {}).industry || {}),
        verifiedMonths,
        mustSatisfied,
        input.rankMatch === 'exact' ? 3 : (['one_level_below', 'one_level_above'].includes(input.rankMatch) ? 2 : (input.rankMatch === 'unknown' ? 1 : 0)),
        Math.round(finalScore),
    ];
    var output = {
        finalScore: Math.round(finalScore),
        rawScore: Math.round(rawScore),
        overallRecommendation: recommendation(finalScore),
        gate: { hardGate: 'not_applied', directionGate: 'not_applied', requiredDimensions: required },
        directionMatch: {
            industry: matches.industry.status,
            industryEvidenceStrength: input.industryEvidenceStrength || 'none',
            product: matches.product.status,
            function: matches.function.status,
            rank: input.rankMatch || 'unknown',
            sameExperience: matches.sameExperience,
        },
        scoreBreakdown: breakdown,
        directionYears: { targetYears: Number((input.directionYears || {}).targetYears || 0), verifiedMonths: verifiedMonths,
            status: (input.directionYears || {}).status || 'unknown' },
        mustResult: { total: Number((input.mustResult || {}).total || 0), satisfied: mustSatisfied },
        sortKey: sortKey,
        evidence: (input.evidence || []).slice(0, 5),
        unknowns: (input.unknowns || []).slice(0, 5),
        contactFlags: (input.contactFlags || []).slice(0, 5),
    };
    output.reasons = [];
    return output;
}

module.exports = { recommendation, scoreCareerProfile, statusLabel };
