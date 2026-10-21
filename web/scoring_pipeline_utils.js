'use strict';

// 打分链路（/api/score-multi-round、/api/score-3round、/api/score-layered）共用的确定性工具函数。
// 这些逻辑原先在三个接口里各自内联一份，行为保持不变。

const DEFAULT_RANK_LEVELS = {
    '初级': 1, '初级工程师': 1, '助理工程师': 1, 'Junior': 1,
    '工程师': 2, 'Engineer': 2,
    '高级工程师': 3, 'Senior Engineer': 3, 'Sr Engineer': 3,
    '资深工程师': 4, 'Staff Engineer': 4,
    '主管': 4, 'Supervisor': 4, 'Team Lead': 4,
    '专家': 5, 'Expert': 5,
    '经理': 5, 'Manager': 5,
    '高级经理': 6, 'Senior Manager': 6,
    '副总监': 6, 'Associate Director': 6,
    '总监': 7, 'Director': 7,
    '高级总监': 8, 'Senior Director': 8,
    '总经理': 8, 'GM': 8, 'General Manager': 8,
    '副总裁': 9, 'VP': 9, 'Vice President': 9,
    '总裁': 10, 'President': 10,
};

// /api/score-layered 历史上使用的精简档位表（比 DEFAULT_RANK_LEVELS 少几个英文别名）
const SCORE_LAYERED_RANK_LEVELS = {
    '初级': 1, '初级工程师': 1, '助理工程师': 1, 'Junior': 1,
    '工程师': 2, 'Engineer': 2,
    '高级工程师': 3, 'Senior Engineer': 3,
    '资深工程师': 4, 'Staff Engineer': 4, '主管': 4, 'Team Lead': 4,
    '专家': 5, '经理': 5, 'Manager': 5,
    '高级经理': 6, 'Senior Manager': 6, '副总监': 6,
    '总监': 7, 'Director': 7,
    '高级总监': 8, '总经理': 8, 'GM': 8,
    '副总裁': 9, 'VP': 9, '总裁': 10,
};

const EDUCATION_LEVELS = { '高中': 1, '中专': 1, '大专': 2, '专科': 2, '本科': 3, '硕士': 4, '博士': 5 };

const FALLBACK_DIMENSION_ITEM_NAMES = [
    '行业', '产品', '工作年限', '年龄', '学历', '职级', '职位', '跳槽频率', '工作地点', '目标公司', 'SPC技能',
];

function createSseSender(res) {
    return function sendEvent(event, data) {
        res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
    };
}

function firstMatch(text, pattern) {
    return (String(text || '').match(pattern) || [])[1] || '';
}

function parseJdRequirements(jdText) {
    return {
        industry: firstMatch(jdText, /行业[：:]\s*(.+)/),
        product: firstMatch(jdText, /产品[：:]\s*(.+)/),
        minExp: firstMatch(jdText, /最低工作年限[：:]\s*(\d+)/),
        maxExp: firstMatch(jdText, /最高工作年限[：:]\s*(\d+)/),
        minAge: firstMatch(jdText, /最小年龄[：:]\s*(\d+)/),
        maxAge: firstMatch(jdText, /最大年龄[：:]\s*(\d+)/),
        education: firstMatch(jdText, /学历要求[：:]\s*(.+)/),
        hopping: firstMatch(jdText, /跳槽频率[：:]\s*(.+)/),
        location: firstMatch(jdText, /工作(?:城市|地点)[：:]\s*(.+)/),
        title: firstMatch(jdText, /职位名称[：:]\s*(.+)/),
        rank: firstMatch(jdText, /职级[：:]\s*(.+)/),
        duty: firstMatch(jdText, /工作职责[：:]\s*([\s\S]*?)(?=\n\S|原始要求|【|$)/),
        rawRequirement: firstMatch(jdText, /原始要求[：:]\s*([\s\S]*?)(?=\n\S|【|$)/),
    };
}

function splitCityList(text) {
    return String(text || '').split(/[\/、,，\s]+/).filter(Boolean);
}

// 意向城市与 JD 城市模糊互含即视为满足；愿意 relocate 同样算满足
function matchWorkLocation(jdLocation, info) {
    var jdCities = splitCityList(jdLocation);
    var candCities = splitCityList(info && info.workLocation);
    var met = jdCities.some(function(jc) {
        return candCities.some(function(cc) { return cc.indexOf(jc) >= 0 || jc.indexOf(cc) >= 0; });
    });
    if (!met && info && (info.willingToRelocate === true || info.willingToRelocate === '是')) met = true;
    return met;
}

function parseTargetCompanyList(targetCompanies) {
    return String(targetCompanies || '').replace(/^\[|\]$/g, '').trim().split(/[、,，\s]+/).filter(Boolean);
}

function matchTargetCompany(targetList, candidateCompany) {
    var company = candidateCompany || '';
    return (targetList || []).some(function(tc) { return company.indexOf(tc) >= 0 || tc.indexOf(company) >= 0; });
}

function evaluateEducation(jdEducation, candidateEducation) {
    var jdLevel = EDUCATION_LEVELS[jdEducation] || 3;
    var candLevel = 0;
    for (var key in EDUCATION_LEVELS) {
        if (String(candidateEducation || '').indexOf(key) >= 0) candLevel = Math.max(candLevel, EDUCATION_LEVELS[key]);
    }
    return { jdEduLevel: jdLevel, candEduLevel: candLevel, eduMet: candLevel >= jdLevel };
}

// 工作年限阶梯处罚：差距 >=3 年扣 20，1-3 年扣 10，<1 年扣 3
function evaluateExperience(candidateYears, jdMinExp, jdMaxExp) {
    var expYears = parseFloat(candidateYears) || 0;
    var minExp = parseFloat(jdMinExp) || 0;
    var maxExp = parseFloat(jdMaxExp) || 99;
    var expMet = expYears >= minExp && expYears <= maxExp;
    var expGap = minExp - expYears;
    var expPenalty = 0;
    if (!expMet && expGap > 0) expPenalty = (expGap >= 3) ? 20 : (expGap >= 1 ? 10 : 3);
    return { expYears: expYears, minExp: minExp, maxExp: maxExp, expMet: expMet, expGap: expGap, expPenalty: expPenalty };
}

function evaluateAge(candidateAge, jdMinAge, jdMaxAge) {
    var age = parseFloat(candidateAge) || 0;
    var minAge = parseFloat(jdMinAge) || 0;
    var maxAge = parseFloat(jdMaxAge) || 99;
    var ageUnderMin = age > 0 && age < minAge;
    return { age: age, minAge: minAge, maxAge: maxAge, ageUnderMin: ageUnderMin, ageOverMax: age > maxAge, ageMet: !ageUnderMin };
}

// 职级档次索引：内置档位 + 语义对照表（"key → 别名1、别名2"）补充
function createRankLevelResolver(semanticLevelText, baseLevels) {
    var rankLevels = Object.assign({}, baseLevels || DEFAULT_RANK_LEVELS);
    if (semanticLevelText) {
        String(semanticLevelText).split('\n').forEach(function(line) {
            var parts = line.split(' → ');
            var key = parts[0];
            var values = (parts[1] || '').split('、');
            if (!rankLevels[key]) rankLevels[key] = 3;
            values.forEach(function(value) { if (value && !rankLevels[value]) rankLevels[value] = rankLevels[key]; });
        });
    }
    function getLevelRank(text) {
        if (!text) return 0;
        var best = 0;
        for (var key in rankLevels) {
            if (text.indexOf(key) >= 0 && rankLevels[key] > best) best = rankLevels[key];
        }
        return best;
    }
    return { rankLevels: rankLevels, getLevelRank: getLevelRank };
}

// R4 砍除后的代码兜底：不调 LLM，直接按 R1 字段推出 4 个 meta 字段和 11 条 items
function buildFallbackDimensions(info) {
    var education = (info && info.education) || '';
    var educationScore = (education.indexOf('博') >= 0 || education.indexOf('硕') >= 0 || education.indexOf('本科') >= 0) ? 10
        : (education.indexOf('大专') >= 0 || education.indexOf('专科') >= 0) ? 5 : 0;
    var jobCount = parseInt(info && info.jobCount) || 0;
    var continuityScore = (jobCount === 0) ? 5 : (jobCount <= 3 ? 10 : (jobCount <= 5 ? 5 : 0));
    var avgTenure = parseFloat(info && info.avgTenure) || 0;
    var stability = avgTenure >= 2.5 ? 'stable' : (avgTenure >= 1.5 ? 'normal' : 'unstable');
    var dim = {
        items: FALLBACK_DIMENSION_ITEM_NAMES.map(function(name) { return { name: name, met: false }; }),
        continuityScore: continuityScore,
        educationScore: educationScore,
        // preferMet: 回放分析显示 LLM 91% 都拍 partial，保持 partial 默认值
        preferMet: 'partial',
        jobHoppingStability: stability,
    };
    dim.items[10].met = !!(info && info.spcMention);
    return dim;
}

// 用代码判定覆盖 items 中的关键项（LLM 判定不可靠的维度）
function applyItemMetOverrides(items, ctx) {
    return (items || []).map(function(it) {
        var prod = ctx.prod, func = ctx.func, info = ctx.info;
        if (it.name === '行业') it.met = ((prod && prod.matchLevel) !== 'Mismatch');
        if (it.name === '产品') it.met = ((prod && prod.matchLevel) === 'Match');
        if (it.name === '工作地点') { it.met = ctx.locationMet; it.jd = ctx.jdLocation; it.candidate = (info && info.workLocation) || ''; }
        if (it.name === '目标公司') { it.met = ctx.targetMet; it.jd = ctx.targetCompanies || '无要求'; it.candidate = ctx.candCompany; }
        if (it.name === '工作年限') { it.met = ctx.expMet; it.jd = ctx.jdMinExp + '-' + ctx.jdMaxExp + '年'; it.candidate = ctx.expYears + '年'; }
        if (it.name === '年龄') { it.met = ctx.ageMet; it.jd = ctx.jdMinAge + '-' + ctx.jdMaxAge + '岁'; it.candidate = ctx.age + '岁'; }
        if (it.name === '学历') { it.met = ctx.eduMet; it.jd = ctx.jdEdu; it.candidate = (info && info.education) || ''; }
        if (it.name === '职位') { if ((func && func.matchLevel) === 'Match') it.met = true; }
        if (it.name === '职级') { if (ctx.rankMet) it.met = true; }
        if (it.name === '跳槽频率') { if (!ctx.hasHoppingReq) it.met = true; }
        return it;
    });
}

module.exports = {
    DEFAULT_RANK_LEVELS,
    SCORE_LAYERED_RANK_LEVELS,
    applyItemMetOverrides,
    buildFallbackDimensions,
    createRankLevelResolver,
    createSseSender,
    evaluateAge,
    evaluateEducation,
    evaluateExperience,
    matchTargetCompany,
    matchWorkLocation,
    parseJdRequirements,
    parseTargetCompanyList,
};
