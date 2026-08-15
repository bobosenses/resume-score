'use strict';

const RANKS = [
    { level: 10, terms: ['总裁', 'president'] },
    { level: 9, terms: ['副总裁', 'vp', 'vice president'] },
    { level: 8, terms: ['高级总监', '总经理', 'senior director', 'general manager', 'gm'] },
    { level: 7, terms: ['总监', 'director'] },
    { level: 6, terms: ['高级经理', '副总监', 'senior manager', 'associate director'] },
    { level: 5, terms: ['经理', '专家', 'manager', 'expert'] },
    { level: 4, terms: ['资深工程师', '主任工程师', '主管', 'staff engineer', 'supervisor', 'team lead'] },
    { level: 3, terms: ['高级工程师', '高级', 'senior engineer', 'sr engineer'] },
    { level: 1, terms: ['初级工程师', '助理工程师', 'junior'] },
    { level: 2, terms: ['工程师', 'engineer'] },
];

function normalize(value) {
    return String(value || '').toLowerCase().replace(/[\s_-]+/g, '');
}

function rankLevel(value) {
    const text = normalize(value);
    if (!text) return 0;
    for (const rank of RANKS) {
        if (rank.terms.some(term => text.includes(normalize(term)))) return rank.level;
    }
    return 0;
}

function rankMatch(candidateValue, targetValue) {
    const candidate = rankLevel(candidateValue);
    const target = rankLevel(targetValue);
    if (!candidate || !target) return 'unknown';
    if (candidate === target) return 'exact';
    if (candidate === target + 1) return 'one_level_above';
    if (candidate === target - 1) return 'one_level_below';
    if (Math.abs(candidate - target) === 2) return 'two_levels_off';
    return 'mismatch';
}

module.exports = { rankLevel, rankMatch };
