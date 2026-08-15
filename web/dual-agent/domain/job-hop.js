'use strict';

function months(start, end) {
    var from = new Date(start);
    var to = end ? new Date(end) : new Date();
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) return 0;
    return Math.max(1, Math.round((to - from) / (1000 * 60 * 60 * 24 * 30.4375)));
}

function evaluateJobHop(profile, rule) {
    if (!rule || rule.enabled === false) return { adjustment: 0, shortTenureCount: 0, contactFlags: [] };
    var shortTenureMonths = Math.max(1, Number(rule.shortTenureMonths || 12));
    var minShortTenureCount = Math.max(1, Number(rule.minShortTenureCount || 3));
    var experiences = (profile.experiences || []).filter(function(experience) {
        return experience.start_time || experience.start;
    });
    var shortTenureCount = experiences.filter(function(experience) {
        return Boolean(experience.end_time || experience.end)
            && months(experience.start_time || experience.start, experience.end_time || experience.end) < shortTenureMonths;
    }).length;
    var penalty = shortTenureCount >= minShortTenureCount
        ? -Math.min(3, Math.abs(Number(rule.maxPenalty || -3))) : 0;
    return {
        adjustment: penalty,
        shortTenureCount: shortTenureCount,
        contactFlags: penalty ? ['jobHopRule:short-tenure-' + shortTenureCount] : [],
    };
}

module.exports = { evaluateJobHop };
