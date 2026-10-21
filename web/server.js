const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const mysql = require('mysql2/promise');
const { applyBroadSemiconductorCorrection, buildIndexedResumeText, createSemaphore, hydrateIndexedResumeInfo, industryMatchPct } = require('./scoring_helpers');
const { createScoringRequestLogger, closeScoringRequestLogger } = require('./scoring_request_logger');
const { createGpuScheduler } = require('./gpu_scheduler');
const { scoreCareerProfileRequest } = require('./dual-agent/application/scoring-service');
const { createCareerProfileGenerator } = require('./dual-agent/application/generation-service');
const DEFAULT_DUAL_AGENT_CONFIG = require('../config/jd_ai_product_manager_v1.json');
const DUAL_AGENT_CANARY_MODE = String(process.env.DUAL_AGENT_CANARY_MODE || 'off').toLowerCase();
const DUAL_AGENT_CANARY_PROJECT_IDS = new Set(String(process.env.DUAL_AGENT_CANARY_PROJECT_IDS || '')
    .split(/[,\s]+/).map(function(value) { return value.trim(); }).filter(Boolean));

const MODEL = process.env.VLLM_MODEL || '/root/vLLM/models/Qwen3-8B-AWQ';
const VLLM_BASE = process.env.VLLM_BASE || 'http://127.0.0.1:8000';
const PORT = process.env.PORT || 3000;
const INDEX_PATH = path.join(__dirname, 'index.html');
const BENCHMARK_PATH = path.join(__dirname, 'benchmark.html');
const LOGS_PATH = path.join(__dirname, 'logs.html');
const MONITOR_PATH = path.join(__dirname, 'monitor.html');
const TEST_CASES_PATH = path.join(__dirname, '..', 'test', 'resume_test_cases.json');
const DEFAULT_TEST_CASE_PATH = path.join(__dirname, '123.txt');
const SCORING_RULES_PATH = path.join(__dirname, '..', 'config', 'scoring_rules.json');
const PARSE_RULES_PATH = path.join(__dirname, '..', 'config', 'parse_rules.json');
const FEEDBACK_RULES_PATH = path.join(__dirname, '..', 'config', 'feedback_hard_rules.json');
const MAIN_PIPELINE_RULES_PATH = path.join(__dirname, '..', 'config', 'main_scoring_pipeline.json');
const PROMPT_RULES_PATH = path.join(__dirname, '..', 'config', 'prompt_rules.json');
const VLLM_LOG_PATH = process.env.VLLM_LOG_PATH || '/root/vLLM/logs/vllm-r1.log';
const SEMANTIC_MAPPINGS_TABLE = 'semantic_mappings';
const PROXY_BASE = process.env.PROXY_BASE || 'http://127.0.0.1:8000';
const RAG_BASE = process.env.RAG_BASE || 'http://127.0.0.1:8002';
const R1_CACHE_PROMPT_VERSION = process.env.R1_CACHE_PROMPT_VERSION || 'r1-v20260626-local-asc';
const DIRECT_VLLM_MAX_CONCURRENCY_ENV = parseInt(process.env.DIRECT_VLLM_MAX_CONCURRENCY || '30', 10);
const DIRECT_VLLM_MAX_CONCURRENCY = Number.isFinite(DIRECT_VLLM_MAX_CONCURRENCY_ENV) ? Math.max(1, DIRECT_VLLM_MAX_CONCURRENCY_ENV) : 30;
const AGENT_HEALTH_URL = process.env.AGENT_HEALTH_URL || 'http://127.0.0.1:3200/api/health';
const AGENT_LOAD_POLL_MS = Math.max(500, parseInt(process.env.AGENT_LOAD_POLL_MS || '2000', 10) || 2000);
const GPU_SCHEDULER_ENABLED = String(process.env.GPU_SCHEDULER_ENABLED || 'true').toLowerCase() !== 'false';
const directVllmSemaphore = createSemaphore(DIRECT_VLLM_MAX_CONCURRENCY);
const gpuScheduler = createGpuScheduler({
    enabled: GPU_SCHEDULER_ENABLED,
    normalMax: DIRECT_VLLM_MAX_CONCURRENCY,
    activeMax: parseInt(process.env.AGENT_ACTIVE_SCORING_CONCURRENCY || '20', 10),
    busyMax: parseInt(process.env.AGENT_BUSY_SCORING_CONCURRENCY || '16', 10),
    queuedMax: parseInt(process.env.AGENT_QUEUED_SCORING_CONCURRENCY || '8', 10),
    criticalMax: parseInt(process.env.AGENT_CRITICAL_SCORING_CONCURRENCY || '4', 10),
    hysteresisMs: parseInt(process.env.GPU_SCHEDULER_HYSTERESIS_MS || '30000', 10),
    recoveryIntervalMs: parseInt(process.env.GPU_SCHEDULER_RECOVERY_INTERVAL_MS || '15000', 10),
    recoveryStep: parseInt(process.env.GPU_SCHEDULER_RECOVERY_STEP || '4', 10),
});
const scoringConcurrencyState = {
    agentActive: 0,
    agentQueued: 0,
    agentMetrics: {},
    lastHealthError: null,
};
const instrumentScoringRequest = createScoringRequestLogger();
const R1_INDEXED_PROMPT_SUFFIX = '\n\n【经历原文定位模式】\n输入简历每行带有[n]行号。experiences中不要生成description原文，改为输出descriptionLineRange:[startLine,endLine]，范围必须覆盖该段公司的职位、时间和完整职责，且不得包含下一段工作经历。company/title必须能在输入原文中找到。其他字段保持不变。';

async function refreshScoringConcurrency() {
    try {
        var response = await fetch(AGENT_HEALTH_URL, {
            signal: AbortSignal.timeout(Math.min(AGENT_LOAD_POLL_MS, 1500))
        });
        if (!response.ok) throw new Error('Agent health status ' + response.status);
        var health = await response.json();
        var model = health.model_execution || {};
        scoringConcurrencyState.agentActive = Number(model.active || 0);
        scoringConcurrencyState.agentQueued = Number(model.queued || 0);
        scoringConcurrencyState.agentMetrics = model;
        scoringConcurrencyState.lastHealthError = null;
        var before = directVllmSemaphore.stats().max;
        var schedulerState = gpuScheduler.update(model);
        if (schedulerState.currentMax !== before) {
            directVllmSemaphore.setMax(schedulerState.currentMax);
            console.log('[gpu-scheduler] pressure=' + schedulerState.pressure
                + ' scoring=' + before + '->' + schedulerState.currentMax
                + ' active=' + scoringConcurrencyState.agentActive
                + ' queued=' + scoringConcurrencyState.agentQueued
                + ' arrivals10s=' + Number(model.arrivals_10s || 0)
                + ' oldestQueueMs=' + Number(model.oldest_queue_ms || 0)
                + ' p95Ms5m=' + Number(model.p95_ms_5m || 0)
                + ' timeouts5m=' + Number(model.timeouts_5m || 0));
        }
    } catch (error) {
        scoringConcurrencyState.lastHealthError = String(error.message || error);
    }
}

setInterval(refreshScoringConcurrency, AGENT_LOAD_POLL_MS).unref();
refreshScoringConcurrency();

function indexedR1SystemPrompt(basePrompt) {
    return String(basePrompt || '')
        .replace('description 该段工作描述(简历原文摘录，120字内，包含职责动词如"负责/主导/参与"等)', 'descriptionLineRange 该段经历在带行号原文中的闭区间[startLine,endLine]')
        .replace('"description":""', '"descriptionLineRange":[0,0]')
        + R1_INDEXED_PROMPT_SUFFIX;
}

function indexedR1UserPrompt(resumeText) {
    return '按行号提取简历信息：\n\n' + buildIndexedResumeText(resumeText, 8000).indexedText;
}

function finalizeIndexedR1(info, resumeText) {
    return hydrateIndexedResumeInfo(info || {}, resumeText);
}
const RANK_LEVELS_OVERVIEW = [
    { level: 1, names: ['初级', '初级工程师', '助理工程师', 'Junior'], note: '入门/助理级' },
    { level: 2, names: ['工程师', 'Engineer'], note: '独立贡献者基础档' },
    { level: 3, names: ['高级工程师', 'Senior Engineer'], note: '高级工程师档' },
    { level: 4, names: ['资深工程师', 'Staff Engineer', '主管', 'Team Lead'], note: '资深/一线负责人' },
    { level: 5, names: ['专家', '经理', 'Manager'], note: '专家/经理档' },
    { level: 6, names: ['高级经理', 'Senior Manager', '副总监'], note: '高级经理/副总监档' },
    { level: 7, names: ['总监', 'Director'], note: '总监档' },
    { level: 8, names: ['高级总监', '总经理', 'GM'], note: '高级总监/总经理档' },
    { level: 9, names: ['副总裁', 'VP'], note: 'VP档' },
    { level: 10, names: ['总裁', 'President'], note: '最高管理层' },
];

const SCORE_LAYERED_R1_PROMPT_DEFAULT = '你是简历信息提取专家。输出紧凑JSON（无空格无换行），不要额外文字。\n\n' +
    '提取要点：\n' +
    '- 行业：从公司业务/产品领域推断\n' +
    '- mainProduct：最近工作核心产品名，20字内\n' +
    '- mainProductDetail：1句话描述产品做什么，50字内\n' +
    '- mainFunction：核心职能方向（非Title），15字内\n' +
    '- mainFunctionDetail：职能内容+技术栈，50字内\n' +
    '- otherProducts：历史其他产品，最多5个\n' +
    '- experiences：按时间倒序的工作经历数组，最多5段，每段含：\n' +
    '  · company公司名、title职位\n' +
    '  · start/end 起止时间(YYYY-MM 格式；end为"至今"也可)\n' +
    '  · description 该段工作描述(简历原文摘录，120字内，包含职责动词如"负责/主导/参与"等)\n' +
    '- 无法确定填"未知"\n\n' +
    'JSON格式：{"industry":"","mainProduct":"","mainProductDetail":"","otherProducts":[],"mainFunction":"","mainFunctionDetail":"","totalYears":0,"age":0,"latestCompany":"","latestPosition":"","education":"","school":"","jobCount":0,"avgTenure":0,"hasGap":false,"spcMention":false,"workLocation":"","willingToRelocate":false,"experiences":[{"company":"","title":"","start":"","end":"","description":""}]}';

const SCORE_LAYERED_R2_PROMPT_DEFAULT = '你是产品匹配判断专家。\n' +
    '【产品方向边界】\n' +
    '- 同一大方向：三电/电驱/电控/电源/车载电子；机器人：本体/控制器/伺服/减速器；半导体：前道/后道/封测\n' +
    '- JD产品仅为宽泛父类（如半导体芯片/芯片/集成电路）时，DRAM/NVM/MEMS/SiC/GaN/量子芯片等具体器件不得仅因名称不同判different；应结合PIE/工艺整合/良率职责判exact或adjacent，6/8寸、前后道等差异写入missingMustHave\n' +
    '- 不同方向（必判 Mismatch）：底盘≠三电、自动驾驶≠通用软件、汽车电子≠消费电子、工业电源≠车载电源\n' +
    '- 细分产品必须严格区分：感知≠规划/控制，耳鼻喉≠口腔，高速接口≠低速MCU外设，湿法/WET≠纯光刻，12寸≠8寸/6寸，EMB夹紧力估计≠一般制动/底盘算法\n' +
    '- 仅提及产品名无对应工作内容 → 不匹配；目标公司+职位完全对应可适度放宽\n' +
    '【主线规则】非主线经历（is_main=false）最高 10 分；边缘经历计 0 分\n' +
    '【对照表使用】候选人产品名可能与 JD 不同，参考下方对照表\n' +
    '【关系字段】relation只能是 exact/adjacent/broad_only/different/unknown：exact=同一细分产品且有主线证据；adjacent=相邻细分但非同一对象；broad_only=只有大行业/大方向相同；different=核心对象不同；unknown=证据不足。JD明确必须项缺少直接证据时写入missingMustHave。\n' +
    '\n评分：产品主线+工作内容+行业匹配=20；产品+内容不匹配=10；仅提及=5；不匹配=0\n' +
    '多产品：1条不扣；2条-5；≥3条-10。连续性：近1年主线不扣；新切入-5；跨域-10\n' +
    '输出JSON（reasoning限20字）：{"productScore":分,"matchLevel":"Match/Partial/Mismatch","relation":"exact/adjacent/broad_only/different/unknown","mismatchType":"none/product_boundary/missing_must_have/insufficient_evidence/non_mainline","missingMustHave":[],"evidence":"简短证据","reasoning":"简短依据","multiProductDeduct":扣分,"continuityDeduct":扣分}';

const SCORE_LAYERED_R3_PROMPT_DEFAULT = '你是职能匹配判断专家。\n' +
    '【职能分类边界（跨大类必判 Mismatch）】\n' +
    '- 研发类：软件/硬件/系统/测试/仿真/算法/机械结构\n' +
    '- To C 营销类：区域销售/渠道管理/产品规划/产品营销/用户运营\n' +
    '- 职能类：HR/财务/行政（不与研发、营销混淆）\n' +
    '- 研发内部错配（硬件≠软件、测试≠算法）最高 10 分\n' +
    '- 职能细分必须严格区分：设备维护≠工艺开发，项目管理/成本管理≠性能开发，应用策略≠AUTOSAR底层/集成，产品规划/区域销售≠产品营销总监\n' +
    '【主线规则】非主线经历不得标 Match，最高 10 分\n' +
    '【对照表使用】参考下方对照表判断相邻职能\n' +
    '【关系字段】relation只能是 exact/adjacent/broad_only/different/unknown：exact=同一职能且主线；adjacent=相邻职能；broad_only=仅同大类；different=核心职责不同；unknown=证据不足。JD明确必须项缺少直接证据时写入missingMustHave。\n' +
    '\n评分：主线职能完全匹配=20；相邻=10；次要参与=5；边缘=0\n' +
    '输出JSON（reasoning限20字）：{"functionScore":分,"matchLevel":"Match/Partial/Mismatch","relation":"exact/adjacent/broad_only/different/unknown","mismatchType":"none/function_boundary/missing_must_have/insufficient_evidence/non_mainline","missingMustHave":[],"evidence":"简短证据","reasoning":"简短依据"}';
function defaultMainPipelineRules() {
    return {
        version: 'main-pipeline-v1',
        enabled: true,
        updated_at: '',
        layer0: {
            threshold: 70,
            borderlinePartialThreshold: 50,
            mismatchScore: 30,
            weights: { product: 1, function: 1, rank: 1, industry: 1 },
            rankUnknownPct: 0,
            rankOneLevelBelowPct: 50
        },
        gate: { mustMismatchBelowPct: 30, partialBelowPct: 60, partialCap: 59, mismatchCap: 30 },
        experience: {
            underGapSoftYears: 1,
            underGapSevereYears: 3,
            minorPenalty: 3,
            underPenalty: 10,
            severeUnderPenalty: 20,
            overMaxEnabled: false,
            overMaxSoftYears: 1,
            overMaxPenalty: 5
        },
        missingItems: { deductEach: 3, capAtLeastOne: 95, capAtLeastThree: 79 },
        layer1: { requireExperience: true, requireAge: true, requireEducation: true, requireRank: true, skipBonusWhenFailed: true },
        bonus: {
            targetCompanyWithList: 20,
            targetCompanyWithoutList: 10,
            preferAll: 10,
            preferPartial: 5,
            stable: 5,
            normalStability: 2,
            productFunctionBothMatch: 5,
            locationMatch: 5
        },
        recommendation: [
            { min: 80, label: '强烈推荐' },
            { min: 60, label: '推荐' },
            { min: 50, label: '需电话确认' },
            { min: 40, label: '需人工查看' },
            { min: 20, label: '不建议联系' },
            { min: 0, label: '不需要联系' }
        ]
    };
}

function mergeMainPipelineRules(base, override) {
    if (!override || typeof override !== 'object') return base;
    var out = JSON.parse(JSON.stringify(base));
    function num(section, key, min, max) {
        if (override[section] && typeof override[section][key] === 'number' && isFinite(override[section][key])) {
            out[section][key] = Math.max(min, Math.min(max, override[section][key]));
        }
    }
    function bool(section, key) {
        if (override[section] && typeof override[section][key] === 'boolean') out[section][key] = override[section][key];
    }
    if (typeof override.version === 'string') out.version = override.version;
    if (typeof override.enabled === 'boolean') out.enabled = override.enabled;
    if (typeof override.updated_at === 'string') out.updated_at = override.updated_at;
    ['product','function','rank','industry'].forEach(function(k) {
        if (override.layer0 && override.layer0.weights && typeof override.layer0.weights[k] === 'number' && isFinite(override.layer0.weights[k])) {
            out.layer0.weights[k] = Math.max(0, Math.min(10, override.layer0.weights[k]));
        }
    });
    num('layer0', 'threshold', 0, 100); num('layer0', 'borderlinePartialThreshold', 0, 100); num('layer0', 'mismatchScore', 0, 100); num('layer0', 'rankUnknownPct', 0, 100); num('layer0', 'rankOneLevelBelowPct', 0, 100);
    num('gate', 'mustMismatchBelowPct', 0, 100); num('gate', 'partialBelowPct', 0, 100); num('gate', 'partialCap', 0, 100); num('gate', 'mismatchCap', 0, 100);
    num('experience', 'underGapSoftYears', 0, 20); num('experience', 'underGapSevereYears', 0, 30); num('experience', 'minorPenalty', 0, 100); num('experience', 'underPenalty', 0, 100); num('experience', 'severeUnderPenalty', 0, 100); num('experience', 'overMaxSoftYears', 0, 30); num('experience', 'overMaxPenalty', 0, 100); bool('experience', 'overMaxEnabled');
    num('missingItems', 'deductEach', 0, 100); num('missingItems', 'capAtLeastOne', 0, 100); num('missingItems', 'capAtLeastThree', 0, 100);
    ['requireExperience','requireAge','requireEducation','requireRank','skipBonusWhenFailed'].forEach(function(k) { bool('layer1', k); });
    ['targetCompanyWithList','targetCompanyWithoutList','preferAll','preferPartial','stable','normalStability','productFunctionBothMatch','locationMatch'].forEach(function(k) { num('bonus', k, 0, 100); });
    if (Array.isArray(override.recommendation)) {
        var rec = override.recommendation.filter(function(r) { return r && typeof r.min === 'number' && typeof r.label === 'string'; })
            .map(function(r) { return { min: Math.max(0, Math.min(100, r.min)), label: r.label.slice(0, 20) }; })
            .sort(function(a, b) { return b.min - a.min; });
        if (rec.length) out.recommendation = rec;
    }
    return out;
}

// 规则文件加载失败时的日志去重: path -> 上次已打印的失败特征
var ruleLoadFailureSignatures = {};
function logRuleLoadFailure(filePath, error, keptCache) {
    var signature = error && error.code === 'ENOENT' ? 'missing' : 'error:' + (error && error.message);
    if (ruleLoadFailureSignatures[filePath] === signature) return;
    ruleLoadFailureSignatures[filePath] = signature;
    var fallback = keptCache ? '沿用上次加载成功的规则' : '回退到内置默认规则';
    if (signature === 'missing') {
        console.warn('[rules] 规则文件不存在 ' + filePath + ', ' + fallback);
    } else {
        console.error('[rules] 规则文件加载失败 ' + filePath + ', ' + fallback + ': ' + (error && error.message));
    }
}
function clearRuleLoadFailure(filePath) {
    if (ruleLoadFailureSignatures[filePath]) delete ruleLoadFailureSignatures[filePath];
}

var mainPipelineRulesCache = null;
var mainPipelineRulesMtime = 0;
function loadMainPipelineRules() {
    var defaults = defaultMainPipelineRules();
    try {
        var st = fs.statSync(MAIN_PIPELINE_RULES_PATH);
        if (mainPipelineRulesCache && st.mtimeMs === mainPipelineRulesMtime) return mainPipelineRulesCache;
        var parsed = JSON.parse(fs.readFileSync(MAIN_PIPELINE_RULES_PATH, 'utf8'));
        mainPipelineRulesCache = mergeMainPipelineRules(defaults, parsed);
        mainPipelineRulesMtime = st.mtimeMs;
        clearRuleLoadFailure(MAIN_PIPELINE_RULES_PATH);
        return mainPipelineRulesCache;
    } catch (e) {
        // 文件损坏时不要用默认值覆盖已加载成功的规则, 否则线上评分口径会被静默改写
        logRuleLoadFailure(MAIN_PIPELINE_RULES_PATH, e, !!mainPipelineRulesCache && e.code !== 'ENOENT');
        if (mainPipelineRulesCache && e.code !== 'ENOENT') return mainPipelineRulesCache;
        mainPipelineRulesCache = defaults;
        mainPipelineRulesMtime = 0;
        return mainPipelineRulesCache;
    }
}

function saveMainPipelineRules(update) {
    var merged = mergeMainPipelineRules(defaultMainPipelineRules(), update || {});
    merged.updated_at = new Date().toISOString().replace('Z', '+08:00');
    try {
        if (fs.existsSync(MAIN_PIPELINE_RULES_PATH)) {
            fs.copyFileSync(MAIN_PIPELINE_RULES_PATH, MAIN_PIPELINE_RULES_PATH + '.bak');
        }
    } catch (e) {
        console.error('[rules] 备份失败 ' + MAIN_PIPELINE_RULES_PATH + '.bak, 继续写入新规则: ' + e.message);
    }
    fs.writeFileSync(MAIN_PIPELINE_RULES_PATH, JSON.stringify(merged, null, 2), 'utf8');
    mainPipelineRulesCache = merged;
    try { mainPipelineRulesMtime = fs.statSync(MAIN_PIPELINE_RULES_PATH).mtimeMs; } catch(e) {
        console.error('[rules] 写入后读取 mtime 失败 ' + MAIN_PIPELINE_RULES_PATH + ': ' + e.message);
        mainPipelineRulesMtime = Date.now();
    }
    return merged;
}

function defaultPromptRules() {
    return {
        version: 'prompt-rules-v1',
        updated_at: '',
        prompts: {
            'score_layered.r1.system': {
                id: 'score_layered.r1.system', module: 'score_layered', name: 'R1 简历信息提取智能体', role: 'system', scope: '主评分链路 /api/score-layered', enabled: true, core: true,
                description: '提取简历结构化字段和 experiences。修改后可能需要同步更新 R1_CACHE_PROMPT_VERSION 或清理 R1 缓存。',
                content: SCORE_LAYERED_R1_PROMPT_DEFAULT, default_content: SCORE_LAYERED_R1_PROMPT_DEFAULT
            },
            'score_layered.r2.system': {
                id: 'score_layered.r2.system', module: 'score_layered', name: 'R2 产品匹配判断智能体', role: 'system', scope: '主评分链路 /api/score-layered', enabled: true, core: true,
                description: '判断产品 Match/Partial/Mismatch；产品语义词库会在运行时动态拼接。',
                content: SCORE_LAYERED_R2_PROMPT_DEFAULT, default_content: SCORE_LAYERED_R2_PROMPT_DEFAULT
            },
            'score_layered.r3.system': {
                id: 'score_layered.r3.system', module: 'score_layered', name: 'R3 职能匹配判断智能体', role: 'system', scope: '主评分链路 /api/score-layered', enabled: true, core: true,
                description: '判断职能 Match/Partial/Mismatch；职能语义词库会在运行时动态拼接。',
                content: SCORE_LAYERED_R3_PROMPT_DEFAULT, default_content: SCORE_LAYERED_R3_PROMPT_DEFAULT
            }
        }
    };
}

function mergePromptRules(parsed) {
    var defaults = defaultPromptRules();
    var out = JSON.parse(JSON.stringify(defaults));
    parsed = parsed && typeof parsed === 'object' ? parsed : {};
    if (typeof parsed.version === 'string') out.version = parsed.version;
    if (typeof parsed.updated_at === 'string') out.updated_at = parsed.updated_at;
    var prompts = parsed.prompts || {};
    Object.keys(prompts).forEach(function(id) {
        var p = prompts[id] || {};
        var base = out.prompts[id] || { id: id, module: p.module || 'custom', name: p.name || id, role: p.role || 'system', scope: p.scope || '自定义', enabled: true, core: false, description: '', content: '', default_content: '' };
        out.prompts[id] = Object.assign({}, base, {
            id: id,
            module: typeof p.module === 'string' ? p.module : base.module,
            name: typeof p.name === 'string' ? p.name : base.name,
            role: typeof p.role === 'string' ? p.role : base.role,
            scope: typeof p.scope === 'string' ? p.scope : base.scope,
            enabled: typeof p.enabled === 'boolean' ? p.enabled : base.enabled,
            core: typeof p.core === 'boolean' ? p.core : base.core,
            description: typeof p.description === 'string' ? p.description : base.description,
            content: typeof p.content === 'string' ? p.content : base.content,
            default_content: typeof p.default_content === 'string' ? p.default_content : base.default_content
        });
    });
    return out;
}

var promptRulesCache = null;
var promptRulesMtime = 0;
function loadPromptRules() {
    try {
        var st = fs.statSync(PROMPT_RULES_PATH);
        if (promptRulesCache && st.mtimeMs === promptRulesMtime) return promptRulesCache;
        var parsed = JSON.parse(fs.readFileSync(PROMPT_RULES_PATH, 'utf8'));
        promptRulesCache = mergePromptRules(parsed);
        promptRulesMtime = st.mtimeMs;
        clearRuleLoadFailure(PROMPT_RULES_PATH);
        return promptRulesCache;
    } catch (e) {
        logRuleLoadFailure(PROMPT_RULES_PATH, e, !!promptRulesCache && e.code !== 'ENOENT');
        if (promptRulesCache && e.code !== 'ENOENT') return promptRulesCache;
        promptRulesCache = mergePromptRules({});
        promptRulesMtime = 0;
        return promptRulesCache;
    }
}

function savePromptRules(update) {
    var merged = mergePromptRules(update || {});
    merged.updated_at = new Date().toISOString().replace('Z', '+08:00');
    backupFileSafe(PROMPT_RULES_PATH);
    fs.writeFileSync(PROMPT_RULES_PATH, JSON.stringify(merged, null, 2), 'utf8');
    promptRulesCache = merged;
    try { promptRulesMtime = fs.statSync(PROMPT_RULES_PATH).mtimeMs; } catch(e) {
        console.error('[rules] 写入后读取 mtime 失败 ' + PROMPT_RULES_PATH + ': ' + e.message);
        promptRulesMtime = Date.now();
    }
    return merged;
}

function getPromptRuleContent(id, fallback, rules) {
    rules = rules || loadPromptRules();
    var p = rules.prompts && rules.prompts[id];
    if (p && p.enabled !== false && typeof p.content === 'string' && p.content.trim()) return p.content;
    return fallback;
}

function extractJSONLoose(text) {
    var cleaned = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    var codeBlock = cleaned.match(/```json\s*([\s\S]*?)```/);
    if (codeBlock) { try { return JSON.parse(codeBlock[1].trim()); } catch(e) {} }
    var matches = cleaned.match(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g);
    if (matches && matches.length) {
        for (var i = matches.length - 1; i >= 0; i--) {
            try { return JSON.parse(matches[i]); } catch(e) {}
        }
    }
    var m = cleaned.match(/\{[\s\S]*\}/);
    if (m) { try { return JSON.parse(m[0]); } catch(e) {} }
    // 所有候选都解析失败: 调用方只能拿到 null, 这里保留原文片段方便定位模型输出问题
    console.warn('[extractJSONLoose] 未能从模型输出中解析出 JSON (len=' + cleaned.length + '): ' + cleaned.slice(0, 200));
    return null;
}

// 关键轮次的模型输出必须能解析成 JSON: 解析不出时直接报错,
// 否则会以“各项 0 分”的形式静默产出一个看起来正常的评分结果
function requireExtractedJSON(round, rawText, parsed) {
    if (parsed && typeof parsed === 'object') return parsed;
    throw new Error(round + ' 模型输出无法解析为 JSON: ' + String(rawText || '').replace(/\s+/g, ' ').slice(0, 200));
}

function callModelNonStreamGlobal(sysPrompt, userPrompt, maxTok, options) {
    options = options || {};
    return directVllmSemaphore.run(() => new Promise((resolve, reject) => {
        var roundCap = maxTok || 2048;
        var payload = {
            model: MODEL,
            messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }],
            stream: false,
            max_tokens: roundCap,
            temperature: (typeof options.temperature === 'number') ? options.temperature : 0,
            frequency_penalty: 0.3,
            chat_template_kwargs: { enable_thinking: false },
        };
        if (payload.temperature === 0) payload.seed = 42;
        var payloadStr = JSON.stringify(payload);
        var url = new URL(VLLM_BASE + '/v1/chat/completions');
        var llmReq = http.request({
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payloadStr) },
            timeout: options.timeoutMs || 240000,
        }, (llmRes) => {
            var d = '';
            llmRes.on('data', c => d += c);
            llmRes.on('end', () => {
                if (llmRes.statusCode < 200 || llmRes.statusCode >= 300) {
                    return reject(new Error('vLLM status ' + llmRes.statusCode + ': ' + d.slice(0, 300)));
                }
                try {
                    var j = JSON.parse(d);
                    resolve((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '');
                } catch(e) {
                    reject(new Error('vLLM response parse failed'));
                }
            });
        });
        llmReq.on('error', reject);
        llmReq.on('timeout', () => llmReq.destroy(new Error('vLLM request timeout')));
        llmReq.write(payloadStr);
        llmReq.end();
    }));
}

function readJsonFileSafe(filePath) {
    try {
        var parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        clearRuleLoadFailure(filePath);
        return parsed;
    } catch(e) {
        logRuleLoadFailure(filePath, e, false);
        return {};
    }
}

// 读取待更新的规则文件: 文件不存在视为空对象, 但读取/解析失败必须抛出,
// 否则一次只带部分字段的 PUT 会静默丢掉磁盘上已有的规则
function readRulesForUpdate(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
        if (e.code === 'ENOENT') return {};
        throw new Error('现有规则文件不可读或格式错误 ' + filePath + ': ' + e.message);
    }
}

function backupFileSafe(filePath) {
    try { if (fs.existsSync(filePath)) fs.copyFileSync(filePath, filePath + '.bak'); } catch(e) {
        console.error('[rules] 备份失败 ' + filePath + '.bak, 继续写入新内容: ' + e.message);
    }
}

function buildPromptRulesList() {
    var scoring = readJsonFileSafe(SCORING_RULES_PATH);
    var parseRules = readJsonFileSafe(PARSE_RULES_PATH);
    var registry = loadPromptRules();
    var rows = [
        { id: 'parse.rules', name: '解析规则 parse_rules.rules', module: 'parse', source: 'config/parse_rules.json', role: 'system', scope: '简历解析', enabled: parseRules.enabled !== false, core: true, editable: true, deletable: false, description: 'R1 解析规则文件中的 rules 字段。', content: parseRules.rules || '', default_content: '' },
        { id: 'scoring.system_prompt', name: '匹配规则 system_prompt', module: 'scoring', source: 'config/scoring_rules.json', role: 'system', scope: '规则注入/匹配判断', enabled: scoring.enabled !== false, core: true, editable: true, deletable: false, description: 'scoring_rules.json 的 system_prompt 字段。', content: scoring.system_prompt || '', default_content: '' },
        { id: 'scoring.rules', name: '匹配规则 scoring_rules.rules', module: 'scoring', source: 'config/scoring_rules.json', role: 'rules', scope: '规则注入/匹配判断', enabled: scoring.enabled !== false, core: true, editable: true, deletable: false, description: 'scoring_rules.json 的 rules 字段。', content: scoring.rules || '', default_content: '' }
    ];
    Object.keys(registry.prompts || {}).sort().forEach(function(id) {
        var p = registry.prompts[id];
        rows.push(Object.assign({}, p, { source: 'config/prompt_rules.json', editable: true, deletable: !p.core, content_length: (p.content || '').length }));
    });
    rows.forEach(function(r) { r.content_length = (r.content || '').length; r.updated_at = r.updated_at || registry.updated_at || scoring.updated_at || parseRules.updated_at || ''; });
    return { version: registry.version, updated_at: registry.updated_at, data: rows };
}
async function buildPromptRulesListWithNexis() {
    var result = buildPromptRulesList();
    try {
        const [rows] = await mysqlPool.execute('SELECT id, name, description, category, content, required_variables, status, app_id, create_by, create_time, update_by, update_time FROM prompt_template ORDER BY update_time DESC, create_time DESC LIMIT 1000');
        rows.forEach(function(r) {
            result.data.push({
                id: 'nexisos.' + r.id,
                original_id: String(r.id),
                name: r.name || ('NexisOS Prompt ' + r.id),
                module: 'nexisos:' + (r.category || 'uncategorized'),
                source: 'nexisos.prompt_template',
                role: 'template',
                scope: 'NexisOS /prompt-management',
                enabled: Number(r.status || 0) === 0,
                core: false,
                editable: true,
                deletable: true,
                description: r.description || '',
                content: r.content || '',
                default_content: '',
                content_length: (r.content || '').length,
                required_variables: r.required_variables || '',
                app_id: r.app_id || '',
                updated_at: r.update_time || r.create_time || '',
                create_by: r.create_by || '',
                update_by: r.update_by || ''
            });
        });
    } catch (e) {
        console.error('[prompt-rules] NexisOS prompt_template 查询失败: ' + e.message);
        result.nexisos_error = e.message;
    }
    return result;
}
function recommendationLabel(score, rules) {
    var rec = (rules && rules.recommendation) || defaultMainPipelineRules().recommendation;
    for (var i = 0; i < rec.length; i++) {
        if (score >= rec[i].min) return rec[i].label;
    }
    return '不需要联系';
}

function buildRankRulesOverview() {
    var mainRules = loadMainPipelineRules();
    return {
        pipelineRules: [
            { stage: 'R1 简历信息提取', rule: '提取 industry/mainProduct/mainFunction/totalYears/age/latestCompany/latestPosition/education/jobCount/avgTenure/workLocation/spcMention/experiences。抽取质量会影响后续所有代码兜底。', deduction: '无直接扣分，但字段缺失会导致工作年限、年龄、职级、地点、SPC 等后续项不通过。' },
            { stage: 'R2 产品匹配', rule: '模型判断产品 Match/Partial/Mismatch；近3年无主线经历时 productScore 最高 cap 到 10，Match 降为 Partial。目标公司+职能 Match 时产品可被提升为 Match。', deduction: 'productScore 通常 20/10/0；产品 Mismatch 会进入 gatePath=Mismatch；missingItems 可每项扣 3 分并触发封顶。' },
            { stage: 'R3 职能匹配', rule: '模型判断职能 Match/Partial/Mismatch；近3年无主线经历时 functionScore 最高 cap 到 10，Match 降为 Partial。职位项可通过 function Match 兜底。', deduction: 'functionScore 通常 20/10/0；职能 Mismatch 会进入 gatePath=Mismatch。' },
            { stage: '主线经历判定', rule: '用最近3年 experiences 与 JD 产品/职能/目标公司做 JS 判定；mainLineCount=0 会压低产品/职能。', deduction: '无清晰主线时 productScore/functionScore cap 10，并写入原因。' },
            { stage: '工作年限', rule: '当前最低年限 minExp、最高年限 maxExp；低于最低超过 ' + mainRules.experience.underGapSoftYears + ' 年为不达标；' + (mainRules.experience.overMaxEnabled ? ('超过最高超过 ' + mainRules.experience.overMaxSoftYears + ' 年也判不达标。') : '超过最高年限当前不作为不达标。'), deduction: '低于最低：差距>=' + mainRules.experience.underGapSevereYears + ' 扣' + mainRules.experience.severeUnderPenalty + '，否则扣' + mainRules.experience.underPenalty + '；边界轻扣' + mainRules.experience.minorPenalty + '；超过最高扣' + mainRules.experience.overMaxPenalty + '。expMet=false 会使 Layer1 不通过。' },
            { stage: '年龄', rule: 'age 必须在 minAge-maxAge 之间。', deduction: 'ageMet=false 会使 Layer1 不通过；本身无额外分值扣减，但会计入 missingItems。' },
            { stage: '学历', rule: '学历按 高中/中专=1，大专/专科=2，本科=3，硕士=4，博士=5 比较。', deduction: 'educationScore 本科及以上 10，大专/专科 5，否则 0；eduMet=false 会使 Layer1 不通过。' },
            { stage: '职级', rule: '当前用 JD 职级/职位名称 与 候选人 latestPosition/mainFunction 做关键词档位比较。jdRankLevel=0 或 candRankLevel>=jdRankLevel 才通过。', deduction: 'rankMet=false 会使 Layer1 不通过；Layer0 中 rankPct 可能为 0/50/100，影响是否锁30。' },
            { stage: '地点', rule: '候选人 workLocation 与 JD 工作城市/地点匹配，或 willingToRelocate=true。', deduction: 'locationMet=false 进入 missingItems；每个 missingItem 在非 Mismatch 下扣 3 分。' },
            { stage: '目标公司', rule: '候选人 latestCompany 命中 targetCompanies 则 targetMet=true；若没有目标公司要求则默认通过。', deduction: '目标公司不匹配进入 missingItems；命中且 Layer1 通过时可加 20 分。' },
            { stage: 'SPC技能', rule: '依赖 R1 的 spcMention 字段。', deduction: 'spcMention=false 进入 missingItems；在非 Mismatch 下每项扣 3 分。' },
            { stage: 'Layer0 门槛', rule: 'Layer0 = weightedAvg(prodPct, funcPct, rankPct, industryPct)。prod/func Match=100，Partial=50，Mismatch=0；rank 通过=100，低一档=' + mainRules.layer0.rankOneLevelBelowPct + '，未知=' + mainRules.layer0.rankUnknownPct + '。', deduction: 'Layer0 < ' + mainRules.layer0.threshold + '：gatePath=Mismatch，finalScore=' + mainRules.layer0.mismatchScore + '，并追加产品/职能不匹配原因。' },
            { stage: 'GatePath', rule: 'Layer0 通过后：产品或职能 Mismatch、mustPct<' + mainRules.gate.mustMismatchBelowPct + ' => Mismatch；mustPct<' + mainRules.gate.partialBelowPct + ' 或产品/职能非 Match => Partial；否则 Match。', deduction: 'Partial 最终分 cap ' + mainRules.gate.partialCap + '；Mismatch 最终分 cap ' + mainRules.gate.mismatchCap + '。' },
            { stage: '基础分', rule: 'baseScore = productScore + functionScore + continuityScore + educationScore。continuityScore 按 jobCount：0=>5，<=3=>10，<=5=>5，否则0。', deduction: '基础分天然受产品/职能/稳定性/学历影响。' },
            { stage: '加分项', rule: '按配置决定 Layer1 失败是否跳过加分；当前 skipBonusWhenFailed=' + mainRules.layer1.skipBonusWhenFailed + '。目标公司、偏好、稳定性、产品职能、地点均可配置分值。', deduction: '目标公司有列表 +' + mainRules.bonus.targetCompanyWithList + '；无列表 +' + mainRules.bonus.targetCompanyWithoutList + '；prefer all +' + mainRules.bonus.preferAll + '/partial +' + mainRules.bonus.preferPartial + '；稳定 +' + mainRules.bonus.stable + '/普通 +' + mainRules.bonus.normalStability + '；产品职能均 Match +' + mainRules.bonus.productFunctionBothMatch + '；地点 +' + mainRules.bonus.locationMatch + '。' },
            { stage: '缺失项扣分', rule: 'missingItems 包括未满足的工作年限、年龄、职级、职位、跳槽频率、工作地点、目标公司、SPC等。', deduction: 'gatePath 非 Mismatch 时，每个 missingItem 扣 ' + mainRules.missingItems.deductEach + ' 分；missingItems>=3 最终 cap ' + mainRules.missingItems.capAtLeastThree + '；missingItems>=1 最终 cap ' + mainRules.missingItems.capAtLeastOne + '。' },
            { stage: '历史反馈/高分审查', rule: 'applyFeedbackHardRules(projectId) + applyGenericHighScoreReview(finalScore, prod, func, missingItems)。', deduction: '命中 scoreCap 时最终分封顶到最低 cap，并写入原因。' },
            { stage: '最终推荐', rule: 'finalScore clamp 到 0-100。', deduction: '>=80 强烈推荐；>=60 推荐；>=50 需电话确认；>=40 需人工查看；>=20 不建议联系；否则不需要联系。' }
        ],
        levels: RANK_LEVELS_OVERVIEW,
        layerPolicy: {
            layer0: '当前 Layer0 使用产品/职能/职级/行业四项平均；Layer0 < 70 会进入 Mismatch 并锁 30 分。',
            layer1: '当前 Layer1 需要工作年限、年龄、学历、职级均通过；任一不通过会跳过加分项。',
            rankMatching: '当前职级主要由 JD 职级/职位名称与候选人 latestPosition/mainFunction 做关键词档位比较。',
            scoreImpact: '职级不通过会影响 Layer0 rankPct，并使 Layer1 不通过，因此会放大分数波动。'
        },
        knownLimitations: [
            '高级经理 vs 总监、负责人 vs 总监、Staff/Principal/Director 等关系仅靠关键词表不稳定。',
            '候选人职位抽取不带“工程师/经理/总监”等显式词时，可能被判为职级未知或不匹配。',
            '后续建议增加模型 rankReview，输出 above/equal/slightly_below/below/unknown，再用于 cap 或扣分。'
        ],
        recommendedModelReview: {
            status: 'planned',
            outputShape: {
                jdRank: '总监',
                candidateRank: '高级经理',
                rankRelation: 'below',
                confidence: 'high',
                gapLevel: 1,
                isHardMismatch: true,
                reason: 'JD要求总监级，候选人为高级经理级，低一档。'
            }
        }
    };
}

// ========== MySQL 连接池 ==========
// 配置走环境变量：启动前 source ../.env.local
const mysqlPool = mysql.createPool({
    host: process.env.MYSQL_HOST || 'localhost',
    port: parseInt(process.env.MYSQL_PORT || '3306'),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'nexis_ai',
    charset: 'utf8mb4',
    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 0,
});
const careerProfileGenerator = createCareerProfileGenerator();

async function scoreCareerProfileWithAutoProfile(input) {
    try {
        return await scoreCareerProfileRequest(mysqlPool, input);
    } catch (error) {
        if (!/未找到可评分的Career Profile/.test(String(error.message || error))) throw error;
        var resumeId = input.resumeId || input.careerProfile && input.careerProfile.resume_id;
        var generated = await careerProfileGenerator.ensure(resumeId);
        console.log('[career-profile-generation] resume=' + resumeId + ' generated=' + generated.generated
            + ' in_flight=' + careerProfileGenerator.inFlightSize());
        return scoreCareerProfileRequest(mysqlPool, input);
    }
}

var dualAgentCanarySchemaPromise = null;
var dualAgentCanaryCache = new Map();
async function readDualAgentCanaryMode(projectId) {
    var id = String(projectId || '').trim();
    if (!id) return 'off';
    var cached = dualAgentCanaryCache.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached.mode;
    try {
        if (!dualAgentCanarySchemaPromise) {
            dualAgentCanarySchemaPromise = mysqlPool.execute(`CREATE TABLE IF NOT EXISTS dual_agent_canary_project (
                project_id VARCHAR(64) NOT NULL,
                mode VARCHAR(16) NOT NULL DEFAULT 'shadow',
                enabled TINYINT NOT NULL DEFAULT 1,
                update_time DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (project_id),
                KEY idx_dual_agent_canary_enabled (enabled, update_time)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
        }
        await dualAgentCanarySchemaPromise;
        var [rows] = await mysqlPool.execute('SELECT mode FROM dual_agent_canary_project WHERE project_id=? AND enabled=1 LIMIT 1', [id]);
        var mode = rows.length ? String(rows[0].mode || 'shadow').toLowerCase() : 'off';
        if (mode === 'off' && DUAL_AGENT_CANARY_PROJECT_IDS.has(id)) mode = DUAL_AGENT_CANARY_MODE;
        dualAgentCanaryCache.set(id, { mode: mode, expiresAt: Date.now() + 5000 });
        return mode;
    } catch (error) {
        console.error('[dual-agent-canary] config read failed:', error.message);
        return DUAL_AGENT_CANARY_PROJECT_IDS.has(id) ? DUAL_AGENT_CANARY_MODE : 'off';
    }
}

var dualAgentBackfillRunning = false;
async function dualAgentBackfillOnce() {
    if (dualAgentBackfillRunning) return;
    dualAgentBackfillRunning = true;
    var started = Date.now();
    try {
        var [projects] = await mysqlPool.query(
            'SELECT project_id FROM dual_agent_canary_project WHERE enabled=1 AND mode=?',
            ['shadow'],
        );
        for (var projectRow of projects) {
            var projectId = String(projectRow.project_id);
            var key = 'project:' + projectId;
            var [rows] = await mysqlPool.query(
                `SELECT m.resume_id
                   FROM project_match_result m
                   LEFT JOIN resume_career_profile_agent2_result a
                          ON a.jd_key=? AND a.resume_id=m.resume_id
                  WHERE m.project_id=? AND m.match_status=2 AND a.id IS NULL
                  ORDER BY m.create_time DESC
                  LIMIT 20`,
                [key, projectId],
            );
            for (var row of rows) {
                try {
                    var result = await scoreCareerProfileWithAutoProfile({
                        projectId: projectId,
                        resumeId: String(row.resume_id),
                    });
                    if (result && result.agent2) {
                        console.log('[dual-agent-canary-backfill] project=' + projectId
                            + ' resume=' + row.resume_id + ' score=' + result.agent2.finalScore);
                    }
                } catch (error) {
                    console.error('[dual-agent-canary-backfill] failed project=' + projectId
                        + ' resume=' + row.resume_id + ': ' + error.message);
                }
            }
        }
        console.log('[dual-agent-canary-backfill] done in ' + (Date.now() - started) + 'ms');
    } catch (error) {
        console.error('[dual-agent-canary-backfill] cycle error:', error.message);
    } finally {
        dualAgentBackfillRunning = false;
    }
}

setInterval(dualAgentBackfillOnce, Number(process.env.DUAL_AGENT_BACKFILL_INTERVAL_MS || 300000));
dualAgentBackfillOnce().catch(function(error) {
    console.error('[dual-agent-canary-backfill] initial run failed:', error.message);
});

function normalizeResumeIdForCache(payload) {
    var rid = payload && (payload.resumeId || payload.resume_id || payload.id || '');
    rid = String(rid || '').trim();
    return rid && /^\d+$/.test(rid) ? rid : '';
}

function isUsableR1Info(info) {
    if (!info || typeof info !== 'object' || Array.isArray(info)) return false;
    if (Array.isArray(info.experiences) && info.experiences.length > 0) return true;
    return ['industry', 'mainProduct', 'mainFunction', 'latestCompany', 'latestPosition'].some(function(key) {
        var value = String(info[key] || '').trim();
        return value && value !== '未知';
    });
}

async function readResumeR1Cache(resumeId, promptVersion) {
    if (!resumeId) return null;
    try {
        const [rows] = await mysqlPool.execute(
            'SELECT r1_json, cost_ms, output_chars, prompt_version, updated_at FROM resume_r1_cache WHERE resume_id=? LIMIT 1',
            [resumeId]
        );
        if (!rows || !rows.length) return null;
        var raw = rows[0].r1_json;
        var info = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!isUsableR1Info(info)) {
            console.log('[r1_cache] unusable resume_id=' + resumeId);
            return null;
        }
        if (promptVersion && rows[0].prompt_version !== promptVersion) {
            console.log('[r1_cache] stale resume_id=' + resumeId + ' cached_version=' + (rows[0].prompt_version || '') + ' expected_version=' + promptVersion);
            return null;
        }
        console.log('[r1_cache] hit resume_id=' + resumeId + ' prompt_version=' + rows[0].prompt_version);
        return { info: info, meta: { costMs: rows[0].cost_ms || 0, outputChars: rows[0].output_chars || 0, promptVersion: rows[0].prompt_version || '', updatedAt: rows[0].updated_at } };
    } catch (e) {
        console.error('[r1_cache] read failed resume_id=' + resumeId + ':', e.message);
        return null;
    }
}

async function writeResumeR1Cache(resumeId, info, costMs, promptVersion) {
    if (!resumeId || !info || typeof info !== 'object' || Array.isArray(info)) return;
    var r1Json = JSON.stringify(info);
    await mysqlPool.execute(
        'INSERT INTO resume_r1_cache (resume_id, r1_json, cost_ms, output_chars, prompt_version) VALUES (?,?,?,?,?) '
        + 'ON DUPLICATE KEY UPDATE r1_json=VALUES(r1_json), cost_ms=VALUES(cost_ms), output_chars=VALUES(output_chars), prompt_version=VALUES(prompt_version), updated_at=CURRENT_TIMESTAMP',
        [resumeId, r1Json, costMs || 0, r1Json.length, promptVersion]
    );
    console.log('[r1_cache] saved resume_id=' + resumeId + ' prompt_version=' + promptVersion);
}

async function readStructuredResumeR1(resumeId, resumeText) {
    if (!resumeId) return null;
    var connection;
    try {
        connection = await mysqlPool.getConnection();
        const [resumeRows] = await connection.execute(
            'SELECT age, highest_degree, total_work_years, current_position, industry, product, function_label, now_city, desired_city '
            + 'FROM resume WHERE id=? LIMIT 1',
            [resumeId]
        );
        if (!resumeRows.length) return null;
        const [workRows] = await connection.execute(
            'SELECT company, position, DATE_FORMAT(start_time, \'%Y-%m\') AS start, '
            + 'CASE WHEN end_time IS NULL THEN \'至今\' ELSE DATE_FORMAT(end_time, \'%Y-%m\') END AS end, description '
            + ', COUNT(*) OVER() AS job_count '
            + 'FROM work_experience WHERE resume_id=? '
            + 'ORDER BY COALESCE(end_time, \'9999-12-31\') DESC, start_time DESC LIMIT 5',
            [resumeId]
        );
        const [educationRows] = await connection.execute(
            'SELECT school, degree FROM education_experience WHERE resume_id=? '
            + 'ORDER BY COALESCE(end_time, \'9999-12-31\') DESC, start_time DESC LIMIT 1',
            [resumeId]
        );
        var resume = resumeRows[0];
        var completeWork = workRows.length > 0 && workRows.every(function(row) {
            return row.company && row.position && row.start && String(row.description || '').trim().length >= 20;
        });
        if (!completeWork || resume.total_work_years === null || !resume.highest_degree) return null;

        var experiences = workRows.map(function(row) {
            var description = String(row.description || '').trim();
            var compactDescription = description.replace(/\s+/g, '');
            var compactResume = String(resumeText || '').replace(/\s+/g, '');
            return {
                company: String(row.company || ''),
                title: String(row.position || ''),
                start: String(row.start || ''),
                end: String(row.end || ''),
                description: description,
                sourceVerified: !!compactDescription && compactResume.includes(compactDescription),
            };
        });
        var latest = experiences[0] || {};
        var latestDescription = String(latest.description || '');
        var desiredCity = String(resume.desired_city || '');
        var nowCity = String(resume.now_city || '');
        var chronological = experiences.slice().reverse();
        var hasGap = chronological.some(function(exp, index) {
            if (index === 0) return false;
            var previousEnd = String(chronological[index - 1].end || '').match(/(\d{4})-(\d{2})/);
            var currentStart = String(exp.start || '').match(/(\d{4})-(\d{2})/);
            if (!previousEnd || !currentStart) return false;
            var previousEndMonth = Number(previousEnd[1]) * 12 + Number(previousEnd[2]);
            var currentStartMonth = Number(currentStart[1]) * 12 + Number(currentStart[2]);
            return currentStartMonth - previousEndMonth > 6;
        });
        return {
            industry: String(resume.industry || ''),
            mainProduct: String(resume.product || ''),
            mainProductDetail: latestDescription.slice(0, 500),
            otherProducts: [],
            mainFunction: String(resume.function_label || resume.current_position || latest.title || ''),
            mainFunctionDetail: latestDescription.slice(0, 500),
            totalYears: Number(resume.total_work_years || 0),
            age: Number(resume.age || 0),
            latestCompany: String(latest.company || ''),
            latestPosition: String(resume.current_position || latest.title || ''),
            education: String(resume.highest_degree || ''),
            school: String((educationRows[0] && educationRows[0].school) || ''),
            jobCount: Number(workRows[0].job_count || experiences.length),
            avgTenure: Number(workRows[0].job_count || experiences.length) ? Math.round(Number(resume.total_work_years || 0) / Number(workRows[0].job_count || experiences.length) * 10) / 10 : 0,
            hasGap: hasGap,
            spcMention: /\bspc\b|统计过程控制/i.test(String(resumeText || '')),
            workLocation: nowCity,
            willingToRelocate: !!desiredCity && !!nowCity && desiredCity !== nowCity,
            experiences: experiences,
            r1ExtractionMode: 'db-structured-v1',
        };
    } catch (e) {
        console.error('[r1_structured] read failed resume_id=' + resumeId + ':', e.message);
        return null;
    } finally {
        if (connection) connection.release();
    }
}

var r1InFlightByResumeId = new Map();

async function runR1Singleflight(resumeId, runner) {
    if (!resumeId) return { info: await runner(), shared: false };
    var existing = r1InFlightByResumeId.get(resumeId);
    if (existing) {
        console.log('[r1_singleflight] wait resume_id=' + resumeId);
        return { info: await existing, shared: true };
    }
    var promise = Promise.resolve().then(runner);
    r1InFlightByResumeId.set(resumeId, promise);
    try {
        return { info: await promise, shared: false };
    } finally {
        if (r1InFlightByResumeId.get(resumeId) === promise) {
            r1InFlightByResumeId.delete(resumeId);
        }
    }
}

// ========== 加载语义对照数据（产品/职能/职级） ==========
// ========== 语义对照数据缓存（产品/职能/职级） ==========
var semanticCache = { product: '', function: '', level: '' };

async function refreshSemanticCache() {
    try {
        const [rows] = await mysqlPool.execute(
            `SELECT category, key_name, value_text FROM ${SEMANTIC_MAPPINGS_TABLE} ORDER BY category, key_name, sort_order ASC`
        );
        var maps = { product: {}, function: {}, level: {} };
        rows.forEach(function(r) {
            var cat = r.category;
            if (!maps[cat]) maps[cat] = {};
            if (!maps[cat][r.key_name]) maps[cat][r.key_name] = [];
            maps[cat][r.key_name].push(r.value_text);
        });
        for (var cat in maps) {
            var lines = [];
            for (var key in maps[cat]) {
                lines.push(key + ' → ' + maps[cat][key].join('、'));
            }
            semanticCache[cat] = lines.join('\n');
        }
        console.log('[semantic_cache] 已刷新: product=' + Object.keys(maps.product).length + '条, function=' + Object.keys(maps.function).length + '条, level=' + Object.keys(maps.level).length + '条');
    } catch (e) {
        console.error('[semantic_cache] 刷新失败:', e.message);
    }
}

// 启动时加载 + 每 60s 自动刷新
refreshSemanticCache();
setInterval(refreshSemanticCache, 60000);

// ========== 历史反馈 hard negative 规则 ==========
var feedbackRulesCache = { version: '', projects: {} };
var feedbackRulesMtime = 0;

function loadFeedbackRules() {
    try {
        var st = fs.statSync(FEEDBACK_RULES_PATH);
        if (st.mtimeMs === feedbackRulesMtime && feedbackRulesCache) return feedbackRulesCache;
        var raw = fs.readFileSync(FEEDBACK_RULES_PATH, 'utf8');
        var parsed = JSON.parse(raw);
        feedbackRulesCache = parsed || { projects: {} };
        feedbackRulesMtime = st.mtimeMs;
        console.log('[feedback_rules] loaded version=' + (feedbackRulesCache.version || 'unknown') + ' projects=' + Object.keys(feedbackRulesCache.projects || {}).length);
    } catch (e) {
        if (feedbackRulesMtime === 0) console.error('[feedback_rules] load failed:', e.message);
        feedbackRulesCache = feedbackRulesCache || { projects: {} };
    }
    return feedbackRulesCache;
}

function textForRuleMatch(ctx) {
    return [
        ctx.jdText || '',
        ctx.resumeText || '',
        ctx.mainSummary || '',
        JSON.stringify(ctx.info || {}),
        JSON.stringify(ctx.prod || {}),
        JSON.stringify(ctx.func || {})
    ].join('\n').toLowerCase();
}

function patternHit(text, pattern) {
    try { return new RegExp(pattern, 'i').test(text); }
    catch (e) { return text.indexOf(String(pattern).toLowerCase()) >= 0; }
}

var dbHardRulesCache = [];

async function ensureHardRulesTable() {
    try {
        await mysqlPool.execute(`CREATE TABLE IF NOT EXISTS scoring_hard_rules (
            id BIGINT PRIMARY KEY AUTO_INCREMENT,
            enabled TINYINT(1) NOT NULL DEFAULT 1,
            scope_type VARCHAR(20) NOT NULL DEFAULT 'project',
            project_id VARCHAR(64) NULL,
            project_name VARCHAR(255) NULL,
            name VARCHAR(255) NOT NULL,
            description TEXT NULL,
            rule_type VARCHAR(50) NOT NULL DEFAULT 'score_cap',
            max_score DECIMAL(5,2) NULL,
            priority INT NOT NULL DEFAULT 100,
            condition_json JSON NOT NULL,
            reason VARCHAR(500) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_scope_project_enabled (scope_type, project_id, enabled),
            INDEX idx_priority (priority)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    } catch (e) {
        console.error('[hard_rules] ensure table failed:', e.message);
    }
}

async function refreshDbHardRules() {
    try {
        const [rows] = await mysqlPool.execute(`SELECT id, enabled, scope_type, project_id, project_name, name, description, rule_type, max_score, priority, condition_json, reason, updated_at FROM scoring_hard_rules WHERE enabled=1 ORDER BY priority ASC, id ASC`);
        dbHardRulesCache = rows.map(function(r) {
            if (typeof r.condition_json === 'string') {
                try { r.condition_json = JSON.parse(r.condition_json); } catch(e) { r.condition_json = {}; }
            }
            return r;
        });
        console.log('[hard_rules] cache refreshed: ' + dbHardRulesCache.length);
    } catch (e) {
        console.error('[hard_rules] refresh failed:', e.message);
    }
}

function hardRuleTextForField(field, ctx) {
    var info = JSON.stringify(ctx.info || {});
    var prod = JSON.stringify(ctx.prod || {});
    var func = JSON.stringify(ctx.func || {});
    var candidate = [ctx.resumeText || '', ctx.mainSummary || '', info, prod, func].join('\n');
    var allText = [ctx.jdText || '', candidate].join('\n');
    var map = {
        allText: allText,
        jdText: ctx.jdText || '',
        resumeText: ctx.resumeText || '',
        candidate: candidate,
        info: info,
        prod: prod,
        func: func,
        mainSummary: ctx.mainSummary || ''
    };
    return String(map[field] || '').toLowerCase();
}

function hardRuleTermHit(text, term) {
    return text.indexOf(String(term || '').toLowerCase()) >= 0;
}

function matchHardRuleClause(clause, ctx) {
    var text = hardRuleTextForField(clause.field || 'allText', ctx);
    if (Array.isArray(clause.containsAny) && clause.containsAny.length && !clause.containsAny.some(function(t) { return hardRuleTermHit(text, t); })) return false;
    if (Array.isArray(clause.containsAll) && clause.containsAll.length && !clause.containsAll.every(function(t) { return hardRuleTermHit(text, t); })) return false;
    if (Array.isArray(clause.notContainsAny) && clause.notContainsAny.some(function(t) { return hardRuleTermHit(text, t); })) return false;
    if (Array.isArray(clause.regexAny) && clause.regexAny.length) {
        var ok = clause.regexAny.some(function(p) { try { return new RegExp(p, 'i').test(text); } catch(e) { return false; } });
        if (!ok) return false;
    }
    return true;
}

function matchHardRuleCondition(condition, ctx) {
    condition = condition || {};
    if (Array.isArray(condition.all) && !condition.all.every(function(c) { return matchHardRuleClause(c, ctx); })) return false;
    if (Array.isArray(condition.any) && condition.any.length && !condition.any.some(function(c) { return matchHardRuleClause(c, ctx); })) return false;
    if (!condition.all && !condition.any) return matchHardRuleClause(condition, ctx);
    return true;
}

function applyDbHardRules(projectId, ctx) {
    var result = { hits: [], scoreCap: null, scoreCapReason: '' };
    dbHardRulesCache.forEach(function(rule) {
        var scopeOk = rule.scope_type === 'global' || String(rule.project_id || '') === String(projectId || '');
        if (!scopeOk) return;
        if (!matchHardRuleCondition(rule.condition_json || {}, ctx)) return;
        var maxScore = Number(rule.max_score || 0);
        result.hits.push({ source: 'db', id: rule.id, projectName: rule.project_name || '', name: rule.name || 'DB hard rule', maxScore: maxScore, evidence: rule.reason || '' });
        if (result.scoreCap === null || maxScore < result.scoreCap) {
            result.scoreCap = maxScore;
            result.scoreCapReason = (rule.name || 'DB hard rule') + (rule.reason ? '（' + rule.reason + '）' : '');
        }
    });
    return result;
}

ensureHardRulesTable().then(refreshDbHardRules);
setInterval(refreshDbHardRules, 60000);

function applyFeedbackHardRules(projectId, ctx) {
    var dbResult = applyDbHardRules(projectId, ctx);
    var rules = loadFeedbackRules();
    var projectRules = rules.projects && rules.projects[String(projectId || '')];
    var result = { hits: dbResult.hits || [], scoreCap: dbResult.scoreCap, scoreCapReason: dbResult.scoreCapReason || '' };
    if (!projectRules) return result;

    var text = textForRuleMatch(ctx);
    var candidateText = [
        ctx.resumeText || '',
        ctx.mainSummary || '',
        JSON.stringify(ctx.info || {}),
        JSON.stringify(ctx.prod || {}),
        JSON.stringify(ctx.func || {})
    ].join('\n').toLowerCase();
    (projectRules.scoreCaps || []).forEach(function(cap) {
        var hit = false;
        var evidence = '';
        if (Array.isArray(cap.patterns)) {
            for (var i = 0; i < cap.patterns.length; i++) {
                if (patternHit(text, cap.patterns[i])) { hit = true; evidence = cap.patterns[i]; break; }
            }
        }
        if (!hit && Array.isArray(cap.requireAny) && cap.requireAny.length) {
            var hasAny = cap.requireAny.some(function(p) { return patternHit(candidateText, p); });
            if (!hasAny) { hit = true; evidence = '缺少直接证据: ' + cap.requireAny.slice(0, 4).join('/'); }
        }
        if (hit) {
            var maxScore = Number(cap.maxScore || 75);
            result.hits.push({ projectName: projectRules.projectName || '', name: cap.name || '历史反馈规则', maxScore: maxScore, evidence: evidence });
            if (result.scoreCap === null || maxScore < result.scoreCap) {
                result.scoreCap = maxScore;
                result.scoreCapReason = (cap.name || '命中历史反馈规则') + (evidence ? '（' + evidence + '）' : '');
            }
        }
    });
    return result;
}

function normalizeRelation(value) {
    var v = String(value || '').trim().toLowerCase();
    var allowed = { exact: 1, adjacent: 1, broad_only: 1, different: 1, unknown: 1 };
    return allowed[v] ? v : 'unknown';
}

function normalizeStringArray(value) {
    if (Array.isArray(value)) return value.map(function(v) { return String(v || '').trim(); }).filter(Boolean).slice(0, 8);
    if (typeof value === 'string' && value.trim()) return value.split(/[、,，;；\n]+/).map(function(v) { return v.trim(); }).filter(Boolean).slice(0, 8);
    if (value && typeof value === 'object') return Object.values(value).map(function(v) { return valueToText(v).trim(); }).filter(Boolean).slice(0, 8);
    return [];
}

function valueToText(value) {
    if (value === null || value === undefined) return '';
    if (Array.isArray(value)) return value.map(valueToText).filter(Boolean).join('、');
    if (typeof value === 'object') {
        if (value.name) return valueToText(value.name);
        if (value.value) return valueToText(value.value);
        if (value.text) return valueToText(value.text);
        try { return JSON.stringify(value, null, 0); } catch (e) { return String(value); }
    }
    return String(value);
}

function normalizeResumeInfo(info) {
    info = (info && typeof info === 'object') ? info : {};
    [
        'industry', 'mainProduct', 'mainProductDetail', 'mainFunction', 'mainFunctionDetail',
        'latestCompany', 'latestPosition', 'workLocation', 'education', 'totalYears', 'age',
        'jobCount', 'avgTenure'
    ].forEach(function(k) {
        info[k] = valueToText(info[k]);
    });
    info.otherProducts = normalizeStringArray(info.otherProducts);
    if (!Array.isArray(info.experiences)) {
        info.experiences = info.experiences && typeof info.experiences === 'object' ? Object.values(info.experiences) : [];
    }
    info.experiences = info.experiences.map(function(e) {
        e = (e && typeof e === 'object') ? e : { description: valueToText(e) };
        ['company', 'title', 'start', 'end', 'description', 'product', 'function', 'industry'].forEach(function(k) {
            e[k] = valueToText(e[k]);
        });
        return e;
    });
    return info;
}

function normalizeStructuredMatch(obj, scoreKey) {
    obj = (obj && typeof obj === 'object') ? obj : {};
    obj.relation = normalizeRelation(obj.relation || (obj.matchLevel === 'Match' ? 'exact' : obj.matchLevel === 'Partial' ? 'adjacent' : obj.matchLevel === 'Mismatch' ? 'different' : 'unknown'));
    obj.missingMustHave = normalizeStringArray(obj.missingMustHave);
    obj.mismatchType = String(obj.mismatchType || (obj.missingMustHave.length ? 'missing_must_have' : 'none'));
    if (obj.relation === 'different') {
        obj.matchLevel = 'Mismatch';
        obj[scoreKey] = Math.min(Number(obj[scoreKey] || 0), 0);
    } else if (obj.relation === 'broad_only') {
        obj.matchLevel = obj.matchLevel === 'Mismatch' ? 'Mismatch' : 'Partial';
        obj[scoreKey] = Math.min(Number(obj[scoreKey] || 0), 10);
    } else if (obj.relation === 'adjacent') {
        obj.matchLevel = obj.matchLevel === 'Mismatch' ? 'Mismatch' : 'Partial';
        obj[scoreKey] = Math.min(Number(obj[scoreKey] || 0), 10);
    } else if (obj.relation === 'unknown') {
        obj.matchLevel = obj.matchLevel === 'Match' ? 'Partial' : (obj.matchLevel || 'Partial');
        obj[scoreKey] = Math.min(Number(obj[scoreKey] || 0), 10);
    }
    if (!obj.matchLevel) obj.matchLevel = obj[scoreKey] >= 20 ? 'Match' : obj[scoreKey] >= 10 ? 'Partial' : 'Mismatch';
    return obj;
}

function applyProjectScoreProtections(projectId, finalScore, ctx) {
    var result = { finalScore: finalScore, hits: [] };
    var pid = String(projectId || '');
    if (pid !== '2074059887439003650') return result;
    var prod = ctx.prod || {};
    var func = ctx.func || {};
    if (normalizeRelation(prod.relation) !== 'exact' || normalizeRelation(func.relation) !== 'exact') return result;
    if (prod.matchLevel !== 'Match' || func.matchLevel !== 'Match') return result;
    var text = [ctx.resumeText || '', JSON.stringify(ctx.info || {})].join('\n');
    var hasDirectLithoRole = /Litho\s*PE|光刻PE|光刻工艺工程师|黄光工艺工程师/i.test(text);
    var hasLithoProcessEvidence = /CD|Overlay|套刻|Track|曝光|光刻胶|显影|Focus|胶厚|对准误差/i.test(text);
    var hasTargetCompany = /中芯国际|华虹|华润微|燕东微电子|台积电|和舰科技|新微半导体|长光华芯|三安光电|士兰微|粤芯半导体|芯恩半导体/i.test(text);
    if (!(hasDirectLithoRole && hasLithoProcessEvidence && hasTargetCompany)) return result;
    var floor = 80;
    if (result.finalScore < floor) {
        result.finalScore = floor;
        result.hits.push({ name: '项目保护：目标公司直接光刻PE核心匹配', floorScore: floor, evidence: 'product/function exact + 目标公司 + 直接光刻PE证据' });
    }
    return result;
}

async function applyPositiveSampleProtection(projectId, resumeId, finalScore, ctx) {
    if (!mysqlPool || !projectId || !resumeId) return { finalScore: finalScore, hits: [] };
    var prod = ctx?.prod || {};
    var func = ctx?.func || {};
    var productRelation = prod.relation || 'unknown';
    var functionRelation = func.relation || 'unknown';
    var productLevel = prod.matchLevel || '';
    var functionLevel = func.matchLevel || '';
    var explicitMismatch = productLevel === 'Mismatch' || functionLevel === 'Mismatch' || productRelation === 'different' || functionRelation === 'different';
    if (explicitMismatch) return { finalScore: finalScore, hits: [] };
    try {
        var rows = (await mysqlPool.execute(
            'SELECT status, update_time FROM project_match_result WHERE project_id=? AND resume_id=? AND status IN (9,1) ORDER BY update_time DESC LIMIT 1',
            [String(projectId), String(resumeId)]
        ))[0];
        if (!rows || !rows.length) return { finalScore: finalScore, hits: [] };
        var status = Number(rows[0].status);
        var floor = status === 1 ? 75 : 70;
        if (finalScore >= floor) return { finalScore: finalScore, hits: [] };
        return {
            finalScore: floor,
            hits: [{
                name: status === 1 ? '正样本保护：已推荐候选人' : '正样本保护：待跟进候选人',
                floorScore: floor,
                status: status,
                evidence: 'project_match_result.status=' + status + '，业务侧已标记为' + (status === 1 ? '已推荐' : '待跟进')
            }]
        };
    } catch (e) {
        console.error('[positive_sample] lookup failed project_id=' + projectId + ' resume_id=' + resumeId + ':', e.message);
        return { finalScore: finalScore, hits: [] };
    }
}

function applyGenericHighScoreReview(finalScore, prod, func, missingItems) {
    var hits = [];
    var cap = null;
    function add(maxScore, reason) {
        hits.push({ name: reason, maxScore: maxScore });
        if (cap === null || maxScore < cap) cap = maxScore;
    }
    var prodRelation = normalizeRelation(prod && prod.relation);
    var funcRelation = normalizeRelation(func && func.relation);
    var prodMissing = normalizeStringArray(prod && prod.missingMustHave);
    var funcMissing = normalizeStringArray(func && func.missingMustHave);
    var missingTotal = prodMissing.length + funcMissing.length;
    if (prodRelation === 'different') add(59, '结构化审查：产品关系 different');
    if (funcRelation === 'different') add(59, '结构化审查：职能关系 different');
    if (prodRelation === 'broad_only') add(69, '结构化审查：产品仅宽泛相关 broad_only');
    if (funcRelation === 'broad_only') add(69, '结构化审查：职能仅宽泛相关 broad_only');
    if (missingTotal >= 2) add(59, '结构化审查：核心 Must 缺失 ' + prodMissing.concat(funcMissing).slice(0, 3).join('、'));
    else if (missingTotal === 1) add(69, '结构化审查：核心 Must 缺失 ' + prodMissing.concat(funcMissing)[0]);
    if (finalScore >= 80) {
        if (prod && prod.matchLevel && prod.matchLevel !== 'Match') add(75, '高分审查：产品不是精确 Match');
        if (func && func.matchLevel && func.matchLevel !== 'Match') add(75, '高分审查：职能不是精确 Match');
        if (prodRelation === 'adjacent') add(79, '高分审查：产品仅相邻 adjacent');
        if (funcRelation === 'adjacent') add(79, '高分审查：职能仅相邻 adjacent');
        if ((missingItems || []).length >= 3) add(79, '高分审查：关键 Must 缺失较多');
    }
    return { hits: hits, scoreCap: cap, scoreCapReason: hits.map(function(h) { return h.name; }).join('；') };
}

loadFeedbackRules();

// ========== Helper: call vLLM chat/completions and stream back Ollama-style generate chunks ==========
function streamChatCompletion(messages, options, res) {
    const vllmPayload = {
        model: options.model || MODEL,
        messages: messages,
        stream: true,
        max_tokens: options.max_tokens || 600,
        temperature: options.temperature !== undefined ? options.temperature : 0.1,
    };
    // temperature 为 0 时加 seed 保证完全确定性
    if (vllmPayload.temperature === 0) {
        vllmPayload.seed = 42;
    }

    if (options.thinking !== undefined) {
        vllmPayload.chat_template_kwargs = { enable_thinking: !!options.thinking };
    }

    const body = JSON.stringify(vllmPayload);
    const url = new URL(VLLM_BASE + '/v1/chat/completions');

    const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (vllmRes) => {
        // 上游报错时不能当成空流返回 200, 否则调用方看到的是“成功但没内容”
        if (vllmRes.statusCode < 200 || vllmRes.statusCode >= 300) {
            let errBody = '';
            vllmRes.on('data', (chunk) => { errBody += chunk.toString(); });
            vllmRes.on('end', () => {
                console.error('[stream] vLLM status ' + vllmRes.statusCode + ': ' + errBody.slice(0, 300));
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'vLLM status ' + vllmRes.statusCode, detail: errBody.slice(0, 500) }));
            });
            return;
        }

        res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });

        let buffer = '';
        let droppedLines = 0;
        vllmRes.on('data', (chunk) => {
            buffer += chunk.toString();
            const lines = buffer.split('\n');
            buffer = lines.pop();

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || !trimmed.startsWith('data: ')) continue;
                const data = trimmed.slice(6);
                if (data === '[DONE]') return;
                try {
                    const json = JSON.parse(data);
                    const choice = json.choices && json.choices[0];
                    if (!choice) continue;

                    const content = (choice.delta && choice.delta.content) || '';
                    const isFinish = choice.finish_reason != null;

                    if (content) {
                        res.write(JSON.stringify({
                            model: json.model || vllmPayload.model,
                            response: content,
                            done: false,
                        }) + '\n');
                    }

                    if (isFinish) {
                        const usage = json.usage || {};
                        res.write(JSON.stringify({
                            model: json.model || vllmPayload.model,
                            done: true,
                            response: '',
                            eval_count: usage.completion_tokens || 0,
                            eval_duration: 0,
                            prompt_eval_count: usage.prompt_tokens || 0,
                        }) + '\n');
                    }
                } catch (e) {
                    droppedLines++;
                    if (droppedLines <= 3) {
                        console.warn('[stream] 丢弃无法解析的 SSE 行 (#' + droppedLines + '): ' + data.slice(0, 200));
                    }
                }
            }
        });

        vllmRes.on('error', (e) => {
            console.error('[stream] vLLM 响应流中断: ' + e.message);
            res.end();
        });
        vllmRes.on('end', () => {
            if (droppedLines) console.warn('[stream] 本次响应共丢弃 ' + droppedLines + ' 行无法解析的 SSE 数据');
            res.end();
        });
    });

    req.on('error', (e) => {
        console.error('[stream] vLLM 请求失败: ' + e.message);
        if (res.headersSent) return res.end();
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
    });

    req.write(body);
    req.end();
}

// ========== /api/generate — prompt wrapped as user message → chat completions ==========
function proxyGenerate(payload, res) {
    let parsed;
    try { parsed = JSON.parse(payload); } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid JSON' }));
    }

    const messages = [{ role: 'user', content: parsed.prompt }];
    const options = {
        model: parsed.model || MODEL,
        max_tokens: (parsed.options && parsed.options.num_predict) || 600,
        temperature: parsed.options && parsed.options.temperature !== undefined ? parsed.options.temperature : 0.1,
        thinking: parsed.thinking,
    };

    streamChatCompletion(messages, options, res);
}

// ========== /api/chat — multi-turn chat → chat completions ==========
function chatWithVLLM(messages, options, res) {
    // Output Ollama /api/chat format (message.content) instead of generate format (response)
    const vllmPayload = {
        model: options.model || MODEL,
        messages: messages,
        stream: true,
        max_tokens: options.max_tokens || 600,
        temperature: (typeof options.temperature === 'number') ? options.temperature : 0.1,
    };

    if (options.thinking !== undefined) {
        vllmPayload.chat_template_kwargs = { enable_thinking: !!options.thinking };
    }

    const body = JSON.stringify(vllmPayload);
    const url = new URL(VLLM_BASE + '/v1/chat/completions');

    const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (vllmRes) => {
        if (vllmRes.statusCode < 200 || vllmRes.statusCode >= 300) {
            let errBody = '';
            vllmRes.on('data', (chunk) => { errBody += chunk.toString(); });
            vllmRes.on('end', () => {
                console.error('[chat] vLLM status ' + vllmRes.statusCode + ': ' + errBody.slice(0, 300));
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'vLLM status ' + vllmRes.statusCode, detail: errBody.slice(0, 500) }));
            });
            return;
        }

        res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });

        let buffer = '';
        let droppedLines = 0;
        vllmRes.on('data', (chunk) => {
            buffer += chunk.toString();
            const lines = buffer.split('\n');
            buffer = lines.pop();

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || !trimmed.startsWith('data: ')) continue;
                const data = trimmed.slice(6);
                if (data === '[DONE]') {
                    res.write(JSON.stringify({
                        model: MODEL,
                        done: true,
                        message: { role: 'assistant', content: '' },
                    }) + '\n');
                    return;
                }
                try {
                    const json = JSON.parse(data);
                    const choice = json.choices && json.choices[0];
                    if (!choice) continue;

                    const delta = choice.delta || {};
                    const content = delta.content || '';
                    const isFinish = choice.finish_reason != null;

                    if (content) {
                        res.write(JSON.stringify({
                            model: json.model || MODEL,
                            message: { role: 'assistant', content: content },
                            done: false,
                        }) + '\n');
                    }

                    if (isFinish && !content) {
                        res.write(JSON.stringify({
                            model: json.model || MODEL,
                            message: { role: 'assistant', content: '' },
                            done: true,
                        }) + '\n');
                    }
                } catch (e) {
                    droppedLines++;
                    if (droppedLines <= 3) {
                        console.warn('[chat] 丢弃无法解析的 SSE 行 (#' + droppedLines + '): ' + data.slice(0, 200));
                    }
                }
            }
        });

        vllmRes.on('error', (e) => {
            console.error('[chat] vLLM 响应流中断: ' + e.message);
            res.end();
        });
        vllmRes.on('end', () => {
            if (droppedLines) console.warn('[chat] 本次响应共丢弃 ' + droppedLines + ' 行无法解析的 SSE 数据');
            res.end();
        });
    });

    req.on('error', (e) => {
        console.error('[chat] vLLM 请求失败: ' + e.message);
        if (res.headersSent) return res.end();
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
    });

    req.write(body);
    req.end();
}

const server = http.createServer((req, res) => {
    instrumentScoringRequest(req, res);
    if (req.method === 'POST' && req.url.split('?')[0] === '/api/score-career-profile') {
        var dualBody = '';
        req.on('data', function(chunk) {
            dualBody += chunk;
            if (dualBody.length > 4 * 1024 * 1024) req.destroy(new Error('request body too large'));
        });
        req.on('end', function() {
            (async function() {
                var payload;
                try { payload = JSON.parse(dualBody || '{}'); } catch (error) {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    return res.end(JSON.stringify({ ok: false, error: 'invalid json: ' + error.message }));
                }
                var config = payload.jdScoringConfig || (payload.projectId ? null : DEFAULT_DUAL_AGENT_CONFIG);
                if (!payload.resumeId && !payload.careerProfile) {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    return res.end(JSON.stringify({ ok: false, error: 'resumeId或careerProfile必须提供一个' }));
                }
                var serviceInput = Object.assign({}, payload, { jdScoringConfig: config });
                delete serviceInput.agent1Result;
                delete serviceInput.agent1Runner;
                var result = await scoreCareerProfileWithAutoProfile(serviceInput);
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
                return res.end(JSON.stringify({ ok: true, result: result }));
            })().catch(function(error) {
                console.error('[career-profile-score] failed:', error.message);
                var status = /未找到|必须提供|没有工作经历/.test(error.message) ? 404 : 500;
                res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: error.message }));
            });
        });
        req.on('error', function(error) {
            if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: error.message }));
        });
        return;
    }
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
        try {
            const html = fs.readFileSync(INDEX_PATH, 'utf8');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(html);
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            return res.end('Error reading index.html');
        }
    }

    if (req.method === 'GET' && (req.url === '/benchmark' || req.url === '/benchmark.html')) {
        try {
            const html = fs.readFileSync(BENCHMARK_PATH, 'utf8');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(html);
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            return res.end('Error reading benchmark.html');
        }
    }

    if (req.method === 'GET' && (req.url === '/logs' || req.url === '/logs.html')) {
        try {
            const html = fs.readFileSync(LOGS_PATH, 'utf8');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(html);
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            return res.end('Error reading logs.html');
        }
    }

    if (req.method === 'GET' && (req.url === '/monitor' || req.url === '/monitor.html')) {
        try {
            const html = fs.readFileSync(MONITOR_PATH, 'utf8');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(html);
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            return res.end('Error reading monitor.html');
        }
    }

    if (req.method === 'POST' && req.url.split('?')[0] === '/api/resume-r1/preprocess') {
        var body = '';
        req.on('data', chunk => {
            body += chunk;
            if (body.length > 12 * 1024 * 1024) req.destroy(new Error('request body too large'));
        });
        req.on('end', () => {
            (async () => {
                var payload;
                try { payload = JSON.parse(body || '{}'); }
                catch (e) {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    return res.end(JSON.stringify({ ok: false, error: 'invalid json: ' + e.message }));
                }
                var resumeId = normalizeResumeIdForCache(payload);
                var resumeText = String(payload.resumeText || payload.resume || payload.text || '').trim();
                var force = payload.force === true || payload.force === 'true' || payload.refresh === true;
                var includeInfo = payload.includeInfo !== false;
                if (!resumeId) {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    return res.end(JSON.stringify({ ok: false, error: 'resumeId/resume_id 必须是数字字符串' }));
                }
                var startedAt = Date.now();
                if (!force) {
                    var cached = await readResumeR1Cache(resumeId, R1_CACHE_PROMPT_VERSION);
                    if (cached) {
                        console.log('[r1_preprocess] ok resume_id=' + resumeId + ' source=db-cache elapsed_ms=' + (Date.now() - startedAt));
                        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
                        return res.end(JSON.stringify({
                            ok: true,
                            resumeId: resumeId,
                            source: 'db-cache',
                            cached: true,
                            elapsedMs: Date.now() - startedAt,
                            promptVersion: cached.meta.promptVersion || R1_CACHE_PROMPT_VERSION,
                            cacheMeta: cached.meta,
                            r1Info: includeInfo ? cached.info : undefined,
                        }));
                    }
                }
                if (!resumeText) {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    return res.end(JSON.stringify({ ok: false, error: '缓存未命中时 resumeText/resume/text 不能为空', resumeId: resumeId }));
                }
                var promptRules = loadPromptRules();
                var sysPrompt = indexedR1SystemPrompt(getPromptRuleContent('score_layered.r1.system', SCORE_LAYERED_R1_PROMPT_DEFAULT, promptRules));
                var r1Shared = await runR1Singleflight(resumeId, async function() {
                    var parsed = await readStructuredResumeR1(resumeId, resumeText);
                    if (!parsed) {
                        var raw = await callModelNonStreamGlobal(sysPrompt, indexedR1UserPrompt(resumeText), 600, { timeoutMs: 240000 });
                        parsed = finalizeIndexedR1(requireExtractedJSON('R1', raw, extractJSONLoose(raw)), resumeText);
                    }
                    if (!isUsableR1Info(parsed)) throw new Error('R1 输出缺少有效经历和核心字段');
                    await writeResumeR1Cache(resumeId, parsed, Date.now() - startedAt, R1_CACHE_PROMPT_VERSION);
                    return parsed;
                });
                var preprocessSource = r1Shared.shared ? 'singleflight' : (r1Shared.info.r1ExtractionMode === 'db-structured-v1' ? 'db-structured' : 'live');
                console.log('[r1_preprocess] ok resume_id=' + resumeId + ' source=' + preprocessSource + ' elapsed_ms=' + (Date.now() - startedAt));
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
                return res.end(JSON.stringify({
                    ok: true,
                    resumeId: resumeId,
                    source: preprocessSource,
                    cached: r1Shared.shared,
                    forced: force,
                    elapsedMs: Date.now() - startedAt,
                    promptVersion: R1_CACHE_PROMPT_VERSION,
                    r1Info: includeInfo ? (r1Shared.info || {}) : undefined,
                }));
            })().catch(e => {
                console.error('[r1_preprocess] failed:', e.message);
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: e.message }));
            });
        });
        req.on('error', e => {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: e.message }));
        });
        return;
    }

    // ========== 静态资源: style.css / fonts/* ==========
    if (req.method === 'GET' && (req.url === '/style.css' || req.url.startsWith('/fonts/'))) {
        try {
            // 防穿越
            var safe = req.url.replace(/\?.*$/, '');
            if (safe.indexOf('..') !== -1) {
                res.writeHead(400); return res.end('bad path');
            }
            var filePath = path.join(__dirname, safe);
            var data = fs.readFileSync(filePath);
            var ext = path.extname(filePath).toLowerCase();
            var mime = ext === '.css' ? 'text/css; charset=utf-8'
                : ext === '.ttf' ? 'font/ttf'
                : ext === '.woff' ? 'font/woff'
                : ext === '.woff2' ? 'font/woff2'
                : 'application/octet-stream';
            res.writeHead(200, {
                'Content-Type': mime,
                'Cache-Control': 'public, max-age=3600'
            });
            return res.end(data);
        } catch (e) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('not found');
        }
    }


    // ========== API: 实时监控数据 ==========
    if (req.method === 'GET' && req.url === '/api/scoring-concurrency') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(JSON.stringify(Object.assign({}, scoringConcurrencyState, gpuScheduler.status(), directVllmSemaphore.stats())));
    }

    if (req.method === 'GET' && req.url === '/api/monitor') {
        try {
            var gpu = { util: 0, memUsed: 0, memFree: 0, temp: 0, power: 0 };
            var monitorErrors = {};
            try {
                var gpuOut = execSync(
                    'nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.free,temperature.gpu,power.draw --format=csv,noheader',
                    { timeout: 3000 }
                ).toString().trim();
                var gpuParts = gpuOut.split(',').map(function(s) { return s.trim().replace(/[^0-9.]/g, ''); });
                if (gpuParts.length >= 5) {
                    gpu = { util: parseFloat(gpuParts[0]), memUsed: parseInt(gpuParts[1]), memFree: parseInt(gpuParts[2]), temp: parseInt(gpuParts[3]), power: parseFloat(gpuParts[4]) };
                }
            } catch (ee) {
                // 报告采集失败原因, 不要让前端把全 0 当成 GPU 空闲
                monitorErrors.gpu = ee.message;
                console.error('[monitor] nvidia-smi 采集失败: ' + ee.message);
            }

            var history = [];
            try {
                var vllmLog = execSync('tail -100 ' + JSON.stringify(VLLM_LOG_PATH), { timeout: 3000 }).toString();
                var lines = vllmLog.split('\n');
                for (var i = 0; i < lines.length; i++) {
                    var line = lines[i];
                    var m = line.match(/INFO\s+\d{2}-\d{2}\s+(\d{2}:\d{2}:\d{2}).*?(?:Avg\s+)?prompt throughput:\s+([\d.]+)\s+tokens\/s.*?(?:Avg\s+)?generation throughput:\s+([\d.]+)\s+tokens\/s.*?Running:\s+(\d+)\s+reqs.*?Waiting:\s+(\d+)\s+reqs.*?KV cache usage:\s+([\d.]+)%.*?Prefix cache hit rate:\s+([\d.]+)%/);
                    if (m) {
                        history.push({
                            time: m[1],
                            prompt: parseFloat(m[2]),
                            gen: parseFloat(m[3]),
                            running: parseInt(m[4]),
                            waiting: parseInt(m[5]),
                            kvCache: parseFloat(m[6]),
                            prefixHit: parseFloat(m[7])
                        });
                    }
                }
            } catch (ee) {
                monitorErrors.vllmLog = ee.message;
                console.error('[monitor] 读取 vLLM 日志失败 ' + VLLM_LOG_PATH + ': ' + ee.message);
            }

            var now = history.length > 0 ? history[history.length - 1] : { prompt: 0, gen: 0, running: 0, waiting: 0, kvCache: 0, prefixHit: 0 };

            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
            return res.end(JSON.stringify({
                gpu: gpu,
                now: now,
                errors: Object.keys(monitorErrors).length ? monitorErrors : null,
                history: history.slice(-40),
                scoringConcurrency: Object.assign({}, scoringConcurrencyState, gpuScheduler.status(), directVllmSemaphore.stats())
            }));
        } catch (e) {
            console.error('[api/monitor] failed:', e);
            if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
            if (!res.writableEnded) return res.end(JSON.stringify({ error: String(e) }));
            return;
        }
    }

    if (req.method === 'GET' && req.url === '/api/benchmark') {
        try {
            const query = req.url.includes('?') ? req.url.split('?')[1] : '';
            const params = {};
            query.split('&').forEach(function(p) { if (p) { var kv = p.split('='); params[kv[0]] = kv[1] || ''; } });
            const pathToUse = params.report === 'multidim' ? REPORT_PATH : RESUME_REPORT_PATH;
            const report = fs.readFileSync(pathToUse, 'utf8');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
            return res.end(report);
        } catch (e) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: '报告文件未找到，请先运行压测' }));
        }
    }

    if (req.method === 'GET' && req.url === '/api/test-cases') {
        try {
            const tc = fs.readFileSync(TEST_CASES_PATH, 'utf8');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
            return res.end(tc);
        } catch (e) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: '测试用例文件未找到' }));
        }
    }

    // ========== 日志查询代理 ==========
    if (req.method === 'GET' && req.url.startsWith('/api/logs')) {
        const targetUrl = PROXY_BASE + req.url;
        http.get(targetUrl, (proxyRes) => {
            res.writeHead(proxyRes.statusCode, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-cache'
            });
            proxyRes.pipe(res);
        }).on('error', (e) => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
        });
        return;
    }

    // ========== 提示词规则统一管理 ==========
    if (req.method === 'GET' && req.url === '/api/prompt-rules') {
        (async () => {
            try {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
                return res.end(JSON.stringify(await buildPromptRulesListWithNexis()));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: '提示词规则读取失败: ' + e.message }));
            }
        })();
        return;
    }

    if (req.method === 'POST' && req.url === '/api/prompt-rules') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const r = JSON.parse(body || '{}');
                const id = String(r.id || '').trim();
                if (!id || /[^a-zA-Z0-9_.-]/.test(id)) throw new Error('id 只能包含字母、数字、点、下划线和短横线');
                if (['parse.rules','scoring.system_prompt','scoring.rules'].includes(id)) throw new Error('内置文件型提示词不能通过新增创建');
                var registry = loadPromptRules();
                if (registry.prompts[id]) throw new Error('提示词 ID 已存在');
                registry.prompts[id] = { id: id, module: r.module || 'custom', name: r.name || id, role: r.role || 'system', scope: r.scope || '自定义', enabled: r.enabled !== false, core: false, description: r.description || '', content: r.content || '', default_content: r.default_content || r.content || '' };
                savePromptRules(registry);
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ message: '提示词已新增', id: id }));
            } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); }
        });
        return;
    }

    if (req.method === 'POST' && req.url.startsWith('/api/prompt-rules/') && req.url.endsWith('/reset')) {
        const id = decodeURIComponent(req.url.replace('/api/prompt-rules/', '').replace('/reset', ''));
        try {
            var registry = loadPromptRules();
            var p = registry.prompts[id];
            if (!p) throw new Error('提示词不存在');
            p.content = p.default_content || '';
            p.enabled = true;
            savePromptRules(registry);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ message: '已恢复默认', id: id }));
        } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: e.message })); }
    }

    if (req.method === 'PUT' && req.url.startsWith('/api/prompt-rules/')) {
        const id = decodeURIComponent(req.url.split('/').pop());
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => { (async () => {
            try {
                const r = JSON.parse(body || '{}');
                if (id === 'parse.rules') {
                    var parseRules = readJsonFileSafe(PARSE_RULES_PATH);
                    parseRules.rules = String(r.content || '');
                    if (r.enabled !== undefined) parseRules.enabled = r.enabled !== false;
                    parseRules.updated_at = new Date().toISOString().replace('Z', '+08:00');
                    backupFileSafe(PARSE_RULES_PATH);
                    fs.writeFileSync(PARSE_RULES_PATH, JSON.stringify(parseRules, null, 2), 'utf8');
                } else if (id === 'scoring.system_prompt' || id === 'scoring.rules') {
                    var scoring = readJsonFileSafe(SCORING_RULES_PATH);
                    if (id === 'scoring.system_prompt') scoring.system_prompt = String(r.content || '');
                    else scoring.rules = String(r.content || '');
                    if (r.enabled !== undefined) scoring.enabled = r.enabled !== false;
                    scoring.updated_at = new Date().toISOString().replace('Z', '+08:00');
                    backupFileSafe(SCORING_RULES_PATH);
                    fs.writeFileSync(SCORING_RULES_PATH, JSON.stringify(scoring, null, 2), 'utf8');
                } else if (id.indexOf('nexisos.') === 0) {
                    var nid = id.replace('nexisos.', '');
                    await mysqlPool.execute('UPDATE prompt_template SET name=?, description=?, category=?, content=?, status=?, update_time=NOW() WHERE id=?', [r.name || '', r.description || '', (r.module || '').replace(/^nexisos:/, '') || '', String(r.content || ''), r.enabled === false ? 1 : 0, nid]);
                } else {
                    var registry = loadPromptRules();
                    var p = registry.prompts[id];
                    if (!p) throw new Error('提示词不存在');
                    ['name','module','role','scope','description'].forEach(function(k) { if (r[k] !== undefined) p[k] = String(r[k] || ''); });
                    if (r.content !== undefined) p.content = String(r.content || '');
                    if (r.enabled !== undefined) p.enabled = r.enabled !== false;
                    savePromptRules(registry);
                }
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ message: '提示词已保存', id: id }));
            } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); }
        })(); });
        return;
    }

    if (req.method === 'DELETE' && req.url.startsWith('/api/prompt-rules/')) {
        const id = decodeURIComponent(req.url.split('/').pop());
        (async () => {
            try {
                if (['parse.rules','scoring.system_prompt','scoring.rules'].includes(id)) throw new Error('核心文件型提示词不可删除');
                if (id.indexOf('nexisos.') === 0) {
                    await mysqlPool.execute('UPDATE prompt_template SET status=1, update_time=NOW() WHERE id=?', [id.replace('nexisos.', '')]);
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                    return res.end(JSON.stringify({ message: 'NexisOS 提示词已禁用', id: id }));
                }
                var registry = loadPromptRules();
                var p = registry.prompts[id];
                if (!p) throw new Error('提示词不存在');
                if (p.core) throw new Error('核心提示词不可删除，请使用恢复默认');
                delete registry.prompts[id];
                savePromptRules(registry);
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                return res.end(JSON.stringify({ message: '提示词已删除', id: id }));
            } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: e.message })); }
        })();
        return;
    }

    // ========== Hard Rules 管理（DB落库） ==========
    if (req.method === 'GET' && req.url.startsWith('/api/hard-rules')) {
        const u = new URL(req.url, 'http://localhost');
        const projectId = u.searchParams.get('projectId') || '';
        const enabled = u.searchParams.get('enabled') || '';
        (async () => {
            try {
                await ensureHardRulesTable();
                let sql = 'SELECT id, enabled, scope_type, project_id, project_name, name, description, rule_type, max_score, priority, condition_json, reason, created_at, updated_at FROM scoring_hard_rules WHERE 1=1';
                const args = [];
                if (projectId) { sql += ' AND project_id=?'; args.push(projectId); }
                if (enabled !== '') { sql += ' AND enabled=?'; args.push(enabled === '1' || enabled === 'true' ? 1 : 0); }
                sql += ' ORDER BY enabled DESC, priority ASC, updated_at DESC LIMIT 500';
                const [rows] = await mysqlPool.execute(sql, args);
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
                res.end(JSON.stringify({ data: rows }));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'hard rules 查询失败: ' + e.message }));
            }
        })();
        return;
    }

    if (req.method === 'POST' && req.url === '/api/hard-rules/seed-pct') {
        (async () => {
            try {
                await ensureHardRulesTable();
                const pid = '2028812822480199681';
                const pname = 'PCT总监';
                const seeds = [
                    { name: 'PCT总监-职级不足封顶', max_score: 69, priority: 10, reason: 'JD要求总监，候选人仅经理/高级经理/执行层时封顶', condition_json: { all: [ { field: 'jdText', containsAny: ['总监','Director','PCT'] }, { field: 'candidate', containsAny: ['经理','高级经理','产品经理','GTM经理','市场经理','区域经理','传播经理'] }, { field: 'candidate', notContainsAny: ['总监','Director','Head','负责人','业务负责人','产品线负责人'] } ] } },
                    { name: 'PCT总监-消费电子产品不匹配', max_score: 59, priority: 20, reason: '手机/智慧屏/消费电子主线不等于汽车产品营销', condition_json: { all: [ { field: 'jdText', containsAny: ['汽车产品营销','PCT','总监'] }, { field: 'candidate', containsAny: ['手机','智慧屏','平板','消费电子','终端'] }, { field: 'candidate', notContainsAny: ['汽车','车型','新能源车','智能汽车','整车','座舱'] } ] } },
                    { name: 'PCT总监-执行型营销职责封顶', max_score: 69, priority: 30, reason: '产品手册/竞品/上市支持/KOL/PR/培训等执行型职责不足以匹配总监岗', condition_json: { all: [ { field: 'jdText', containsAny: ['PCT','总监'] }, { field: 'candidate', containsAny: ['产品手册','竞品分析','上市支持','KOL','PR','培训','传播执行','区域市场活动','流程体系'] }, { field: 'candidate', notContainsAny: ['总监','Director','Head','负责人','owner','预算','团队管理'] } ] } }
                ];
                for (const s of seeds) {
                    await mysqlPool.execute('INSERT INTO scoring_hard_rules (enabled, scope_type, project_id, project_name, name, rule_type, max_score, priority, condition_json, reason) VALUES (1,?,?,?,?,?,?,?,CAST(? AS JSON),?)', ['project', pid, pname, s.name, 'score_cap', s.max_score, s.priority, JSON.stringify(s.condition_json), s.reason]);
                }
                await refreshDbHardRules();
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ message: 'PCT hard rules seeded', count: seeds.length }));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'seed failed: ' + e.message }));
            }
        })();
        return;
    }

    if (req.method === 'POST' && req.url === '/api/hard-rules') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => { (async () => {
            try {
                const r = JSON.parse(body);
                await ensureHardRulesTable();
                await mysqlPool.execute('INSERT INTO scoring_hard_rules (enabled, scope_type, project_id, project_name, name, description, rule_type, max_score, priority, condition_json, reason) VALUES (?,?,?,?,?,?,?,?,?,CAST(? AS JSON),?)', [r.enabled === false ? 0 : 1, r.scope_type || 'project', r.project_id || r.projectId || null, r.project_name || r.projectName || '', r.name || '未命名规则', r.description || '', r.rule_type || 'score_cap', Number(r.max_score || r.maxScore || 0), Number(r.priority || 100), JSON.stringify(r.condition_json || r.condition || {}), r.reason || '']);
                await refreshDbHardRules();
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ message: '保存成功' }));
            } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '保存失败: ' + e.message })); }
        })(); });
        return;
    }

    if (req.method === 'PUT' && req.url.startsWith('/api/hard-rules/')) {
        const id = req.url.split('/').pop();
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => { (async () => {
            try {
                const r = JSON.parse(body);
                await mysqlPool.execute('UPDATE scoring_hard_rules SET enabled=?, scope_type=?, project_id=?, project_name=?, name=?, description=?, rule_type=?, max_score=?, priority=?, condition_json=CAST(? AS JSON), reason=? WHERE id=?', [r.enabled === false || r.enabled === 0 ? 0 : 1, r.scope_type || 'project', r.project_id || r.projectId || null, r.project_name || r.projectName || '', r.name || '未命名规则', r.description || '', r.rule_type || 'score_cap', Number(r.max_score || r.maxScore || 0), Number(r.priority || 100), JSON.stringify(r.condition_json || r.condition || {}), r.reason || '', id]);
                await refreshDbHardRules();
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ message: '更新成功' }));
            } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '更新失败: ' + e.message })); }
        })(); });
        return;
    }

    if (req.method === 'DELETE' && req.url.startsWith('/api/hard-rules/')) {
        const id = req.url.split('/').pop();
        (async () => {
            try {
                await mysqlPool.execute('UPDATE scoring_hard_rules SET enabled=0 WHERE id=?', [id]);
                await refreshDbHardRules();
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ message: '已禁用' }));
            } catch (e) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '禁用失败: ' + e.message })); }
        })();
        return;
    }

    // ========== 主线评分规则配置（热加载） ==========
    if (req.method === 'GET' && req.url === '/api/main-pipeline-rules') {
        try {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
            return res.end(JSON.stringify({ rules: loadMainPipelineRules(), defaults: defaultMainPipelineRules() }));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: '主线规则读取失败: ' + e.message }));
        }
    }

    if (req.method === 'PUT' && req.url === '/api/main-pipeline-rules') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const update = JSON.parse(body);
                const saved = saveMainPipelineRules(update.rules || update);
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ message: '主线规则保存成功', rules: saved }));
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: '主线规则保存失败: ' + e.message }));
            }
        });
        return;
    }

    // ========== 规则总览（只读，用于系统设置展示） ==========
    if (req.method === 'GET' && req.url === '/api/rule-overview') {
        (async () => {
            try {
                var scoring = {};
                var parseRules = {};
                var feedbackRules = {};
                try { scoring = JSON.parse(fs.readFileSync(SCORING_RULES_PATH, 'utf8')); } catch(e) { scoring = {}; }
                try { parseRules = JSON.parse(fs.readFileSync(PARSE_RULES_PATH, 'utf8')); } catch(e) { parseRules = {}; }
                try { feedbackRules = JSON.parse(fs.readFileSync(FEEDBACK_RULES_PATH, 'utf8')); } catch(e) { feedbackRules = {}; }

                const [rows] = await mysqlPool.execute(
                    'SELECT category, key_name, value_text, sort_order FROM ' + SEMANTIC_MAPPINGS_TABLE + ' ORDER BY category, key_name, sort_order'
                );
                const grouped = {};
                rows.forEach(function(r) {
                    const k = r.category + '::' + r.key_name;
                    if (!grouped[k]) grouped[k] = { category: r.category, key_name: r.key_name, values: [] };
                    grouped[k].values.push(r.value_text);
                });
                const semanticMappings = Object.keys(grouped).sort().map(function(key) { return grouped[key]; });
                const semanticLevelMappings = semanticMappings.filter(function(item) { return item.category === 'level'; });

                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
                res.end(JSON.stringify({
                    scoringRules: {
                        version: scoring.version || '',
                        updated_at: scoring.updated_at || scoring.updated || '',
                        enabled: scoring.enabled !== false,
                        rules_length: (scoring.rules || '').length,
                        system_prompt_length: (scoring.system_prompt || '').length,
                        rules: scoring.rules || '',
                        system_prompt: scoring.system_prompt || ''
                    },
                    parseRules: {
                        version: parseRules.version || '',
                        updated_at: parseRules.updated_at || parseRules.updated || '',
                        enabled: parseRules.enabled !== false,
                        rules_length: (parseRules.rules || '').length,
                        rules: parseRules.rules || ''
                    },
                    feedbackRules: {
                        version: feedbackRules.version || '',
                        updated_at: feedbackRules.updated_at || feedbackRules.updated || '',
                        project_count: Object.keys(feedbackRules.projects || {}).length,
                        projects: Object.keys(feedbackRules.projects || {}).sort().map(function(pid) {
                            const p = feedbackRules.projects[pid] || {};
                            return {
                                projectId: pid,
                                projectName: p.projectName || '',
                                scoreCaps: (p.scoreCaps || []).map(function(cap) {
                                    return {
                                        name: cap.name || '',
                                        maxScore: cap.maxScore,
                                        evidence: cap.evidence || '',
                                        reason: cap.reason || ''
                                    };
                                })
                            };
                        })
                    },
                    rankRules: buildRankRulesOverview(),
                    mainPipelineRules: loadMainPipelineRules(),
                    semanticMappings: semanticMappings,
                    semanticLevelMappings: semanticLevelMappings
                }));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: '规则总览读取失败: ' + e.message }));
            }
        })();
        return;
    }

    // ========== 打分规则管理 ==========
    if (req.method === 'GET' && req.url === '/api/scoring-rules') {
        try {
            const data = JSON.parse(fs.readFileSync(SCORING_RULES_PATH, 'utf8'));
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
            return res.end(JSON.stringify(data));
        } catch (e) {
            console.error('[api/scoring-rules] 读取失败 ' + SCORING_RULES_PATH + ': ' + e.message);
            if (e.code === 'ENOENT') {
                res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
                return res.end(JSON.stringify({ error: '打分规则文件未找到' }));
            }
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ error: '打分规则文件读取失败: ' + e.message }));
        }
    }

    if (req.method === 'PUT' && req.url === '/api/scoring-rules') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const update = JSON.parse(body);
                let current;
                try {
                    current = readRulesForUpdate(SCORING_RULES_PATH);
                } catch (readError) {
                    console.error('[api/scoring-rules] ' + readError.message);
                    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                    return res.end(JSON.stringify({ error: readError.message }));
                }

                if (update.rules !== undefined) current.rules = update.rules;
                if (update.system_prompt !== undefined) current.system_prompt = update.system_prompt;
                if (update.version !== undefined) current.version = update.version;
                if (update.enabled !== undefined) current.enabled = update.enabled;

                current.updated_at = new Date().toISOString().replace('Z', '+08:00');
                fs.writeFileSync(SCORING_RULES_PATH, JSON.stringify(current, null, 2), 'utf8');

                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({
                    message: '规则更新成功',
                    version: current.version,
                    updated_at: current.updated_at,
                    rules_length: (current.rules || '').length,
                }));
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: '无效的 JSON: ' + e.message }));
            }
        });
        return;
    }

    // ========== 解析规则管理 ==========
    if (req.method === 'GET' && req.url === '/api/parse-rules') {
        try {
            const data = JSON.parse(fs.readFileSync(PARSE_RULES_PATH, 'utf8'));
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
            return res.end(JSON.stringify(data));
        } catch (e) {
            console.error('[api/parse-rules] 读取失败 ' + PARSE_RULES_PATH + ': ' + e.message);
            if (e.code === 'ENOENT') {
                res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
                return res.end(JSON.stringify({ error: '解析规则文件未找到' }));
            }
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ error: '解析规则文件读取失败: ' + e.message }));
        }
    }

    if (req.method === 'PUT' && req.url === '/api/parse-rules') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const update = JSON.parse(body);
                let current;
                try {
                    current = readRulesForUpdate(PARSE_RULES_PATH);
                } catch (readError) {
                    console.error('[api/parse-rules] ' + readError.message);
                    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                    return res.end(JSON.stringify({ error: readError.message }));
                }

                if (update.rules !== undefined) current.rules = update.rules;
                if (update.version !== undefined) current.version = update.version;
                if (update.enabled !== undefined) current.enabled = update.enabled;

                current.updated_at = new Date().toISOString().replace('Z', '+08:00');
                fs.writeFileSync(PARSE_RULES_PATH, JSON.stringify(current, null, 2), 'utf8');

                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({
                    message: '解析规则更新成功',
                    version: current.version,
                    updated_at: current.updated_at,
                    rules_length: (current.rules || '').length,
                }));
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: '无效的 JSON: ' + e.message }));
            }
        });
        return;
    }

    // ========== 语义对照关系管理 API ==========
    // GET /api/semantic-mappings?category=product|function|level
    if (req.method === 'GET' && req.url.startsWith('/api/semantic-mappings')) {
        const query = req.url.includes('?') ? req.url.split('?')[1] : '';
        const params = {};
        query.split('&').forEach(p => { const kv = p.split('='); if (kv[0]) params[kv[0]] = decodeURIComponent(kv[1] || ''); });
        const category = params.category || '';

        (async () => {
            try {
                let sql = 'SELECT id, category, key_name, value_text, sort_order FROM ' + SEMANTIC_MAPPINGS_TABLE;
                const sqlParams = [];
                if (category && ['product','function','level'].includes(category)) {
                    sql += ' WHERE category = ?';
                    sqlParams.push(category);
                }
                sql += ' ORDER BY category, key_name, sort_order';
                const [rows] = await mysqlPool.execute(sql, sqlParams);

                // Group by key_name
                const grouped = {};
                rows.forEach(r => {
                    const k = r.category + '::' + r.key_name;
                    if (!grouped[k]) {
                        grouped[k] = { id: r.id, category: r.category, key_name: r.key_name, values: [] };
                    }
                    grouped[k].values.push(r.value_text);
                });

                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
                res.end(JSON.stringify({ data: Object.values(grouped) }));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: '查询失败: ' + e.message }));
            }
        })();
        return;
    }

    // POST /api/semantic-mappings — 保存（覆盖式写入 values 列表）
    if (req.method === 'POST' && req.url === '/api/semantic-mappings') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            (async () => {
                try {
                    const { category, key_name, values } = JSON.parse(body);
                    if (!category || !key_name || !values || !Array.isArray(values)) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: '缺少 category/key_name/values 字段' }));
                        return;
                    }
                    // 事务：先删后插
                    await mysqlPool.execute('DELETE FROM ' + SEMANTIC_MAPPINGS_TABLE + ' WHERE category=? AND key_name=?', [category, key_name]);
                    for (let i = 0; i < values.length; i++) {
                        await mysqlPool.execute(
                            'INSERT INTO ' + SEMANTIC_MAPPINGS_TABLE + ' (category, key_name, value_text, sort_order) VALUES (?,?,?,?)',
                            [category, key_name, values[i], i]
                        );
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ message: '保存成功', key_name, values, count: values.length }));
                    // 刷新缓存
                    refreshSemanticCache();
                } catch (e) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: '保存失败: ' + e.message }));
                }
            })();
        });
        return;
    }

    // DELETE /api/semantic-mappings?category=xxx&key_name=xxx
    if (req.method === 'DELETE' && req.url.startsWith('/api/semantic-mappings')) {
        const query = req.url.includes('?') ? req.url.split('?')[1] : '';
        const params = {};
        query.split('&').forEach(p => { const kv = p.split('='); if (kv[0]) params[kv[0]] = decodeURIComponent(kv[1] || ''); });
        const category = params.category || '';
        const key_name = params.key_name || '';

        (async () => {
            try {
                if (!category || !key_name) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: '缺少 category/key_name 参数' }));
                    return;
                }
                await mysqlPool.execute('DELETE FROM ' + SEMANTIC_MAPPINGS_TABLE + ' WHERE category=? AND key_name=?', [category, decodeURIComponent(key_name)]);
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ message: '删除成功' }));
                // 刷新缓存
                refreshSemanticCache();
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: '删除失败: ' + e.message }));
            }
        })();
        return;
    }

    // ========== 简历信息拼装（textSpan → description） ==========
    if (req.method === 'POST' && req.url === '/api/assemble') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { skeleton, resume } = JSON.parse(body);
                if (!skeleton || !resume) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ error: 'skeleton 和 resume 不能为空' }));
                }

                function assembleDescriptions(experiences) {
                    if (!Array.isArray(experiences)) return;
                    for (let i = 0; i < experiences.length; i++) {
                        const exp = experiences[i];
                        const span = exp.textSpan;
                        if (!span || typeof span !== 'string') continue;

                        let start = resume.indexOf(span);
                        if (start === -1) {
                            // 模糊匹配：取前10个字符
                            const short = span.substring(0, 10);
                            start = resume.indexOf(short);
                        }

                        if (start === -1) {
                            exp.description = '';
                            delete exp.textSpan;
                            continue;
                        }

                        // 找下一段经历的起始位置作为结束边界
                        let end = resume.length;
                        if (i + 1 < experiences.length) {
                            const nextSpan = experiences[i + 1].textSpan;
                            if (nextSpan) {
                                const nextStart = resume.indexOf(nextSpan, start + 1);
                                if (nextStart !== -1) end = nextStart;
                            }
                        }

                        exp.description = resume.substring(start, end).trim();
                        delete exp.textSpan;
                    }
                }

                // 拼装 workExperience 和 projectExperience
                assembleDescriptions(skeleton.workExperience);
                assembleDescriptions(skeleton.projectExperience);

                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify(skeleton));
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    // ========== 根据项目ID获取JD数据 ==========
    if (req.method === 'GET' && req.url.startsWith('/api/db/project-jd')) {
        const query = req.url.includes('?') ? req.url.split('?')[1] : '';
        const params = {};
        query.split('&').forEach(function(p) { if (p) { var kv = p.split('='); params[kv[0]] = decodeURIComponent(kv[1] || ''); } });
        const projectId = params.projectId;
        if (!projectId) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'projectId 不能为空' }));
        }

        (async () => {
            try {
                const sql = `
                    SELECT
                        j.company_name, j.job_title, j.department, j.work_location,
                        j.salary_range, j.min_salary, j.max_salary, j.sex,
                        j.industry, j.product, j.min_experience_year, j.max_experience_year,
                        j.min_age, j.max_age, j.education_level, j.education_major,
                        j.hopping_time, j.deduct_percent, j.job_response, j.must_have,
                        j.prefer, j.target_company,
                        j.hard_skills, j.experience_requirement, j.similar_positions,
                        j.rank_level, j.function_label
                    FROM project p
                    JOIN jd_summary j ON p.jd_id = j.id
                    WHERE p.id = ?
                `;
                const [rows] = await mysqlPool.execute(sql, [projectId]);
                if (rows.length === 0) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ error: '未找到项目ID: ' + projectId }));
                }
                const r = rows[0];

                // 分段组装
                var jdParts = [];
                if (r.company_name) jdParts.push('公司名称：' + r.company_name);
                if (r.job_title) jdParts.push('职位名称：' + r.job_title);
                if (r.department) jdParts.push('需求部门：' + r.department);
                if (r.work_location) jdParts.push('工作城市：' + r.work_location);
                if (r.salary_range) jdParts.push('薪资范围：' + r.salary_range);
                if (r.min_salary) jdParts.push('最低月薪：' + r.min_salary);
                if (r.max_salary) jdParts.push('最高月薪：' + r.max_salary);
                if (r.sex) jdParts.push('性别要求：' + r.sex);
                var jdText = jdParts.join('\n');

                var mustParts = [];
                if (r.industry) mustParts.push('行业：' + r.industry);
                if (r.product) mustParts.push('产品：' + r.product);
                if (r.min_experience_year != null) mustParts.push('最低工作年限：' + r.min_experience_year);
                if (r.max_experience_year != null) mustParts.push('最高工作年限：' + r.max_experience_year);
                if (r.min_age != null) mustParts.push('最小年龄：' + r.min_age);
                if (r.max_age != null) mustParts.push('最大年龄：' + r.max_age);
                if (r.education_level) mustParts.push('学历要求：' + r.education_level);
                if (r.education_major) mustParts.push('专业要求：' + r.education_major);
                if (r.hopping_time) mustParts.push('跳槽频率：' + r.hopping_time);
                if (r.deduct_percent) mustParts.push('扣除比例：' + r.deduct_percent);
                if (r.job_response) mustParts.push('工作职责：' + r.job_response);
                if (r.must_have) mustParts.push('原始要求：' + r.must_have);
                var mustHaveText = mustParts.join('\n');

                var preferText = r.prefer || '';
                var targetCompanyText = r.target_company || '';

                // 拼成完整 JD 文本
                var fullJd = '【职位信息】\n' + jdText;
                if (mustHaveText) fullJd += '\n\n【硬性要求】\n' + mustHaveText;
                if (preferText) fullJd += '\n\n【加分项】\n' + preferText;
                if (targetCompanyText) fullJd += '\n\n【目标公司】\n' + targetCompanyText;

                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({
                    jdText: jdText,
                    mustHaveText: mustHaveText,
                    preferText: preferText,
                    targetCompanyText: targetCompanyText,
                    fullJd: fullJd,
                    raw: r,
                }));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: '数据库查询失败: ' + e.message }));
            }
        })();
        return;
    }

    // ========== 根据简历ID获取简历内容 ==========
    if (req.method === 'GET' && req.url.startsWith('/api/db/resume')) {
        const query = req.url.includes('?') ? req.url.split('?')[1] : '';
        const params = {};
        query.split('&').forEach(function(p) { if (p) { var kv = p.split('='); params[kv[0]] = decodeURIComponent(kv[1] || ''); } });
        const resumeId = params.resumeId;
        if (!resumeId) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'resumeId 不能为空' }));
        }

        (async () => {
            try {
                const sql = `
                    SELECT resume_id, raw_resume_content, create_time, status
                    FROM resume_detail
                    WHERE resume_id = ?
                    ORDER BY create_time DESC
                    LIMIT 1
                `;
                const [rows] = await mysqlPool.execute(sql, [resumeId]);
                if (rows.length === 0) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ error: '未找到简历ID: ' + resumeId }));
                }
                const r = rows[0];
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({
                    resumeId: r.resume_id,
                    content: r.raw_resume_content || '',
                    createTime: r.create_time,
                    status: r.status,
                }));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: '数据库查询失败: ' + e.message }));
            }
        })();
        return;
    }

    // ========== 职能分析（向量召回 + LLM判断） ==========
    if (req.method === 'POST' && req.url === '/api/function-search') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { query } = JSON.parse(body);
                if (!query) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ error: 'query 不能为空' }));
                }

                // 从简历原文中提取高密度语义段落作为搜索query
                function extractSearchQuery(text) {
                    var parts = [];
                    var lines = text.split('\n').map(function(l) { return l.trim(); }).filter(function(l) { return l.length > 0; });

                    // === 1. 提取职位名称（不依赖日期格式） ===
                    // 策略：扫描所有行，找含职位关键词的短行（2-20字）
                    var posKeywords = /(?:工程师|经理|主管|总监|专员|助理|设计师|分析师|架构师|技术员|研究员|咨询师|策划师)/;
                    var noiseRe = /^(查看企业|搜索同事|还有|继续沟通|职责业绩|下属人数|工作地点|简历编号|外商独资|电子\/|男\s|女\s|\d{3}岁|方便联系|继续沟通|推荐职位|查看联系|收藏|转发|向TA索要|TA上传|附件简历|声明：|未填写|搜索同学)/;
                    var positions = [];
                    for (var i = 0; i < lines.length; i++) {
                        var line = lines[i];
                        if (line.length > 25 || line.length < 2) continue;
                        if (noiseRe.test(line)) continue;
                        if (posKeywords.test(line)) {
                            // 清理：去掉行首的序号、标点等
                            var pos = line.replace(/^[①②③④⑤⑥⑦⑧⑨⑩\d]+[.、)\]】】\s]*/, '').trim();
                            if (pos.length >= 2) positions.push(pos);
                        }
                    }
                    // 去重，保留前5个
                    var seen = {};
                    positions = positions.filter(function(p) {
                        if (seen[p]) return false;
                        seen[p] = true;
                        return true;
                    }).slice(0, 5);
                    if (positions.length) parts.push(positions.join(' '));

                    // === 2. 提取自我评价/技能描述（不依赖标签名） ===
                    // 策略：找"熟悉/擅长/精通"开头的句子，或"自我评价/个人总结"标签后的内容
                    var evalText = '';
                    // 先尝试标签
                    var evalLabel = text.match(/(?:自我评价|个人总结|自我描述|个人描述|自我介绍)[：:\s]*([\s\S]{10,300}?)(?=附件简历|对方已上传|TA上传|声明：|向TA索要|我的技能|语言能力|教育经历|$)/);
                    if (evalLabel) {
                        evalText = evalLabel[1].replace(/\n/g, ' ').trim();
                    }
                    // 如果标签没找到，用语义句子兜底
                    if (!evalText || evalText.length < 10) {
                        var sentences = [];
                        var skillRe = /(?:擅长|具备|熟悉|精通|拥有|善于|多年)[一-龥a-zA-Z，,。；;：:\s（）()\/·、]{8,100}[。；;]/g;
                        var m;
                        while ((m = skillRe.exec(text)) !== null) {
                            sentences.push(m[0].trim());
                            if (sentences.length >= 3) break;
                        }
                        if (sentences.length) evalText = sentences.join(' ');
                    }
                    if (evalText) parts.push(evalText.substring(0, 150));

                    if (parts.length === 0) return text.substring(0, 500);
                    return parts.join(' ');
                }

                // 提取LLM用的简历摘要
                function extractResumeSummary(text) {
                    var summary = [];
                    var basic = text.match(/(?:\[基本信息\]|##\s*基本信息)[\s\S]{10,200}?(?=\[|##)/);
                    if (basic) summary.push(basic[0].substring(0, 150).replace(/\n/g, ' '));
                    var intent = text.match(/求职意向[\s\S]{5,80}?(?=\[|##|\n\n)/);
                    if (intent) summary.push(intent[0].replace(/\n/g, ' '));
                    var workLines = text.match(/[一-龥a-zA-Z（）\(\)·\-]+（\d{4}\.\d{2}[^）]*）[一-龥\/·（）a-zA-Z\s]+/g);
                    if (workLines) summary.push('工作经历: ' + workLines.slice(0, 8).join('; '));
                    var evalSec = text.match(/自我评价[：:]*\s*([\s\S]{10,200}?)(?=\[|【|$)/);
                    if (evalSec) summary.push('自我评价: ' + evalSec[1].trim().substring(0, 150));
                    return summary.join('\n').substring(0, 600);
                }

                var searchQuery = extractSearchQuery(query);
                // Zvec 召回、按职能路径去重，再由 BGE Reranker 返回 Top 3
                const ragPayload = JSON.stringify({
                    collection: 'function_labels',
                    query: searchQuery,
                    top_k: 20,
                    rerank: true,
                    rerank_top_k: 3,
                });

                const ragUrl = new URL(RAG_BASE + '/search');
                const ragReq = http.request({
                    hostname: ragUrl.hostname,
                    port: ragUrl.port,
                    path: ragUrl.pathname,
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(ragPayload) }
                }, (ragRes) => {
                    let ragBody = '';
                    ragRes.on('data', chunk => ragBody += chunk);
                    ragRes.on('end', () => {
                        try {
                            const ragData = JSON.parse(ragBody);
                            var candidates = ragData.results || [];

                            if (candidates.length === 0) {
                                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                                return res.end(JSON.stringify({ query, search_query: searchQuery, results: [], total: 0, elapsed_ms: ragData.elapsed_ms || 0 }));
                            }

                            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                            res.end(JSON.stringify({
                                query,
                                search_query: searchQuery,
                                results: candidates.slice(0, 3),
                                total: Math.min(candidates.length, 3),
                                elapsed_ms: ragData.elapsed_ms || 0,
                                rank_source: 'zvec+bge-reranker',
                            }));

                        } catch (e) {
                            res.writeHead(500, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: 'RAG 响应解析失败' }));
                        }
                    });
                });
                ragReq.on('error', (e) => {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'RAG 服务不可用: ' + e.message }));
                });
                ragReq.write(ragPayload);
                ragReq.end();
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    if (req.method === 'GET' && req.url === '/api/default-test-case') {
        try {
            const content = fs.readFileSync(DEFAULT_TEST_CASE_PATH, 'utf8');
            const normalized = content.replace(/\r\n/g, '\n');
            const resumeMatch = normalized.match(/简历内容：\n\n([\s\S]*?)(?=JD内容：)/);
            const jdMatch = normalized.match(/JD内容：\n\n([\s\S]*?)(?=AI简历评估提示词)/);
            const rulesMatch = normalized.match(/AI简历评估提示词\n\n([\s\S]*)$/);
            const data = {
                resume: resumeMatch ? resumeMatch[1].trim() : '',
                jd: jdMatch ? jdMatch[1].trim() : '',
                rules: rulesMatch ? rulesMatch[1].trim() : '',
                resumeChars: resumeMatch ? resumeMatch[1].trim().length : 0,
                jdChars: jdMatch ? jdMatch[1].trim().length : 0,
                rulesChars: rulesMatch ? rulesMatch[1].trim().length : 0,
            };
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
            return res.end(JSON.stringify(data));
        } catch (e) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: '默认测试用例文件未找到' }));
        }
    }

    if (req.method === 'POST' && req.url === '/api/generate') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                JSON.parse(body);
                proxyGenerate(body, res);
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid JSON' }));
            }
        });
        return;
    }

    if (req.method === 'POST' && req.url === '/api/parse') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { resume, rules, model, thinking, temperature, max_tokens } = JSON.parse(body);
                if (!resume || !rules) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ error: '简历内容和解析规则不能为空' }));
                }
                const messages = [
                    { role: 'system', content: '你是一位专业的简历解析专家，擅长从简历中提取结构化信息。请严格按照用户提供的解析规则对简历进行解析。' },
                    { role: 'user', content: '=== 候选人简历 ===\n' + resume + '\n\n=== 解析规则 ===\n' + rules }
                ];
                streamChatCompletion(messages, { model, thinking, temperature, max_tokens }, res);
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    if (req.method === 'POST' && req.url === '/api/chat') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { messages, thinking, temperature, max_tokens } = JSON.parse(body);
                chatWithVLLM(messages, { thinking, temperature, max_tokens }, res);
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    // ========== 多轮打分 API ==========
    if (req.method === 'POST' && req.url === '/api/score-multi-round') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { jdText, resumeText, resumeInfo, rules, targetCompanies, thinking, temperature, max_tokens, resumeId, resume_id, projectId } = JSON.parse(body);
                if (!jdText || !resumeText) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ error: 'jdText 和 resumeText 不能为空' }));
                }

                // SSE headers
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive'
                });

                function sendEvent(event, data) {
                    res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
                }

                function callModelNonStream(sysPrompt, userPrompt, maxTok) {
                    return directVllmSemaphore.run(() => new Promise((resolve, reject) => {
                        // maxTok 为该轮的精准上限（已含20%预留），用户传入的 max_tokens 优先
                        const roundCap = maxTok || 2048;
                        const payload = {
                            model: MODEL,
                            messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }],
                            stream: false,
                            max_tokens: Math.min(max_tokens || roundCap, roundCap),
                            temperature: (typeof temperature === 'number') ? temperature : 0,
                            frequency_penalty: 0.3,  // 防止重复循环（如 "车载娱乐系统" 重复几十次）
                            chat_template_kwargs: { enable_thinking: false },
                        };
                        if (payload.temperature === 0) payload.seed = 42;
                        const payloadStr = JSON.stringify(payload);
                        const url = new URL(VLLM_BASE + '/v1/chat/completions');
                        const llmReq = http.request({
                            hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
                            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payloadStr) }
                        }, (llmRes) => {
                            let d = '';
                            llmRes.on('data', c => d += c);
                            llmRes.on('end', () => {
                                try {
                                    const j = JSON.parse(d);
                                    resolve((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '');
                                } catch(e) { reject(new Error('Parse error')); }
                            });
                        });
                        llmReq.on('error', reject);
                        llmReq.write(payloadStr);
                        llmReq.end();
                    }));
                }

                function extractJSON(text) {
                    // 去除思考标签
                    var cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                    // 尝试从```json```代码块中提取
                    var codeBlock = cleaned.match(/```json\s*([\s\S]*?)```/);
                    if (codeBlock) { try { return JSON.parse(codeBlock[1].trim()); } catch(e) {} }
                    // 尝试匹配最后一个完整JSON对象
                    var matches = cleaned.match(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g);
                    if (matches && matches.length) {
                        for (var i = matches.length - 1; i >= 0; i--) {
                            try { return JSON.parse(matches[i]); } catch(e) {}
                        }
                    }
                    // 兜底：贪婪匹配
                    var m = cleaned.match(/\{[\s\S]*\}/);
                    if (m) try { return JSON.parse(m[0]); } catch(e) {}
                    return null;
                }

                const SYS1 = '你是简历信息提取专家。输出紧凑JSON（无空格无换行），不要额外文字。\n\n提取要点：\n- 行业：从公司业务/产品领域推断（汽车/半导体/互联网/金融等）\n- mainProduct：最近工作的核心产品/系统名称（非公司名），20字内\n- mainProductDetail：1句话描述产品做什么+核心技术，50字内\n- mainFunction：核心职能方向（如"大模型开发""嵌入式开发"），非职位Title，15字内\n- mainFunctionDetail：职能工作内容+技术栈，50字内\n- otherProducts：历史其他产品线，最多5个，每个20字内，不重复\n- 无法确定填"未知"\n\nJSON格式：{"industry":"","mainProduct":"","mainProductDetail":"","otherProducts":[],"mainFunction":"","mainFunctionDetail":"","totalYears":0,"age":0,"latestCompany":"","latestPosition":"","education":"","school":"","jobCount":0,"avgTenure":0,"hasGap":false,"spcMention":false,"workLocation":"","willingToRelocate":false}';

                const SYS2_BASE = '你是产品匹配判断专家。\n' +
                    '【产品方向边界】\n' +
                    '- 同一大方向（汽车域内）：三电/电驱/电控/电源/车载电子；机器人域：本体/控制器/伺服/减速器；半导体域：前道/后道/封测\n' +
                    '- 不同方向（必判 Mismatch）：底盘≠三电、自动驾驶≠通用软件、汽车电子≠消费电子、工业电源≠车载电源\n' +
                    '- 仅提及产品名而无对应工作内容 → 视为不匹配；候选人任职 JD 目标公司+职位完全对应时可适度放宽推理\n' +
                    '- 禁止仅靠关键词判定匹配；可结合公司业务/客户/供应商合理推断，但不得超出合理范围\n' +
                    '【主线规则】非主线经历（篇幅<50% 或非核心职责或近 3 年时长<60%）最高计 10 分；边缘经历（占比<20% 或辅助角色）计 0 分\n' +
                    '【对照表使用】候选人产品名可能与 JD 不同（别名/同义词），参考下方对照表模糊匹配\n' +
                    '\n评分：产品主线+有工作内容+行业匹配=20分；产品+工作内容+行业不匹配=10分；行业匹配+仅提及=5分；不匹配=0分\n' +
                    '多产品扣分：1条不扣；2条-5分；≥3条-10分。连续性：近1年主线不扣；新切入-5分；跨域-10分\n' +
                    '输出JSON（reasoning限20字）：{"productScore":分,"matchLevel":"Match/Partial/Mismatch","reasoning":"简短依据","multiProductDeduct":扣分,"continuityDeduct":扣分}';

                const SYS3_BASE = '你是职能匹配判断专家。\n' +
                    '【职能分类边界（跨大类必判 Mismatch）】\n' +
                    '- 研发类：软件/硬件/系统/测试/仿真/算法/机械结构\n' +
                    '- To C 营销类：区域销售/渠道管理/产品规划/产品营销/用户运营\n' +
                    '- 职能类：HR/财务/行政（单独分类，不与研发、营销混淆）\n' +
                    '- 研发内部细分错配（如硬件≠软件、测试≠算法）最高计 10 分（Partial）\n' +
                    '【主线规则】满足任意 2 条即为主线：①篇幅占比≥50% ②岗位职责为核心主导（非辅助/配合）③持续时间占近 3 年≥60%\n' +
                    '约束：非主线经历不得标 Match，最高 10 分；边缘经历（占比<20% 或辅助角色）计 0 分\n' +
                    '【对照表使用】候选人职能可能与 JD 名称不同，参考下方对照表判断是否为相邻职能\n' +
                    '\n评分：主线职能完全匹配=20分；相邻职能=10分；次要参与=5分；边缘/无关=0分\n' +
                    '输出JSON（reasoning限20字）：{"functionScore":分,"matchLevel":"Match/Partial/Mismatch","reasoning":"简短依据"}';

                const SYS23_BASE = '你同时负责产品匹配和职能匹配判断。必须分别独立判断两个维度，输出紧凑JSON，不要额外文字。\n\n' +
                    '【产品方向边界】\n' +
                    '- 同一大方向（汽车域内）：三电/电驱/电控/电源/车载电子；机器人域：本体/控制器/伺服/减速器；半导体域：前道/后道/封测\n' +
                    '- 不同方向（必判 Mismatch）：底盘≠三电、自动驾驶≠通用软件、汽车电子≠消费电子、工业电源≠车载电源\n' +
                    '- 半导体细分必须严格区分：光刻工艺≠PIE/良率整合/封装/键合/薄膜/刻蚀/泛制程；6/8寸光刻≠纯12寸经验\n' +
                    '- 仅提及产品名而无对应工作内容 → 视为不匹配；目标公司+职位完全对应时可适度放宽推理\n' +
                    '- 禁止仅靠关键词判定匹配；可结合公司业务/客户/供应商合理推断，但不得超出合理范围\n' +
                    '产品关系 relation 只能是 exact/adjacent/broad_only/different/unknown；JD明确必须项缺少直接证据时写入 product.missingMustHave。\n' +
                    '产品评分：产品主线+有工作内容+行业匹配=20；产品+工作内容+行业不匹配=10；行业匹配+仅提及=5；不匹配=0。多产品扣分：1条不扣；2条-5；≥3条-10。连续性：近1年主线不扣；新切入-5；跨域-10。\n\n' +
                    '【职能分类边界（跨大类必判 Mismatch）】\n' +
                    '- 研发类：软件/硬件/系统/测试/仿真/算法/机械结构\n' +
                    '- To C 营销类：区域销售/渠道管理/产品规划/产品营销/用户运营\n' +
                    '- 职能类：HR/财务/行政（单独分类，不与研发、营销混淆）\n' +
                    '- 研发内部细分错配（如硬件≠软件、测试≠算法）最高计 10 分（Partial）\n' +
                    '- 光刻岗位必须区分：光刻工艺开发/维护/Track/曝光/Overlay/CD 可匹配；PIE整合、良率、封装、键合、质量、泛设备维护不是光刻主责。\n' +
                    '职能关系 relation 只能是 exact/adjacent/broad_only/different/unknown；JD明确必须项缺少直接证据时写入 function.missingMustHave。\n' +
                    '职能评分：主线职能完全匹配=20；相邻职能=10；次要参与=5；边缘/无关=0。\n\n' +
                    '【主线规则】非主线经历（篇幅<50% 或非核心职责或近 3 年时长<60%）最高计 10 分；边缘经历（占比<20% 或辅助角色）计 0 分。\n' +
                    '输出格式：{"product":{"productScore":分,"matchLevel":"Match/Partial/Mismatch","relation":"exact/adjacent/broad_only/different/unknown","mismatchType":"none/product_boundary/missing_must_have/insufficient_evidence/non_mainline","missingMustHave":[],"evidence":"简短证据","reasoning":"20字内依据","multiProductDeduct":扣分,"continuityDeduct":扣分},"function":{"functionScore":分,"matchLevel":"Match/Partial/Mismatch","relation":"exact/adjacent/broad_only/different/unknown","mismatchType":"none/function_boundary/missing_must_have/insufficient_evidence/non_mainline","missingMustHave":[],"evidence":"简短证据","reasoning":"20字内依据"}}';

                // Step 4: 逐项对比JD要求与候选人信息
                const SYS4 = '你是简历评估助手。下面给你JD的每条硬性要求和候选人的对应信息，请逐条对比判断是否满足。\n\n' +
                    '规则：\n' +
                    '- 工作年限：看候选人实际工作年限是否在JD要求范围内\n' +
                    '- 年龄：看候选人年龄是否在JD要求范围内\n' +
                    '- 学历：本科<硕士<博士，高于要求算满足\n' +
                    '- 跳槽频率：看候选人近5年工作段数是否超过JD上限\n' +
                    '- 目标公司：看候选人当前公司是否在JD目标公司列表中（模糊匹配）\n' +
                    '- 工作地点：只要候选人意向城市中包含JD要求的任一城市即算满足\n' +
                    '- 产品/职能：参考已评估结果，Match即满足\n\n' +
                    '输出严格JSON（每条item只需name+met，不要输出jd和candidate）：\n' +
                    '{"items":[{"name":"项目名","met":true/false},...],' +
                    '"continuityScore":10或5或0,"educationScore":10或5或0,' +
                    '"preferMet":"all/partial/none",' +
                    '"jobHoppingStability":"stable/normal/unstable"}';

                (async () => {
                    // 预加载语义对照数据
                    sendEvent('step', { step: 0, name: '加载语义对照表', status: 'running' });
                    var productMapping = semanticCache.product;
                    var funcMapping = semanticCache.function;
                    var levelMapping = semanticCache.level;
                    var SYS2 = SYS2_BASE;
                    if (semanticCache.product) SYS2 += '\n\n【产品名对照表（JD产品名 → 别名/同义词）】\n' + semanticCache.product;
                    var SYS3 = SYS3_BASE;
                    if (semanticCache.function) SYS3 += '\n\n【职能对照表（JD职能名 → 相邻职能）】\n' + semanticCache.function;
                    var SYS23 = SYS23_BASE;
                    if (semanticCache.product) SYS23 += '\n\n【产品名对照表（JD产品名 → 别名/同义词）】\n' + semanticCache.product;
                    if (semanticCache.function) SYS23 += '\n\n【职能对照表（JD职能名 → 相邻职能）】\n' + semanticCache.function;
                    sendEvent('step', { step: 0, name: '加载语义对照表', status: 'done' });

                    // Round 1
                    sendEvent('step', { step: 1, name: '简历信息提取', status: 'running' });
                    var resumeIdForCache = normalizeResumeIdForCache({ resumeId: resumeId, resume_id: resume_id });
                    var r1StartTs = Date.now();
                    var info, r1Source = 'live';
                    if (resumeInfo && typeof resumeInfo === 'object') {
                        info = resumeInfo;
                        r1Source = 'request-cache';
                    } else if (resumeIdForCache) {
                        var cachedR1 = await readResumeR1Cache(resumeIdForCache, R1_CACHE_PROMPT_VERSION);
                        if (cachedR1) {
                            info = cachedR1.info;
                            r1Source = 'db-cache';
                        }
                    }
                    if (!info) {
                        var r1Shared = await runR1Singleflight(resumeIdForCache, async function() {
                            var parsed = await readStructuredResumeR1(resumeIdForCache, resumeText);
                            if (!parsed) {
                                parsed = finalizeIndexedR1(extractJSON(await callModelNonStream(indexedR1SystemPrompt(SYS1), indexedR1UserPrompt(resumeText), 600)) || {}, resumeText);
                            }
                            if (!isUsableR1Info(parsed)) throw new Error('R1 输出缺少有效经历和核心字段');
                            if (resumeIdForCache && isUsableR1Info(parsed)) {
                                await writeResumeR1Cache(resumeIdForCache, parsed, Date.now() - r1StartTs, R1_CACHE_PROMPT_VERSION);
                            }
                            return parsed;
                        });
                        info = normalizeResumeInfo(r1Shared.info || {});
                        r1Source = r1Shared.shared ? 'singleflight' : (info.r1ExtractionMode === 'db-structured-v1' ? 'db-structured' : 'live');
                    }
                    sendEvent('step', { step: 1, name: '简历信息提取', status: 'done', result: info, source: r1Source, cached: r1Source !== 'live', elapsedMs: Date.now() - r1StartTs, cachePromptVersion: R1_CACHE_PROMPT_VERSION });

                    // Round 2 + 3
                    sendEvent('step', { step: 2, name: '产品匹配判断', status: 'running' });
                    sendEvent('step', { step: 3, name: '职能匹配判断', status: 'running' });
                    var jdDuty = (jdText.match(/工作职责[：:]\s*([\s\S]*?)(?=\n\S|原始要求|【|$)/) || [])[1] || '';
                    var jdRawReq = (jdText.match(/原始要求[：:]\s*([\s\S]*?)(?=\n\S|【|$)/) || [])[1] || '';
                    info = normalizeResumeInfo(info);
                    var otherProds = (info?.otherProducts || []).join('、');
                    const r23Input = '【JD信息】\nJD产品：' + (jdText.match(/产品[：:]\s*(.+)/)?.[1] || '未知') + '\nJD行业：' + (jdText.match(/行业[：:]\s*(.+)/)?.[1] || '未知') + '\nJD职位：' + (jdText.match(/职位名称[：:]\s*(.+)/)?.[1] || '未知') + '\nJD目标公司：' + (targetCompanies || '无') + '\nJD工作职责：' + (jdDuty || '无') + '\nJD原始要求：' + (jdRawReq || '无') + '\n\n【候选人提取信息】\n行业=' + (info?.industry || '') + '\n主线产品=' + (info?.mainProduct || '') + '\n产品工作内容=' + (info?.mainProductDetail || '') + '\n其他产品=' + (otherProds || '无') + '\n职能=' + (info?.mainFunction || '') + '\n职能内容=' + (info?.mainFunctionDetail || '') + '\n最近公司=' + (info?.latestCompany || '') + '\n最近职位=' + (info?.latestPosition || '') + '\n\n【候选人原始简历（参考，以提取信息为准）】\n' + (resumeText || '').substring(0, 2000);
                    const r23 = await callModelNonStream(SYS23, r23Input, 760);
                    const combined23 = requireExtractedJSON('R2/R3', r23, extractJSON(r23));
                    const prod = normalizeStructuredMatch((combined23.product && typeof combined23.product === 'object') ? combined23.product : (combined23.productScore !== undefined ? combined23 : {}), 'productScore');
                    const func = normalizeStructuredMatch((combined23.function && typeof combined23.function === 'object') ? combined23.function : (combined23.functionScore !== undefined ? combined23 : {}), 'functionScore');
                    sendEvent('step', { step: 2, name: '产品匹配判断', status: 'done', result: prod });
                    sendEvent('step', { step: 3, name: '职能匹配判断', status: 'done', result: func });

                    // Round 4 - 逐项对比JD要求与候选人信息
                    sendEvent('step', { step: 4, name: '最终评分计算', status: 'running' });

                    // 从JD中提取各要求字段
                    var jdIndustry = (jdText.match(/行业[：:]\s*(.+)/) || [])[1] || '';
                    var jdProduct = (jdText.match(/产品[：:]\s*(.+)/) || [])[1] || '';
                    var jdMinExp = (jdText.match(/最低工作年限[：:]\s*(\d+)/) || [])[1] || '';
                    var jdMaxExp = (jdText.match(/最高工作年限[：:]\s*(\d+)/) || [])[1] || '';
                    var jdMinAge = (jdText.match(/最小年龄[：:]\s*(\d+)/) || [])[1] || '';
                    var jdMaxAge = (jdText.match(/最大年龄[：:]\s*(\d+)/) || [])[1] || '';
                    var jdEdu = (jdText.match(/学历要求[：:]\s*(.+)/) || [])[1] || '';
                    var jdHopping = (jdText.match(/跳槽频率[：:]\s*(.+)/) || [])[1] || '';
                    var jdLocation = (jdText.match(/工作(?:城市|地点)[：:]\s*(.+)/) || [])[1] || '';
                    var jdTitle = (jdText.match(/职位名称[：:]\s*(.+)/) || [])[1] || '';
                    var jdRank = (jdText.match(/职级[：:]\s*(.+)/) || [])[1] || '';

                    // 逐条列出对比
                    var r4Input = '请逐条对比以下JD要求与候选人信息，判断每条是否满足：\n\n';
                    r4Input += '【JD硬性要求 vs 候选人信息】\n';
                    r4Input += '1. 行业：JD要求="' + jdIndustry + '" | 候选人行业="' + (info?.industry || '') + '"\n';
                    r4Input += '2. 产品：JD要求="' + jdProduct + '" | 候选人主线产品="' + (info?.mainProduct || '') + '"\n';
                    r4Input += '3. 工作年限：JD要求=' + jdMinExp + '-' + jdMaxExp + '年 | 候选人=' + (info?.totalYears || '') + '年\n';
                    r4Input += '4. 年龄：JD要求=' + jdMinAge + '-' + jdMaxAge + '岁 | 候选人=' + (info?.age || '') + '岁\n';
                    r4Input += '5. 学历：JD要求="' + jdEdu + '" | 候选人="' + (info?.education || '') + '"\n';
                    r4Input += '6. 职级：JD要求="' + jdRank + '" | 候选人职级="' + (info?.latestPosition || '') + '"\n';
                    if (levelMapping) r4Input += '   （职级对照参考：\n' + levelMapping + '\n   ）\n';
                    r4Input += '7. 职位：JD要求="' + jdTitle + '" | 候选人职位="' + (info?.latestPosition || '') + '"\n';
                    r4Input += '8. 跳槽频率：JD要求="' + jdHopping + '" | 候选人近5年' + (info?.jobCount || '?') + '段，平均' + (info?.avgTenure || '?') + '年/段\n';
                    r4Input += '9. 工作地点：JD要求="' + jdLocation + '" | 候选人="' + (info?.workLocation || '') + '"\n';
                    r4Input += '10. 目标公司：JD目标公司="' + (targetCompanies || '无') + '" | 候选人当前公司="' + (info?.latestCompany || '') + '"\n';
                    r4Input += '11. SPC技能：JD要求有SPC | 候选人=' + (info?.spcMention ? '有' : '未提及') + '\n';

                    r4Input += '\n【已评估维度】\n';
                    r4Input += '产品匹配=' + (prod?.productScore || 0) + '分(' + (prod?.matchLevel || '?') + ') ' + (prod?.reasoning || '') + '\n';
                    r4Input += '职能匹配=' + (func?.functionScore || 0) + '分(' + (func?.matchLevel || '?') + ') ' + (func?.reasoning || '') + '\n';

                    r4Input += '\n请逐条判断每项是否满足(met=true/false)，输出JSON。';

                    const r4 = await callModelNonStream(SYS4, r4Input, 720);
                    const dim = requireExtractedJSON('R4', r4, extractJSON(r4));
                    console.log('[DEBUG SYS4 raw items]', JSON.stringify(dim?.items?.map(function(i){return i.name;})));

                    // === 代码计算最终总分 ===
                    var productScore = prod?.productScore || 0;
                    var functionScore = func?.functionScore || 0;
                    var continuityScore = dim?.continuityScore || 0;
                    var educationScore = dim?.educationScore || 0;
                    var baseScore = productScore + functionScore + continuityScore + educationScore;

                    // 从items数组计算Must满足率，用代码覆盖关键项
                    var items = dim?.items || [];

                    // 工作地点：候选人的意向地点包含JD城市即满足，或者愿意relocate也算
                    var jdCities = jdLocation.split(/[\/、,，\s]+/).filter(Boolean);
                    var candCities = (info?.workLocation || '').split(/[\/、,，\s]+/).filter(Boolean);
                    var locationMet = jdCities.some(function(jc) {
                        return candCities.some(function(cc) {
                            return cc.indexOf(jc) >= 0 || jc.indexOf(cc) >= 0;
                        });
                    });
                    if (!locationMet && (info?.willingToRelocate === true || info?.willingToRelocate === '是')) {
                        locationMet = true;
                    }

                    // 代码级目标公司匹配：模糊包含
                    var targetList = (targetCompanies || '').replace(/^\[|\]$/g, '').trim().split(/[、,，\s]+/).filter(Boolean);
                    var candCompany = info?.latestCompany || '';
                    var targetMet = targetList.some(function(tc) {
                        return candCompany.indexOf(tc) >= 0 || tc.indexOf(candCompany) >= 0;
                    });

                    // 代码级工作年限匹配
                    var expYears = parseFloat(info?.totalYears) || 0;
                    var minExp = parseFloat(jdMinExp) || 0;
                    var maxExp = parseFloat(jdMaxExp) || 99;
                    var expMet = expYears >= minExp && expYears <= maxExp;
                    // 工作年限严重不达标：阶梯处罚
                    var expGap = minExp - expYears;
                    var expPenalty = 0;  // 额外扣分
                    if (!expMet && expGap > 0) {
                        if (expGap >= 3) {
                            expPenalty = 20;  // 差距≥3年：严重不达标
                        } else if (expGap >= 1) {
                            expPenalty = 10;  // 差距1-3年：明显不足
                        } else {
                            expPenalty = 3;   // 差距<1年：轻微
                        }
                    }

                    // 代码级年龄匹配
                    var age = parseFloat(info?.age) || 0;
                    var minAge = parseFloat(jdMinAge) || 0;
                    var maxAge = parseFloat(jdMaxAge) || 99;
                    var ageUnderMin = age > 0 && age < minAge;
                    var ageOverMax = age > maxAge;
                    var ageMet = !ageUnderMin;

                    // 代码级学历匹配
                    var eduMap = {'高中':1,'中专':1,'大专':2,'专科':2,'本科':3,'硕士':4,'博士':5};
                    var jdEduLevel = eduMap[jdEdu] || 3;
                    var candEduLevel = 0;
                    for (var ek in eduMap) {
                        if ((info?.education || '').indexOf(ek) >= 0) candEduLevel = Math.max(candEduLevel, eduMap[ek]);
                    }
                    var eduMet = candEduLevel >= jdEduLevel;
                    console.log('[DEBUG match] loc=' + locationMet + ' target=' + targetMet + ' exp=' + expMet + ' age=' + ageMet + ' edu=' + eduMet);

                    // 代码级职级匹配（语义对照表）
                    // 职级档次: 初级=1, 中级(工程师)=2, 高级=3, 专家/主管=4, 经理=5, 高级经理=6, 总监=7, 总经理/VP=8, 总裁=9
                    var rankLevels = {
                        '初级':1, '初级工程师':1, '助理工程师':1, 'Junior':1,
                        '工程师':2, 'Engineer':2,
                        '高级工程师':3, 'Senior Engineer':3, 'Sr Engineer':3,
                        '资深工程师':4, 'Staff Engineer':4,
                        '主管':4, 'Supervisor':4, 'Team Lead':4,
                        '专家':5, 'Expert':5,
                        '经理':5, 'Manager':5,
                        '高级经理':6, 'Senior Manager':6,
                        '副总监':6, 'Associate Director':6,
                        '总监':7, 'Director':7,
                        '高级总监':8, 'Senior Director':8,
                        '总经理':8, 'GM':8, 'General Manager':8,
                        '副总裁':9, 'VP':9, 'Vice President':9,
                        '总裁':10, 'President':10
                    };
                    // 从语义对照表补充职级映射
                    if (semanticCache.level) {
                        var lvLines = semanticCache.level.split('\n');
                        lvLines.forEach(function(line) {
                            var parts = line.split(' → ');
                            var key = parts[0];
                            var vals = (parts[1] || '').split('、');
                            // 确保 key_name 有档位
                            if (!rankLevels[key]) rankLevels[key] = 3; // 默认高级
                            vals.forEach(function(v) { if (v && !rankLevels[v]) rankLevels[v] = rankLevels[key]; });
                        });
                    }

                    function getLevelRank(text) {
                        if (!text) return 0;
                        var best = 0;
                        for (var lk in rankLevels) {
                            if (text.indexOf(lk) >= 0 && rankLevels[lk] > best) {
                                best = rankLevels[lk];
                            }
                        }
                        return best;
                    }

                    var jdRankLevel = getLevelRank((jdRank || '') + (jdTitle || ''));
                    var candRankLevel = getLevelRank((info?.latestPosition || '') + (info?.mainFunction || ''));
                    // 职级匹配：候选人 ≥ JD要求，或双方都无要求
                    var rankMet = jdRankLevel === 0 || candRankLevel >= jdRankLevel;
                    console.log('[DEBUG rank] jdRankLevel=' + jdRankLevel + ' candRankLevel=' + candRankLevel + ' met=' + rankMet);
                    console.log('[DEBUG targetList]', targetCompanies, '| candCompany=', candCompany);

                    // 目标公司无要求时不算缺失
                    var hasTargetList = targetList.length > 0;
                    if (!hasTargetList) targetMet = true;

                    // 代码级产品匹配兜底：目标公司+职能Match → 产品例外计20分
                    if (targetMet && func?.matchLevel === 'Match' && prod?.relation !== 'different' && !(prod?.missingMustHave || []).length) {
                        prod.matchLevel = 'Match';
                        prod.relation = prod.relation === 'unknown' ? 'exact' : prod.relation;
                        prod.productScore = Math.max(prod?.productScore || 0, 20);
                        console.log('[DEBUG product override] target+func match → product=Match/20');
                    }

                    // 职能Match时职位也按匹配算（语义等价，不扣字面Title）
                    var positionMetViaFunc = func?.matchLevel === 'Match';

                    // 跳槽频率：JD没要求时不算缺失
                    var hasHoppingReq = jdHopping && jdHopping.trim();

                    // 覆盖items中的关键项
                    items = items.map(function(it) {
                        if (it.name === '行业') it.met = (prod?.matchLevel !== 'Mismatch');
                        if (it.name === '产品') it.met = (prod?.matchLevel === 'Match');
                        if (it.name === '工作地点') { it.met = locationMet; it.jd = jdLocation; it.candidate = info?.workLocation || ''; }
                        if (it.name === '目标公司') { it.met = targetMet; it.jd = targetCompanies || '无要求'; it.candidate = candCompany; }
                        if (it.name === '工作年限') { it.met = expMet; it.jd = jdMinExp + '-' + jdMaxExp + '年'; it.candidate = expYears + '年'; }
                        if (it.name === '年龄') { it.met = ageMet; it.jd = jdMinAge + '-' + jdMaxAge + '岁'; it.candidate = age + '岁'; }
                        if (it.name === '学历') { it.met = eduMet; it.jd = jdEdu; it.candidate = info?.education || ''; }
                        if (it.name === '职位') { if (positionMetViaFunc) it.met = true; }
                        if (it.name === '职级') { if (rankMet) it.met = true; }
                        if (it.name === '跳槽频率') { if (!hasHoppingReq) it.met = true; }
                        return it;
                    });
                    console.log('[DEBUG items after override]', JSON.stringify(items.map(function(i){return {n:i.name, m:i.met};})));
                    var metCount = items.filter(function(it) { return it.met === true; }).length;
                    var totalCount = items.length || 1;
                    var mustPct = totalCount > 0 ? Math.round(metCount * 100 / totalCount) : 0;

                    // 从items中提取缺失项
                    var missingItems = items.filter(function(it) { return it.met === false; }).map(function(it) { return it.name; });
                    normalizeStringArray(prod?.missingMustHave).forEach(function(it) { if (missingItems.indexOf('产品Must:' + it) < 0) missingItems.push('产品Must:' + it); });
                    normalizeStringArray(func?.missingMustHave).forEach(function(it) { if (missingItems.indexOf('职能Must:' + it) < 0) missingItems.push('职能Must:' + it); });

                    // Gate判定：产品+职能主线
                    // 强Gate规则（scoring_rules v3.0 第2条）：产品/职能任一 Mismatch → 直接 Mismatch 封顶30
                    var prodMatch = (prod?.matchLevel === 'Match');
                    var funcMatch = (func?.matchLevel === 'Match');
                    var prodMismatch = (prod?.matchLevel === 'Mismatch');
                    var funcMismatch = (func?.matchLevel === 'Mismatch');
                    var gatePath = 'Match';
                    if (prodMismatch || funcMismatch || mustPct < 30) {
                        gatePath = 'Mismatch';
                    } else if (mustPct < 60 || !prodMatch || !funcMatch) {
                        gatePath = 'Partial';
                    }
                    // 工作年限严重不达标（差距≥3年）：强制降级到Partial
                    if (expPenalty >= 20 && gatePath === 'Match') {
                        gatePath = 'Partial';
                    }

                    // Must缺失扣分（仅Match/Partial路径）：每缺1条扣3分（scoring_rules v3.0 第3条）
                    var deductScore = 0;
                    if (gatePath !== 'Mismatch') {
                        deductScore = missingItems.length * 3;
                    }

                    // 加分项（用代码级匹配结果）
                    var bonusScore = 0;
                    // 目标公司：匹配+20，无要求+10（不扣候选人的分）
                    if (targetMet && hasTargetList) bonusScore += 20;
                    else if (targetMet && !hasTargetList) bonusScore += 10;

                    var prefer = dim?.preferMet || 'none';
                    if (prefer === 'all') bonusScore += 10;
                    else if (prefer === 'partial') bonusScore += 5;

                    var hop = dim?.jobHoppingStability || 'normal';
                    if (hop === 'stable') bonusScore += 5;
                    else if (hop === 'normal') bonusScore += 2;

                    // 产品+职能双Match核心能力奖励
                    if (prodMatch && funcMatch) bonusScore += 5;

                    // 地点：代码级判断
                    if (locationMet) bonusScore += 5;

                    // 总分（含工作年限阶梯处罚）
                    var finalScore = baseScore + bonusScore - deductScore - expPenalty;
                    if (gatePath === 'Partial') finalScore = Math.min(finalScore, 59);
                    if (gatePath === 'Mismatch') finalScore = Math.min(finalScore, 30);
                    // Must有缺失时封顶（硬性要求不满足不能满分）
                    if (missingItems.length >= 3) finalScore = Math.min(finalScore, 79);
                    else if (missingItems.length >= 1) finalScore = Math.min(finalScore, 95);
                    finalScore = Math.max(0, Math.min(100, finalScore));

                    // 推荐等级
                    var overallRecommendation = '不需要联系';
                    if (finalScore >= 80) overallRecommendation = '强烈推荐';
                    else if (finalScore >= 60) overallRecommendation = '推荐';
                    else if (finalScore >= 50) overallRecommendation = '需电话确认';
                    else if (finalScore >= 40) overallRecommendation = '需人工查看';
                    else if (finalScore >= 20) overallRecommendation = '不建议联系';

                    // === 生成原因列表（代码主导，结合LLM补充） ===
                    var reasons = [];
                    var jdProductStr = jdProduct || '未知';
                    var jdTitleStr = jdTitle || '未知';
                    var candProductStr = info?.mainProduct || '未知';
                    var candFuncStr = info?.mainFunction || '未知';
                    var candCompanyStr = info?.latestCompany || '';
                    var candFuncDetail = info?.mainFunctionDetail || '';

                    // 核心：产品+职能匹配判断
                    var prodOk = prod?.matchLevel === 'Match';
                    var funcOk = func?.matchLevel === 'Match';

                    if (gatePath === 'Mismatch') {
                        // 一票否决原因
                        if (!prodOk) {
                            var prodReason = '产品主线为' + candProductStr;
                            if (candCompanyStr) prodReason += '（' + candCompanyStr + '）';
                            prodReason += '，JD要求' + jdProductStr + '，两者属不同产品方向';
                            if (candProductStr !== '未知' && jdProductStr !== '未知') {
                                prodReason += '（' + candProductStr + '≠' + jdProductStr + '）';
                            }
                            reasons.push(prodReason);
                        }
                        if (!funcOk) {
                            var funcReason = '职能主线为' + candFuncStr;
                            if (candFuncDetail) funcReason += '（' + candFuncDetail.substring(0, 50) + '）';
                            funcReason += '，JD要求' + jdTitleStr + '，职能领域不匹配';
                            reasons.push(funcReason);
                        }
                        if (!prodOk && !funcOk) {
                            reasons.push('产品+职能主线均不匹配，触发强Gate一票否决规则');
                        } else {
                            reasons.push('Must满足率仅' + mustPct + '%，触发Mismatch封顶规则');
                        }
                        if (!expMet) {
                            reasons.push('工作年限严重不达标：JD要求' + minExp + '年，候选人仅' + expYears + '年（差距' + expGap + '年）');
                        }
                    } else if (gatePath === 'Partial') {
                        if (prodOk && !funcOk) {
                            reasons.push('产品匹配（' + candProductStr + '=' + jdProductStr + '），但职能仅部分匹配');
                            reasons.push('职能主线为' + candFuncStr + '，与JD要求' + jdTitleStr + '不完全一致');
                        } else if (!prodOk && funcOk) {
                            reasons.push('职能匹配，但产品仅部分匹配（候选人' + candProductStr + '，JD要求' + jdProductStr + '）');
                        } else {
                            reasons.push('产品+职能均为部分匹配，进入Partial路径');
                        }
                        if (missingItems.length > 0) {
                            reasons.push('关键缺失项：' + missingItems.slice(0, 3).join('、'));
                        }
                        if (!expMet) {
                            reasons.push('工作年限严重不达标：JD要求' + minExp + '年，候选人仅' + expYears + '年（差距' + expGap + '年），扣' + expPenalty + '分');
                        }
                    } else {
                        // Match路径
                        if (prodOk) {
                            if (candProductStr !== '未知') {
                                reasons.push('产品匹配：候选人' + candProductStr + '方向与JD要求的' + jdProductStr + '一致');
                            } else if (prod?.reasoning) {
                                reasons.push('产品匹配：' + prod.reasoning);
                            } else {
                                reasons.push('产品匹配：与JD要求的' + jdProductStr + '一致');
                            }
                        }
                        if (funcOk && candFuncDetail) {
                            reasons.push('职能匹配：候选人' + candFuncDetail.substring(0, 60) + '，直接匹配JD' + jdTitleStr + '岗位要求');
                        } else if (funcOk) {
                            reasons.push('职能匹配：候选人' + candFuncStr + '经验与JD' + jdTitleStr + '岗位一致');
                        }
                        // 补充项
                        if (targetMet && hasTargetList) reasons.push('目标公司匹配：候选人当前在' + candCompanyStr + '任职');
                        if (!expMet) {
                            reasons.push('工作年限严重不达标：JD要求' + minExp + '年，候选人仅' + expYears + '年（差距' + (minExp - expYears) + '年），扣' + expPenalty + '分');
                        }
                        if (missingItems.length > 0) {
                            reasons.push('不满足项：' + missingItems.join('、'));
                        }
                    }

                    // 最后：如果LLM也有reasons，且代码生成的不够，补充LLM的
                    if (dim?.reasons && Array.isArray(dim.reasons)) {
                        var llmReasons = dim.reasons.filter(function(r) { return r && r.trim(); });
                        if (reasons.length < 2 && llmReasons.length > 0) {
                            reasons = reasons.concat(llmReasons.slice(0, 3));
                        }
                    }

                    if (prod?.relation && prod.relation !== 'exact') {
                        reasons.push('产品关系=' + prod.relation + (prod?.evidence ? '，证据：' + prod.evidence : '') + (prod?.missingMustHave?.length ? '，缺失：' + prod.missingMustHave.join('、') : ''));
                    }
                    if (func?.relation && func.relation !== 'exact') {
                        reasons.push('职能关系=' + func.relation + (func?.evidence ? '，证据：' + func.evidence : '') + (func?.missingMustHave?.length ? '，缺失：' + func.missingMustHave.join('、') : ''));
                    }

                    var projectProtection = applyProjectScoreProtections(projectId, finalScore, { resumeText: resumeText, info: info, prod: prod, func: func });
                    if (projectProtection.finalScore > finalScore) {
                        reasons.push(projectProtection.hits[0].name + '，分数保护到' + projectProtection.finalScore + '分（原' + Math.round(finalScore) + '分）');
                        finalScore = projectProtection.finalScore;
                    }

                    var feedbackRuleReview = applyFeedbackHardRules(projectId, {
                        jdText: jdText,
                        resumeText: resumeText,
                        info: info,
                        prod: prod,
                        func: func,
                        mainSummary: ''
                    });
                    var genericHighScoreReview = applyGenericHighScoreReview(finalScore, prod, func, missingItems);
                    var feedbackRuleHits = [];
                    if (feedbackRuleReview.hits && feedbackRuleReview.hits.length) feedbackRuleHits = feedbackRuleHits.concat(feedbackRuleReview.hits);
                    if (genericHighScoreReview.hits && genericHighScoreReview.hits.length) feedbackRuleHits = feedbackRuleHits.concat(genericHighScoreReview.hits);
                    var scoreCap = null;
                    var scoreCapReason = '';
                    [feedbackRuleReview, genericHighScoreReview].forEach(function(r) {
                        if (r && r.scoreCap !== null && r.scoreCap !== undefined) {
                            if (scoreCap === null || r.scoreCap < scoreCap) {
                                scoreCap = r.scoreCap;
                                scoreCapReason = r.scoreCapReason || '';
                            }
                        }
                    });
                    if (scoreCap !== null && finalScore > scoreCap) {
                        reasons.push('命中历史反馈/高分审查规则：' + scoreCapReason + '，最终分封顶' + scoreCap + '分（原' + Math.round(finalScore) + '分）');
                        finalScore = scoreCap;
                    }

                    var postCapProtection = applyProjectScoreProtections(projectId, finalScore, { resumeText: resumeText, info: info, prod: prod, func: func });
                    if (postCapProtection.finalScore > finalScore && (scoreCap === null || scoreCap >= 80 || String(scoreCapReason || '').indexOf('高分审查：关键 Must 缺失较多') >= 0)) {
                        reasons.push(postCapProtection.hits[0].name + '，覆盖通用缺失项封顶，分数保护到' + postCapProtection.finalScore + '分（原' + Math.round(finalScore) + '分）');
                        finalScore = postCapProtection.finalScore;
                    }

                    finalScore = Math.max(0, Math.min(100, finalScore));
                    overallRecommendation = '不需要联系';
                    if (finalScore >= 80) overallRecommendation = '强烈推荐';
                    else if (finalScore >= 60) overallRecommendation = '推荐';
                    else if (finalScore >= 50) overallRecommendation = '需电话确认';
                    else if (finalScore >= 40) overallRecommendation = '需人工查看';
                    else if (finalScore >= 20) overallRecommendation = '不建议联系';

                    var final = {
                        finalScore: finalScore,
                        baseScore: baseScore,
                        bonusScore: bonusScore,
                        deductScore: deductScore,
                        gatePath: gatePath,
                        overallRecommendation: overallRecommendation,
                        reasons: reasons,
                        detail: {
                            productScore: productScore,
                            functionScore: functionScore,
                            continuityScore: continuityScore,
                            educationScore: educationScore,
                            mustHaveMet: mustPct,
                            mustHaveMissing: missingItems,
                            items: items,
                            targetCompanyStatus: targetMet ? 'current' : 'none',
                            preferMet: prefer,
                            jobHoppingStability: hop,
                            locationMatch: locationMet ? 'exact' : 'mismatch',
                            feedbackRuleHits: feedbackRuleHits,
                            scoreCap: scoreCap,
                            scoreCapReason: scoreCapReason,
                            productRelation: prod?.relation || 'unknown',
                            functionRelation: func?.relation || 'unknown',
                            productMissingMustHave: normalizeStringArray(prod?.missingMustHave),
                            functionMissingMustHave: normalizeStringArray(func?.missingMustHave)
                        }
                    };
                    sendEvent('step', { step: 4, name: '最终评分计算', status: 'done', result: final });

                    // 只返回打分规则要求的三个字段
                    var cleanResult = {
                        finalScore: final.finalScore,
                        reasons: final.reasons,
                        overallRecommendation: final.overallRecommendation,
                        structuredMatch: {
                            productRelation: prod?.relation || 'unknown',
                            functionRelation: func?.relation || 'unknown',
                            productMismatchType: prod?.mismatchType || '',
                            functionMismatchType: func?.mismatchType || '',
                            productMissingMustHave: normalizeStringArray(prod?.missingMustHave),
                            functionMissingMustHave: normalizeStringArray(func?.missingMustHave),
                            productEvidence: prod?.evidence || '',
                            functionEvidence: func?.evidence || ''
                        },
                        feedbackRuleHits: feedbackRuleHits,
                        scoreCap: scoreCap,
                        scoreCapReason: scoreCapReason
                    };
                    sendEvent('done', { finalScore: cleanResult });
                    res.end();
                })().catch(e => {
                    sendEvent('error', { message: e.message });
                    res.end();
                });
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    if (req.method === 'POST' && req.url === '/api/score-3round') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { jdText, resumeText, rules, targetCompanies, thinking, temperature, max_tokens } = JSON.parse(body);
                if (!jdText || !resumeText) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ error: 'jdText 和 resumeText 不能为空' }));
                }

                // SSE headers
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive'
                });

                function sendEvent(event, data) {
                    res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
                }

                function callModelNonStream(sysPrompt, userPrompt, maxTok) {
                    return directVllmSemaphore.run(() => new Promise((resolve, reject) => {
                        // maxTok 为该轮的精准上限（已含20%预留），用户传入的 max_tokens 优先
                        const roundCap = maxTok || 2048;
                        const payload = {
                            model: MODEL,
                            messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }],
                            stream: false,
                            max_tokens: Math.min(max_tokens || roundCap, roundCap),
                            temperature: (typeof temperature === 'number') ? temperature : 0,
                            frequency_penalty: 0.3,  // 防止重复循环（如 "车载娱乐系统" 重复几十次）
                            chat_template_kwargs: { enable_thinking: false },
                        };
                        if (payload.temperature === 0) payload.seed = 42;
                        const payloadStr = JSON.stringify(payload);
                        const url = new URL(VLLM_BASE + '/v1/chat/completions');
                        const llmReq = http.request({
                            hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
                            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payloadStr) }
                        }, (llmRes) => {
                            let d = '';
                            llmRes.on('data', c => d += c);
                            llmRes.on('end', () => {
                                try {
                                    const j = JSON.parse(d);
                                    resolve((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '');
                                } catch(e) { reject(new Error('Parse error')); }
                            });
                        });
                        llmReq.on('error', reject);
                        llmReq.write(payloadStr);
                        llmReq.end();
                    }));
                }

                function extractJSON(text) {
                    // 去除思考标签
                    var cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                    // 尝试从```json```代码块中提取
                    var codeBlock = cleaned.match(/```json\s*([\s\S]*?)```/);
                    if (codeBlock) { try { return JSON.parse(codeBlock[1].trim()); } catch(e) {} }
                    // 尝试匹配最后一个完整JSON对象
                    var matches = cleaned.match(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g);
                    if (matches && matches.length) {
                        for (var i = matches.length - 1; i >= 0; i--) {
                            try { return JSON.parse(matches[i]); } catch(e) {}
                        }
                    }
                    // 兜底：贪婪匹配
                    var m = cleaned.match(/\{[\s\S]*\}/);
                    if (m) try { return JSON.parse(m[0]); } catch(e) {}
                    return null;
                }

                const SYS1 = '你是简历信息提取专家。输出紧凑JSON（无空格无换行），不要额外文字。\n\n提取要点：\n- 行业：从公司业务/产品领域推断（汽车/半导体/互联网/金融等）\n- mainProduct：最近工作的核心产品/系统名称（非公司名），20字内\n- mainProductDetail：1句话描述产品做什么+核心技术，50字内\n- mainFunction：核心职能方向（如"大模型开发""嵌入式开发"），非职位Title，15字内\n- mainFunctionDetail：职能工作内容+技术栈，50字内\n- otherProducts：历史其他产品线，最多5个，每个20字内，不重复\n- 无法确定填"未知"\n\nJSON格式：{"industry":"","mainProduct":"","mainProductDetail":"","otherProducts":[],"mainFunction":"","mainFunctionDetail":"","totalYears":0,"age":0,"latestCompany":"","latestPosition":"","education":"","school":"","jobCount":0,"avgTenure":0,"hasGap":false,"spcMention":false,"workLocation":"","willingToRelocate":false}';

                const SYS2_BASE = '你是产品匹配判断专家。\n' +
                    '【产品方向边界】\n' +
                    '- 同一大方向（汽车域内）：三电/电驱/电控/电源/车载电子；机器人域：本体/控制器/伺服/减速器；半导体域：前道/后道/封测\n' +
                    '- 不同方向（必判 Mismatch）：底盘≠三电、自动驾驶≠通用软件、汽车电子≠消费电子、工业电源≠车载电源\n' +
                    '- 仅提及产品名而无对应工作内容 → 视为不匹配；候选人任职 JD 目标公司+职位完全对应时可适度放宽推理\n' +
                    '- 禁止仅靠关键词判定匹配；可结合公司业务/客户/供应商合理推断，但不得超出合理范围\n' +
                    '【主线规则】非主线经历（篇幅<50% 或非核心职责或近 3 年时长<60%）最高计 10 分；边缘经历（占比<20% 或辅助角色）计 0 分\n' +
                    '【对照表使用】候选人产品名可能与 JD 不同（别名/同义词），参考下方对照表模糊匹配\n' +
                    '\n评分：产品主线+有工作内容+行业匹配=20分；产品+工作内容+行业不匹配=10分；行业匹配+仅提及=5分；不匹配=0分\n' +
                    '多产品扣分：1条不扣；2条-5分；≥3条-10分。连续性：近1年主线不扣；新切入-5分；跨域-10分\n' +
                    '输出JSON（reasoning限20字）：{"productScore":分,"matchLevel":"Match/Partial/Mismatch","reasoning":"简短依据","multiProductDeduct":扣分,"continuityDeduct":扣分}';

                const SYS3_BASE = '你是职能匹配判断专家。\n' +
                    '【职能分类边界（跨大类必判 Mismatch）】\n' +
                    '- 研发类：软件/硬件/系统/测试/仿真/算法/机械结构\n' +
                    '- To C 营销类：区域销售/渠道管理/产品规划/产品营销/用户运营\n' +
                    '- 职能类：HR/财务/行政（单独分类，不与研发、营销混淆）\n' +
                    '- 研发内部细分错配（如硬件≠软件、测试≠算法）最高计 10 分（Partial）\n' +
                    '【主线规则】满足任意 2 条即为主线：①篇幅占比≥50% ②岗位职责为核心主导（非辅助/配合）③持续时间占近 3 年≥60%\n' +
                    '约束：非主线经历不得标 Match，最高 10 分；边缘经历（占比<20% 或辅助角色）计 0 分\n' +
                    '【对照表使用】候选人职能可能与 JD 名称不同，参考下方对照表判断是否为相邻职能\n' +
                    '\n评分：主线职能完全匹配=20分；相邻职能=10分；次要参与=5分；边缘/无关=0分\n' +
                    '输出JSON（reasoning限20字）：{"functionScore":分,"matchLevel":"Match/Partial/Mismatch","reasoning":"简短依据"}';

                // Step 4: 逐项对比JD要求与候选人信息
                const SYS4 = '你是简历评估助手。下面给你JD的每条硬性要求和候选人的对应信息，请逐条对比判断是否满足。\n\n' +
                    '规则：\n' +
                    '- 工作年限：看候选人实际工作年限是否在JD要求范围内\n' +
                    '- 年龄：看候选人年龄是否在JD要求范围内\n' +
                    '- 学历：本科<硕士<博士，高于要求算满足\n' +
                    '- 跳槽频率：看候选人近5年工作段数是否超过JD上限\n' +
                    '- 目标公司：看候选人当前公司是否在JD目标公司列表中（模糊匹配）\n' +
                    '- 工作地点：只要候选人意向城市中包含JD要求的任一城市即算满足\n' +
                    '- 产品/职能：参考已评估结果，Match即满足\n\n' +
                    '输出严格JSON（每条item只需name+met，不要输出jd和candidate）：\n' +
                    '{"items":[{"name":"项目名","met":true/false},...],' +
                    '"continuityScore":10或5或0,"educationScore":10或5或0,' +
                    '"preferMet":"all/partial/none",' +
                    '"jobHoppingStability":"stable/normal/unstable"}';

                (async () => {
                    // 预加载语义对照数据
                    sendEvent('step', { step: 0, name: '加载语义对照表', status: 'running' });
                    var productMapping = semanticCache.product;
                    var funcMapping = semanticCache.function;
                    var levelMapping = semanticCache.level;
                    var SYS2 = SYS2_BASE;
                    if (semanticCache.product) SYS2 += '\n\n【产品名对照表（JD产品名 → 别名/同义词）】\n' + semanticCache.product;
                    var SYS3 = SYS3_BASE;
                    if (semanticCache.function) SYS3 += '\n\n【职能对照表（JD职能名 → 相邻职能）】\n' + semanticCache.function;
                    sendEvent('step', { step: 0, name: '加载语义对照表', status: 'done' });

                    // Round 1
                    sendEvent('step', { step: 1, name: '简历信息提取', status: 'running' });
                    var resumeIdForStructuredR1 = normalizeResumeIdForCache({ resumeId: resumeId, resume_id: resume_id });
                    var structuredR1 = await readStructuredResumeR1(resumeIdForStructuredR1, resumeText);
                    var info;
                    if (structuredR1) {
                        info = normalizeResumeInfo(structuredR1);
                    } else {
                        const r1 = await callModelNonStream(indexedR1SystemPrompt(SYS1), indexedR1UserPrompt(resumeText), 600);
                        info = normalizeResumeInfo(finalizeIndexedR1(requireExtractedJSON('R1', r1, extractJSON(r1)), resumeText));
                    }
                    sendEvent('step', { step: 1, name: '简历信息提取', status: 'done', result: info });

                    // Round 2
                    sendEvent('step', { step: 2, name: '产品匹配判断', status: 'running' });
                    var jdDuty = (jdText.match(/工作职责[：:]\s*([\s\S]*?)(?=\n\S|原始要求|【|$)/) || [])[1] || '';
                    var jdRawReq = (jdText.match(/原始要求[：:]\s*([\s\S]*?)(?=\n\S|【|$)/) || [])[1] || '';
                    var otherProds = (info?.otherProducts || []).join('、');
                    const r2Input = 'JD产品：' + (jdText.match(/产品[：:]\s*(.+)/)?.[1] || '未知') + '\nJD行业：' + (jdText.match(/行业[：:]\s*(.+)/)?.[1] || '未知') + '\nJD目标公司：' + (targetCompanies || '无') + '\nJD工作职责：' + (jdDuty || '无') + '\nJD原始要求：' + (jdRawReq || '无') + '\n\n【候选人提取信息】\n行业=' + (info?.industry || '') + '\n主线产品=' + (info?.mainProduct || '') + '\n工作内容=' + (info?.mainProductDetail || '') + '\n其他产品=' + (otherProds || '无') + '\n最近公司=' + (info?.latestCompany || '') + '\n最近职位=' + (info?.latestPosition || '') + '\n\n【候选人原始简历（参考，以提取信息为准）】\n' + (resumeText || '').substring(0, 2000);
                    const r2 = await callModelNonStream(SYS2, r2Input, 360);
                    const prod = requireExtractedJSON('R2', r2, extractJSON(r2));
                    sendEvent('step', { step: 2, name: '产品匹配判断', status: 'done', result: prod });

                    // Round 3
                    sendEvent('step', { step: 3, name: '职能匹配判断', status: 'running' });
                    const r3Input = 'JD职位：' + (jdText.match(/职位名称[：:]\s*(.+)/)?.[1] || '未知') + '\nJD职责：' + (jdText.match(/工作职责[：:]\s*(.+)/)?.[1] || '未知') + '\n\n【候选人提取信息】\n职能=' + (info?.mainFunction || '') + '\n职能内容=' + (info?.mainFunctionDetail || '') + '\n职位=' + (info?.latestPosition || '') + '\n\n【候选人原始简历（参考，以提取信息为准）】\n' + (resumeText || '').substring(0, 2000);
                    const r3 = await callModelNonStream(SYS3, r3Input, 360);
                    const func = requireExtractedJSON('R3', r3, extractJSON(r3));
                    sendEvent('step', { step: 3, name: '职能匹配判断', status: 'done', result: func });

                    // === [3轮版] R4 砍除: 4 个 meta 字段用代码兜底 ===
                    sendEvent('step', { step: 4, name: '最终评分计算', status: 'running' });

                    // 从JD中提取各要求字段 (R4 后续代码仍依赖)
                    var jdIndustry = (jdText.match(/行业[：:]\s*(.+)/) || [])[1] || '';
                    var jdProduct = (jdText.match(/产品[：:]\s*(.+)/) || [])[1] || '';
                    var jdMinExp = (jdText.match(/最低工作年限[：:]\s*(\d+)/) || [])[1] || '';
                    var jdMaxExp = (jdText.match(/最高工作年限[：:]\s*(\d+)/) || [])[1] || '';
                    var jdMinAge = (jdText.match(/最小年龄[：:]\s*(\d+)/) || [])[1] || '';
                    var jdMaxAge = (jdText.match(/最大年龄[：:]\s*(\d+)/) || [])[1] || '';
                    var jdEdu = (jdText.match(/学历要求[：:]\s*(.+)/) || [])[1] || '';
                    var jdHopping = (jdText.match(/跳槽频率[：:]\s*(.+)/) || [])[1] || '';
                    var jdLocation = (jdText.match(/工作(?:城市|地点)[：:]\s*(.+)/) || [])[1] || '';
                    var jdTitle = (jdText.match(/职位名称[：:]\s*(.+)/) || [])[1] || '';
                    var jdRank = (jdText.match(/职级[：:]\s*(.+)/) || [])[1] || '';

                    // 代码兜底生成 dim 对象 (R4 砍除, 不调 LLM)
                    var _eduStr = info?.education || '';
                    var _py_education = (_eduStr.indexOf('博') >= 0 || _eduStr.indexOf('硕') >= 0 || _eduStr.indexOf('本科') >= 0) ? 10
                                      : (_eduStr.indexOf('大专') >= 0 || _eduStr.indexOf('专科') >= 0) ? 5 : 0;
                    var _jc = parseInt(info?.jobCount) || 0;
                    var _py_continuity = (_jc === 0) ? 5 : (_jc <= 3 ? 10 : (_jc <= 5 ? 5 : 0));
                    var _at = parseFloat(info?.avgTenure) || 0;
                    var _py_stability = _at >= 2.5 ? 'stable' : (_at >= 1.5 ? 'normal' : 'unstable');
                    // preferMet: 回放分析显示 LLM 91% 都拍 partial, 保持 partial 默认值
                    var _py_prefer = 'partial';

                    // items 数组: 11 条全初始化 false, 后续 override 逻辑会按代码规则覆盖
                    const dim = {
                        items: [
                            { name: '行业',     met: false },
                            { name: '产品',     met: false },
                            { name: '工作年限', met: false },
                            { name: '年龄',     met: false },
                            { name: '学历',     met: false },
                            { name: '职级',     met: false },
                            { name: '职位',     met: false },
                            { name: '跳槽频率', met: false },
                            { name: '工作地点', met: false },
                            { name: '目标公司', met: false },
                            { name: 'SPC技能',  met: false }
                        ],
                        continuityScore: _py_continuity,
                        educationScore: _py_education,
                        preferMet: _py_prefer,
                        jobHoppingStability: _py_stability
                    };
                    console.log('[DEBUG 3round dim]', JSON.stringify({c:_py_continuity, e:_py_education, s:_py_stability, p:_py_prefer}));

                    // SPC 技能: 后续 override 没覆盖, 这里直接按 info 设
                    dim.items[10].met = !!info?.spcMention;

                    // === 代码计算最终总分 ===
                    var productScore = prod?.productScore || 0;
                    var functionScore = func?.functionScore || 0;
                    var continuityScore = dim?.continuityScore || 0;
                    var educationScore = dim?.educationScore || 0;
                    var baseScore = productScore + functionScore + continuityScore + educationScore;

                    // 从items数组计算Must满足率，用代码覆盖关键项
                    var items = dim?.items || [];

                    // 工作地点：候选人的意向地点包含JD城市即满足，或者愿意relocate也算
                    var jdCities = jdLocation.split(/[\/、,，\s]+/).filter(Boolean);
                    var candCities = (info?.workLocation || '').split(/[\/、,，\s]+/).filter(Boolean);
                    var locationMet = jdCities.some(function(jc) {
                        return candCities.some(function(cc) {
                            return cc.indexOf(jc) >= 0 || jc.indexOf(cc) >= 0;
                        });
                    });
                    if (!locationMet && (info?.willingToRelocate === true || info?.willingToRelocate === '是')) {
                        locationMet = true;
                    }

                    // 代码级目标公司匹配：模糊包含
                    var targetList = (targetCompanies || '').replace(/^\[|\]$/g, '').trim().split(/[、,，\s]+/).filter(Boolean);
                    var candCompany = info?.latestCompany || '';
                    var targetMet = targetList.some(function(tc) {
                        return candCompany.indexOf(tc) >= 0 || tc.indexOf(candCompany) >= 0;
                    });

                    // 代码级工作年限匹配
                    var expYears = parseFloat(info?.totalYears) || 0;
                    var minExp = parseFloat(jdMinExp) || 0;
                    var maxExp = parseFloat(jdMaxExp) || 99;
                    var expMet = expYears >= minExp && expYears <= maxExp;
                    // 工作年限严重不达标：阶梯处罚
                    var expGap = minExp - expYears;
                    var expPenalty = 0;  // 额外扣分
                    if (!expMet && expGap > 0) {
                        if (expGap >= 3) {
                            expPenalty = 20;  // 差距≥3年：严重不达标
                        } else if (expGap >= 1) {
                            expPenalty = 10;  // 差距1-3年：明显不足
                        } else {
                            expPenalty = 3;   // 差距<1年：轻微
                        }
                    }

                    // 代码级年龄匹配
                    var age = parseFloat(info?.age) || 0;
                    var minAge = parseFloat(jdMinAge) || 0;
                    var maxAge = parseFloat(jdMaxAge) || 99;
                    var ageUnderMin = age > 0 && age < minAge;
                    var ageOverMax = age > maxAge;
                    var ageMet = !ageUnderMin;

                    // 代码级学历匹配
                    var eduMap = {'高中':1,'中专':1,'大专':2,'专科':2,'本科':3,'硕士':4,'博士':5};
                    var jdEduLevel = eduMap[jdEdu] || 3;
                    var candEduLevel = 0;
                    for (var ek in eduMap) {
                        if ((info?.education || '').indexOf(ek) >= 0) candEduLevel = Math.max(candEduLevel, eduMap[ek]);
                    }
                    var eduMet = candEduLevel >= jdEduLevel;
                    console.log('[DEBUG match] loc=' + locationMet + ' target=' + targetMet + ' exp=' + expMet + ' age=' + ageMet + ' edu=' + eduMet);

                    // 代码级职级匹配（语义对照表）
                    // 职级档次: 初级=1, 中级(工程师)=2, 高级=3, 专家/主管=4, 经理=5, 高级经理=6, 总监=7, 总经理/VP=8, 总裁=9
                    var rankLevels = {
                        '初级':1, '初级工程师':1, '助理工程师':1, 'Junior':1,
                        '工程师':2, 'Engineer':2,
                        '高级工程师':3, 'Senior Engineer':3, 'Sr Engineer':3,
                        '资深工程师':4, 'Staff Engineer':4,
                        '主管':4, 'Supervisor':4, 'Team Lead':4,
                        '专家':5, 'Expert':5,
                        '经理':5, 'Manager':5,
                        '高级经理':6, 'Senior Manager':6,
                        '副总监':6, 'Associate Director':6,
                        '总监':7, 'Director':7,
                        '高级总监':8, 'Senior Director':8,
                        '总经理':8, 'GM':8, 'General Manager':8,
                        '副总裁':9, 'VP':9, 'Vice President':9,
                        '总裁':10, 'President':10
                    };
                    // 从语义对照表补充职级映射
                    if (semanticCache.level) {
                        var lvLines = semanticCache.level.split('\n');
                        lvLines.forEach(function(line) {
                            var parts = line.split(' → ');
                            var key = parts[0];
                            var vals = (parts[1] || '').split('、');
                            // 确保 key_name 有档位
                            if (!rankLevels[key]) rankLevels[key] = 3; // 默认高级
                            vals.forEach(function(v) { if (v && !rankLevels[v]) rankLevels[v] = rankLevels[key]; });
                        });
                    }

                    function getLevelRank(text) {
                        if (!text) return 0;
                        var best = 0;
                        for (var lk in rankLevels) {
                            if (text.indexOf(lk) >= 0 && rankLevels[lk] > best) {
                                best = rankLevels[lk];
                            }
                        }
                        return best;
                    }

                    var jdRankLevel = getLevelRank((jdRank || '') + (jdTitle || ''));
                    var candRankLevel = getLevelRank((info?.latestPosition || '') + (info?.mainFunction || ''));
                    // 职级匹配：候选人 ≥ JD要求，或双方都无要求
                    var rankMet = jdRankLevel === 0 || candRankLevel >= jdRankLevel;
                    console.log('[DEBUG rank] jdRankLevel=' + jdRankLevel + ' candRankLevel=' + candRankLevel + ' met=' + rankMet);
                    console.log('[DEBUG targetList]', targetCompanies, '| candCompany=', candCompany);

                    // 目标公司无要求时不算缺失
                    var hasTargetList = targetList.length > 0;
                    if (!hasTargetList) targetMet = true;

                    // 代码级产品匹配兜底：目标公司+职能Match → 产品例外计20分
                    if (targetMet && func?.matchLevel === 'Match') {
                        prod.matchLevel = 'Match';
                        prod.productScore = Math.max(prod?.productScore || 0, 20);
                        console.log('[DEBUG product override] target+func match → product=Match/20');
                    }

                    // 职能Match时职位也按匹配算（语义等价，不扣字面Title）
                    var positionMetViaFunc = func?.matchLevel === 'Match';

                    // 跳槽频率：JD没要求时不算缺失
                    var hasHoppingReq = jdHopping && jdHopping.trim();

                    // 覆盖items中的关键项
                    items = items.map(function(it) {
                        if (it.name === '行业') it.met = (prod?.matchLevel !== 'Mismatch');
                        if (it.name === '产品') it.met = (prod?.matchLevel === 'Match');
                        if (it.name === '工作地点') { it.met = locationMet; it.jd = jdLocation; it.candidate = info?.workLocation || ''; }
                        if (it.name === '目标公司') { it.met = targetMet; it.jd = targetCompanies || '无要求'; it.candidate = candCompany; }
                        if (it.name === '工作年限') { it.met = expMet; it.jd = jdMinExp + '-' + jdMaxExp + '年'; it.candidate = expYears + '年'; }
                        if (it.name === '年龄') { it.met = ageMet; it.jd = jdMinAge + '-' + jdMaxAge + '岁'; it.candidate = age + '岁'; }
                        if (it.name === '学历') { it.met = eduMet; it.jd = jdEdu; it.candidate = info?.education || ''; }
                        if (it.name === '职位') { if (positionMetViaFunc) it.met = true; }
                        if (it.name === '职级') { if (rankMet) it.met = true; }
                        if (it.name === '跳槽频率') { if (!hasHoppingReq) it.met = true; }
                        return it;
                    });
                    console.log('[DEBUG items after override]', JSON.stringify(items.map(function(i){return {n:i.name, m:i.met};})));
                    var metCount = items.filter(function(it) { return it.met === true; }).length;
                    var totalCount = items.length || 1;
                    var mustPct = totalCount > 0 ? Math.round(metCount * 100 / totalCount) : 0;

                    // 从items中提取缺失项
                    var missingItems = items.filter(function(it) { return it.met === false; }).map(function(it) { return it.name; });

                    // Gate判定：产品+职能主线
                    // 强Gate规则（scoring_rules v3.0 第2条）：产品/职能任一 Mismatch → 直接 Mismatch 封顶30
                    var prodMatch = (prod?.matchLevel === 'Match');
                    var funcMatch = (func?.matchLevel === 'Match');
                    var prodMismatch = (prod?.matchLevel === 'Mismatch');
                    var funcMismatch = (func?.matchLevel === 'Mismatch');
                    var gatePath = 'Match';
                    if (prodMismatch || funcMismatch || mustPct < 30) {
                        gatePath = 'Mismatch';
                    } else if (mustPct < 60 || !prodMatch || !funcMatch) {
                        gatePath = 'Partial';
                    }
                    // 工作年限严重不达标（差距≥3年）：强制降级到Partial
                    if (expPenalty >= 20 && gatePath === 'Match') {
                        gatePath = 'Partial';
                    }

                    // Must缺失扣分（仅Match/Partial路径）：每缺1条扣3分（scoring_rules v3.0 第3条）
                    var deductScore = 0;
                    if (gatePath !== 'Mismatch') {
                        deductScore = missingItems.length * 3;
                    }

                    // 加分项（用代码级匹配结果）
                    var bonusScore = 0;
                    // 目标公司：匹配+20，无要求+10（不扣候选人的分）
                    if (targetMet && hasTargetList) bonusScore += 20;
                    else if (targetMet && !hasTargetList) bonusScore += 10;

                    var prefer = dim?.preferMet || 'none';
                    if (prefer === 'all') bonusScore += 10;
                    else if (prefer === 'partial') bonusScore += 5;

                    var hop = dim?.jobHoppingStability || 'normal';
                    if (hop === 'stable') bonusScore += 5;
                    else if (hop === 'normal') bonusScore += 2;

                    // 产品+职能双Match核心能力奖励
                    if (prodMatch && funcMatch) bonusScore += 5;

                    // 地点：代码级判断
                    if (locationMet) bonusScore += 5;

                    // 总分（含工作年限阶梯处罚）
                    var finalScore = baseScore + bonusScore - deductScore - expPenalty;
                    if (gatePath === 'Partial') finalScore = Math.min(finalScore, 59);
                    if (gatePath === 'Mismatch') finalScore = Math.min(finalScore, 30);
                    // Must有缺失时封顶（硬性要求不满足不能满分）
                    if (missingItems.length >= 3) finalScore = Math.min(finalScore, 79);
                    else if (missingItems.length >= 1) finalScore = Math.min(finalScore, 95);
                    finalScore = Math.max(0, Math.min(100, finalScore));

                    // 推荐等级
                    var overallRecommendation = '不需要联系';
                    if (finalScore >= 80) overallRecommendation = '强烈推荐';
                    else if (finalScore >= 60) overallRecommendation = '推荐';
                    else if (finalScore >= 50) overallRecommendation = '需电话确认';
                    else if (finalScore >= 40) overallRecommendation = '需人工查看';
                    else if (finalScore >= 20) overallRecommendation = '不建议联系';

                    // === 生成原因列表（代码主导，结合LLM补充） ===
                    var reasons = [];
                    var jdProductStr = jdProduct || '未知';
                    var jdTitleStr = jdTitle || '未知';
                    var candProductStr = info?.mainProduct || '未知';
                    var candFuncStr = info?.mainFunction || '未知';
                    var candCompanyStr = info?.latestCompany || '';
                    var candFuncDetail = info?.mainFunctionDetail || '';

                    // 核心：产品+职能匹配判断
                    var prodOk = prod?.matchLevel === 'Match';
                    var funcOk = func?.matchLevel === 'Match';

                    if (gatePath === 'Mismatch') {
                        // 一票否决原因
                        if (!prodOk) {
                            var prodReason = '产品主线为' + candProductStr;
                            if (candCompanyStr) prodReason += '（' + candCompanyStr + '）';
                            prodReason += '，JD要求' + jdProductStr + '，两者属不同产品方向';
                            if (candProductStr !== '未知' && jdProductStr !== '未知') {
                                prodReason += '（' + candProductStr + '≠' + jdProductStr + '）';
                            }
                            reasons.push(prodReason);
                        }
                        if (!funcOk) {
                            var funcReason = '职能主线为' + candFuncStr;
                            if (candFuncDetail) funcReason += '（' + candFuncDetail.substring(0, 50) + '）';
                            funcReason += '，JD要求' + jdTitleStr + '，职能领域不匹配';
                            reasons.push(funcReason);
                        }
                        if (!prodOk && !funcOk) {
                            reasons.push('产品+职能主线均不匹配，触发强Gate一票否决规则');
                        } else {
                            reasons.push('Must满足率仅' + mustPct + '%，触发Mismatch封顶规则');
                        }
                        if (!expMet) {
                            reasons.push('工作年限严重不达标：JD要求' + minExp + '年，候选人仅' + expYears + '年（差距' + expGap + '年）');
                        }
                    } else if (gatePath === 'Partial') {
                        if (prodOk && !funcOk) {
                            reasons.push('产品匹配（' + candProductStr + '=' + jdProductStr + '），但职能仅部分匹配');
                            reasons.push('职能主线为' + candFuncStr + '，与JD要求' + jdTitleStr + '不完全一致');
                        } else if (!prodOk && funcOk) {
                            reasons.push('职能匹配，但产品仅部分匹配（候选人' + candProductStr + '，JD要求' + jdProductStr + '）');
                        } else {
                            reasons.push('产品+职能均为部分匹配，进入Partial路径');
                        }
                        if (missingItems.length > 0) {
                            reasons.push('关键缺失项：' + missingItems.slice(0, 3).join('、'));
                        }
                        if (!expMet) {
                            reasons.push('工作年限严重不达标：JD要求' + minExp + '年，候选人仅' + expYears + '年（差距' + expGap + '年），扣' + expPenalty + '分');
                        }
                    } else {
                        // Match路径
                        if (prodOk) {
                            if (candProductStr !== '未知') {
                                reasons.push('产品匹配：候选人' + candProductStr + '方向与JD要求的' + jdProductStr + '一致');
                            } else if (prod?.reasoning) {
                                reasons.push('产品匹配：' + prod.reasoning);
                            } else {
                                reasons.push('产品匹配：与JD要求的' + jdProductStr + '一致');
                            }
                        }
                        if (funcOk && candFuncDetail) {
                            reasons.push('职能匹配：候选人' + candFuncDetail.substring(0, 60) + '，直接匹配JD' + jdTitleStr + '岗位要求');
                        } else if (funcOk) {
                            reasons.push('职能匹配：候选人' + candFuncStr + '经验与JD' + jdTitleStr + '岗位一致');
                        }
                        // 补充项
                        if (targetMet && hasTargetList) reasons.push('目标公司匹配：候选人当前在' + candCompanyStr + '任职');
                        if (!expMet) {
                            reasons.push('工作年限严重不达标：JD要求' + minExp + '年，候选人仅' + expYears + '年（差距' + (minExp - expYears) + '年），扣' + expPenalty + '分');
                        }
                        if (missingItems.length > 0) {
                            reasons.push('不满足项：' + missingItems.join('、'));
                        }
                    }

                    // 最后：如果LLM也有reasons，且代码生成的不够，补充LLM的
                    if (dim?.reasons && Array.isArray(dim.reasons)) {
                        var llmReasons = dim.reasons.filter(function(r) { return r && r.trim(); });
                        if (reasons.length < 2 && llmReasons.length > 0) {
                            reasons = reasons.concat(llmReasons.slice(0, 3));
                        }
                    }

                    var final = {
                        finalScore: finalScore,
                        baseScore: baseScore,
                        bonusScore: bonusScore,
                        deductScore: deductScore,
                        gatePath: gatePath,
                        overallRecommendation: overallRecommendation,
                        reasons: reasons,
                        detail: {
                            productScore: productScore,
                            functionScore: functionScore,
                            continuityScore: continuityScore,
                            educationScore: educationScore,
                            mustHaveMet: mustPct,
                            mustHaveMissing: missingItems,
                            items: items,
                            targetCompanyStatus: targetMet ? 'current' : 'none',
                            preferMet: prefer,
                            jobHoppingStability: hop,
                            locationMatch: locationMet ? 'exact' : 'mismatch'
                        }
                    };
                    sendEvent('step', { step: 4, name: '最终评分计算', status: 'done', result: final });

                    // 只返回打分规则要求的三个字段
                    var cleanResult = {
                        finalScore: final.finalScore,
                        reasons: final.reasons,
                        overallRecommendation: final.overallRecommendation
                    };
                    sendEvent('done', { finalScore: cleanResult });
                    res.end();
                })().catch(e => {
                    sendEvent('error', { message: e.message });
                    res.end();
                });
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    if (req.method === 'POST' && req.url === '/api/score-layered') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { jdText, resumeText, rules, targetCompanies, thinking, temperature, max_tokens, r1Result, projectId, resumeId, resume_id } = JSON.parse(body);
                if (!jdText || !resumeText) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ error: 'jdText 和 resumeText 不能为空' }));
                }

                if (projectId && (resumeId || resume_id)) {
                    var canaryResumeId = String(resumeId || resume_id);
                    setImmediate(function() {
                        readDualAgentCanaryMode(projectId).then(function(mode) {
                            if (mode !== 'shadow') return null;
                            return scoreCareerProfileWithAutoProfile({
                                projectId: String(projectId),
                                resumeId: canaryResumeId,
                            });
                        }).then(function(result) {
                            if (!result) return;
                            console.log('[dual-agent-canary] shadow project=' + projectId + ' resume=' + canaryResumeId
                                + ' score=' + result.agent2.finalScore + ' hard=' + result.agent2.gate.hardGate
                                + ' direction=' + result.agent2.gate.directionGate + ' agent1=' + result.agent1.status);
                        }).catch(function(error) {
                            console.error('[dual-agent-canary] shadow failed project=' + projectId + ' resume=' + canaryResumeId + ': ' + error.message);
                        });
                    });
                }

                // SSE headers
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive'
                });

                function sendEvent(event, data) {
                    res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
                }

                function callModelNonStream(sysPrompt, userPrompt, maxTok) {
                    return directVllmSemaphore.run(() => new Promise((resolve, reject) => {
                        const roundCap = maxTok || 2048;
                        const payload = {
                            model: MODEL,
                            messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }],
                            stream: false,
                            max_tokens: Math.min(max_tokens || roundCap, roundCap),
                            temperature: (typeof temperature === 'number') ? temperature : 0,
                            frequency_penalty: 0.3,
                            chat_template_kwargs: { enable_thinking: false },
                        };
                        if (payload.temperature === 0) payload.seed = 42;
                        const payloadStr = JSON.stringify(payload);
                        const url = new URL(VLLM_BASE + '/v1/chat/completions');
                        const llmReq = http.request({
                            hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
                            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payloadStr) }
                        }, (llmRes) => {
                            let d = '';
                            llmRes.on('data', c => d += c);
                            llmRes.on('end', () => {
                                try {
                                    const j = JSON.parse(d);
                                    resolve((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '');
                                } catch(e) { reject(new Error('Parse error')); }
                            });
                        });
                        llmReq.on('error', reject);
                        llmReq.write(payloadStr);
                        llmReq.end();
                    }));
                }

                function extractJSON(text) {
                    var cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                    var codeBlock = cleaned.match(/```json\s*([\s\S]*?)```/);
                    if (codeBlock) { try { return JSON.parse(codeBlock[1].trim()); } catch(e) {} }
                    var matches = cleaned.match(/\{[\s\S]*\}/);
                    if (matches) { try { return JSON.parse(matches[0]); } catch(e) {} }
                    return null;
                }

                // ====== 月份差 ======
                function monthDiff(s, e) {
                    // 格式 YYYY-MM 或 YYYY/MM；至今/now 当作当前
                    function parseYM(x) {
                        if (!x || /至今|现在|now|present/i.test(String(x))) return [2026, 6];
                        var m = String(x).match(/(\d{4})[-\/\.](\d{1,2})/);
                        if (m) return [parseInt(m[1]), parseInt(m[2])];
                        var y = String(x).match(/(\d{4})/);
                        if (y) return [parseInt(y[1]), 1];
                        return null;
                    }
                    var a = parseYM(s), b = parseYM(e);
                    if (!a || !b) return 0;
                    return Math.max(0, (b[0]-a[0])*12 + (b[1]-a[1]));
                }

                // ====== JS 主线判定：三标准取二 ======
                function enrichExperiences(exps) {
                    if (!Array.isArray(exps) || exps.length === 0) return [];
                    var nowY = 2026, nowM = 6;  // 当前时间锚点（与 currentDate 对齐）
                    var rxCore = /负责|主导|牵头|主管|带领|主要承担|独立完成|leader|lead/i;

                    for (var i = 0; i < exps.length; i++) {
                        var e = exps[i] || {};
                        e.desc_len = (e.description || '').length;
                        e.months   = monthDiff(e.start, e.end);
                        // 近3年判定：end 距今 ≤ 36个月，或 end 是"至今"
                        var endMo = monthDiff(e.end, nowY + '-' + String(nowM).padStart(2,'0'));
                        e.is_recent_3y = (endMo <= 36) || /至今|现在|now|present/i.test(String(e.end || ''));
                        e.is_core_role = rxCore.test(e.description || '') || rxCore.test(e.title || '');
                        exps[i] = e;
                    }

                    var recent = exps.filter(function(e) { return e.is_recent_3y; });
                    if (recent.length === 0) {
                        exps.forEach(function(e) { e.is_main = false; });
                        return exps;
                    }
                    var totLen = recent.reduce(function(s, e) { return s + (e.desc_len || 0); }, 0) || 1;
                    var totMo  = recent.reduce(function(s, e) { return s + (e.months   || 0); }, 0) || 1;

                    for (var j = 0; j < exps.length; j++) {
                        var e2 = exps[j];
                        if (!e2.is_recent_3y) { e2.is_main = false; continue; }
                        var v = 0;
                        if ((e2.desc_len || 0) / totLen >= 0.5) v++;
                        if ((e2.months   || 0) / totMo  >= 0.6) v++;
                        if (e2.is_core_role) v++;
                        e2.is_main = (v >= 2);
                    }
                    return exps;
                }

                // ====== 可配置提示词：R1/R2/R3 主体从 prompt_rules.json 读取，缺失时用默认兜底 ======
                const promptRulesForScore = loadPromptRules();
                const SYS1 = indexedR1SystemPrompt(getPromptRuleContent('score_layered.r1.system', SCORE_LAYERED_R1_PROMPT_DEFAULT, promptRulesForScore));
                const SYS2_BASE = getPromptRuleContent('score_layered.r2.system', SCORE_LAYERED_R2_PROMPT_DEFAULT, promptRulesForScore);
                const SYS3_BASE = getPromptRuleContent('score_layered.r3.system', SCORE_LAYERED_R3_PROMPT_DEFAULT, promptRulesForScore);

                (async () => {
                    // 预加载语义对照
                    sendEvent('step', { step: 0, name: '加载语义对照表', status: 'running' });
                    var SYS2 = SYS2_BASE;
                    if (semanticCache.product) SYS2 += '\n\n【产品名对照表】\n' + semanticCache.product;
                    var SYS3 = SYS3_BASE;
                    if (semanticCache.function) SYS3 += '\n\n【职能对照表】\n' + semanticCache.function;
                    sendEvent('step', { step: 0, name: '加载语义对照表', status: 'done' });

                    // === R1: 简历抽取（带 experiences）===
                    sendEvent('step', { step: 1, name: '简历信息提取', status: 'running' });
                    var r1StartTs = Date.now();
                    var info, r1Source = 'live';
                    var resumeIdForCache = normalizeResumeIdForCache({ resumeId: resumeId, resume_id: resume_id });
                    if (r1Result && typeof r1Result === 'object') {
                        // 旁路: 用请求里传入的 R1 结果, 跳过 DB/LLM
                        info = r1Result;
                        r1Source = 'request-cache';
                    } else if (resumeIdForCache) {
                        var cachedR1 = await readResumeR1Cache(resumeIdForCache, R1_CACHE_PROMPT_VERSION);
                        if (cachedR1) {
                            info = cachedR1.info;
                            r1Source = 'db-cache';
                        }
                    }
                    if (!info) {
                        var r1Shared = await runR1Singleflight(resumeIdForCache, async function() {
                            var parsed = await readStructuredResumeR1(resumeIdForCache, resumeText);
                            if (!parsed) {
                                const r1 = await callModelNonStream(SYS1, indexedR1UserPrompt(resumeText), 600);
                                parsed = finalizeIndexedR1(requireExtractedJSON('R1', r1, extractJSON(r1)), resumeText);
                            }
                            if (!isUsableR1Info(parsed)) throw new Error('R1 输出缺少有效经历和核心字段');
                            if (resumeIdForCache && isUsableR1Info(parsed)) {
                                await writeResumeR1Cache(resumeIdForCache, parsed, Date.now() - r1StartTs, R1_CACHE_PROMPT_VERSION);
                            }
                            return parsed;
                        });
                        info = r1Shared.info || {};
                        r1Source = r1Shared.shared ? 'singleflight' : (info.r1ExtractionMode === 'db-structured-v1' ? 'db-structured' : 'live');
                    }
                    info = normalizeResumeInfo(info);
                    var r1ElapsedMs = Date.now() - r1StartTs;

                    // === JS enrich：算 is_main / desc_len / months ===
                    info.experiences = enrichExperiences(info.experiences || []);
                    var mainExps = (info.experiences || []).filter(function(e) { return e.is_main; });
                    var hasMainLine = mainExps.length > 0;
                    console.log('[layered] r1=' + r1Source + ' (' + r1ElapsedMs + 'ms) experiences=' + (info.experiences||[]).length + ' main=' + mainExps.length);
                    sendEvent('step', { step: 1, name: '简历信息提取', status: 'done', result: info, source: r1Source, elapsedMs: r1ElapsedMs, cached: r1Source !== 'live', cachePromptVersion: R1_CACHE_PROMPT_VERSION });

                    // 主线摘要供 R2/R3 引用
                    var mainSummary = mainExps.length ? mainExps.map(function(e) {
                        return e.company + '/' + (e.title||'') + '/' + (e.start||'') + '~' + (e.end||'') + '/' + (e.description||'').substring(0, 80);
                    }).join('\n') : '（候选人近3年无清晰主线经历）';

                    // === R2: 产品匹配 ===
                    sendEvent('step', { step: 2, name: '产品匹配判断', status: 'running' });
                    var jdDuty = (jdText.match(/工作职责[：:]\s*([\s\S]*?)(?=\n\S|原始要求|【|$)/) || [])[1] || '';
                    var jdRawReq = (jdText.match(/原始要求[：:]\s*([\s\S]*?)(?=\n\S|【|$)/) || [])[1] || '';
                    var otherProds = (info?.otherProducts || []).join('、');
                    const r2Input = 'JD产品：' + (jdText.match(/产品[：:]\s*(.+)/)?.[1] || '未知') + '\nJD行业：' + (jdText.match(/行业[：:]\s*(.+)/)?.[1] || '未知') + '\nJD目标公司：' + (targetCompanies || '无') + '\nJD工作职责：' + (jdDuty || '无') + '\nJD原始要求：' + (jdRawReq || '无') + '\n\n【候选人提取信息】\n行业=' + (info?.industry || '') + '\n主线产品=' + (info?.mainProduct || '') + '\n工作内容=' + (info?.mainProductDetail || '') + '\n其他产品=' + (otherProds || '无') + '\n最近公司=' + (info?.latestCompany || '') + '\n最近职位=' + (info?.latestPosition || '') + '\n\n【近3年主线经历(JS判定)】\n' + mainSummary + '\n\n【候选人原始简历(参考)】\n' + (resumeText || '').substring(0, 2000);
                    const r2 = await callModelNonStream(SYS2, r2Input, 520);
                    const prod = normalizeStructuredMatch(requireExtractedJSON('R2', r2, extractJSON(r2)), 'productScore');

                    // === R3: 职能匹配 ===
                    sendEvent('step', { step: 3, name: '职能匹配判断', status: 'running' });
                    const r3Input = 'JD职位：' + (jdText.match(/职位名称[：:]\s*(.+)/)?.[1] || '未知') + '\nJD职责：' + (jdText.match(/工作职责[：:]\s*(.+)/)?.[1] || '未知') + '\n\n【候选人提取信息】\n职能=' + (info?.mainFunction || '') + '\n职能内容=' + (info?.mainFunctionDetail || '') + '\n职位=' + (info?.latestPosition || '') + '\n\n【近3年主线经历(JS判定)】\n' + mainSummary + '\n\n【候选人原始简历(参考)】\n' + (resumeText || '').substring(0, 2000);
                    const r3 = await callModelNonStream(SYS3, r3Input, 520);
                    const func = normalizeStructuredMatch(requireExtractedJSON('R3', r3, extractJSON(r3)), 'functionScore');
                    var semiconductorCorrection = applyBroadSemiconductorCorrection({
                        product: (jdText.match(/产品[：:]\s*(.+)/) || [])[1] || '',
                        title: (jdText.match(/职位名称[：:]\s*(.+)/) || [])[1] || '',
                        functionLabel: (jdText.match(/职能[：:]\s*(.+)/) || [])[1] || '',
                        duty: jdDuty,
                    }, info, prod, func);
                    if (semiconductorCorrection.corrections.length) {
                        console.log('[layered semantic correction] ' + semiconductorCorrection.corrections.join(',') + ' product=' + (info.mainProduct || '') + ' function=' + (info.mainFunction || ''));
                    }
                    sendEvent('step', { step: 2, name: '产品匹配判断', status: 'done', result: prod });
                    sendEvent('step', { step: 3, name: '职能匹配判断', status: 'done', result: func });

                    // === 非主线封顶 10 分（scoring_rules v3.0 第4条）===
                    if (!hasMainLine && (info.experiences || []).length > 0) {
                        if ((prod?.productScore || 0) > 10) {
                            console.log('[layered cap] 无主线 → productScore ' + prod.productScore + ' → 10');
                            prod.productScore = 10;
                            if (prod.matchLevel === 'Match') prod.matchLevel = 'Partial';
                        }
                        if ((func?.functionScore || 0) > 10) {
                            console.log('[layered cap] 无主线 → functionScore ' + func.functionScore + ' → 10');
                            func.functionScore = 10;
                            if (func.matchLevel === 'Match') func.matchLevel = 'Partial';
                        }
                    }

                    // === [R4 砍除] 代码兜底 dim ===
                    sendEvent('step', { step: 4, name: '最终评分计算', status: 'running' });
                    var mainRules = loadMainPipelineRules();

                    var jdIndustry = (jdText.match(/行业[：:]\s*(.+)/) || [])[1] || '';
                    var jdProduct = (jdText.match(/产品[：:]\s*(.+)/) || [])[1] || '';
                    var jdMinExp = (jdText.match(/最低工作年限[：:]\s*(\d+)/) || [])[1] || '';
                    var jdMaxExp = (jdText.match(/最高工作年限[：:]\s*(\d+)/) || [])[1] || '';
                    var jdMinAge = (jdText.match(/最小年龄[：:]\s*(\d+)/) || [])[1] || '';
                    var jdMaxAge = (jdText.match(/最大年龄[：:]\s*(\d+)/) || [])[1] || '';
                    var jdEdu = (jdText.match(/学历要求[：:]\s*(.+)/) || [])[1] || '';
                    var jdHopping = (jdText.match(/跳槽频率[：:]\s*(.+)/) || [])[1] || '';
                    var jdLocation = (jdText.match(/工作(?:城市|地点)[：:]\s*(.+)/) || [])[1] || '';
                    var jdTitle = (jdText.match(/职位名称[：:]\s*(.+)/) || [])[1] || '';
                    var jdRank = (jdText.match(/职级[：:]\s*(.+)/) || [])[1] || '';

                    var _eduStr = info?.education || '';
                    var _py_education = (_eduStr.indexOf('博') >= 0 || _eduStr.indexOf('硕') >= 0 || _eduStr.indexOf('本科') >= 0) ? 10
                                      : (_eduStr.indexOf('大专') >= 0 || _eduStr.indexOf('专科') >= 0) ? 5 : 0;
                    var _jc = parseInt(info?.jobCount) || 0;
                    var _py_continuity = (_jc === 0) ? 5 : (_jc <= 3 ? 10 : (_jc <= 5 ? 5 : 0));
                    var _at = parseFloat(info?.avgTenure) || 0;
                    var _py_stability = _at >= 2.5 ? 'stable' : (_at >= 1.5 ? 'normal' : 'unstable');
                    var _py_prefer = 'partial';

                    const dim = {
                        items: [
                            { name: '行业', met: false }, { name: '产品', met: false },
                            { name: '工作年限', met: false }, { name: '年龄', met: false },
                            { name: '学历', met: false }, { name: '职级', met: false },
                            { name: '职位', met: false }, { name: '跳槽频率', met: false },
                            { name: '工作地点', met: false }, { name: '目标公司', met: false },
                            { name: 'SPC技能', met: false }
                        ],
                        continuityScore: _py_continuity,
                        educationScore: _py_education,
                        preferMet: _py_prefer,
                        jobHoppingStability: _py_stability
                    };
                    dim.items[10].met = !!info?.spcMention;

                    // === 代码兜底各项 met ===
                    var jdCities = jdLocation.split(/[\/、,，\s]+/).filter(Boolean);
                    var candCities = (info?.workLocation || '').split(/[\/、,，\s]+/).filter(Boolean);
                    var locationMet = jdCities.some(function(jc) { return candCities.some(function(cc) { return cc.indexOf(jc) >= 0 || jc.indexOf(cc) >= 0; }); });
                    if (!locationMet && (info?.willingToRelocate === true || info?.willingToRelocate === '是')) locationMet = true;

                    var targetList = (targetCompanies || '').replace(/^\[|\]$/g, '').trim().split(/[、,，\s]+/).filter(Boolean);
                    var candCompany = info?.latestCompany || '';
                    var targetMet = targetList.some(function(tc) { return candCompany.indexOf(tc) >= 0 || tc.indexOf(candCompany) >= 0; });

                    var expYears = parseFloat(info?.totalYears) || 0;
                    var minExp = parseFloat(jdMinExp) || 0;
                    var maxExp = parseFloat(jdMaxExp) || 99;
                    // 工作年限：按主线规则配置热加载
                    var expGap = minExp - expYears;          // >0 = 经验不足
                    var expOverGap = expYears - maxExp;      // >0 = 经验超龄
                    var expMet, expPenalty = 0;
                    if (expGap <= mainRules.experience.underGapSoftYears && (!mainRules.experience.overMaxEnabled || expOverGap <= mainRules.experience.overMaxSoftYears)) {
                        expMet = true;
                        if (expGap > 0 || (mainRules.experience.overMaxEnabled && expOverGap > 0)) expPenalty = mainRules.experience.minorPenalty;
                    } else if (expGap > mainRules.experience.underGapSoftYears) {
                        expMet = false;
                        expPenalty = (expGap >= mainRules.experience.underGapSevereYears) ? mainRules.experience.severeUnderPenalty : mainRules.experience.underPenalty;
                    } else {
                        expMet = !mainRules.experience.overMaxEnabled;
                        expPenalty = mainRules.experience.overMaxEnabled ? mainRules.experience.overMaxPenalty : 0;
                    }

                    var age = parseFloat(info?.age) || 0;
                    var minAge = parseFloat(jdMinAge) || 0;
                    var maxAge = parseFloat(jdMaxAge) || 99;
                    var ageUnderMin = age > 0 && age < minAge;
                    var ageOverMax = age > maxAge;
                    var ageMet = !ageUnderMin;

                    var eduMap = {'高中':1,'中专':1,'大专':2,'专科':2,'本科':3,'硕士':4,'博士':5};
                    var jdEduLevel = eduMap[jdEdu] || 3;
                    var candEduLevel = 0;
                    for (var ek in eduMap) {
                        if ((info?.education || '').indexOf(ek) >= 0) candEduLevel = Math.max(candEduLevel, eduMap[ek]);
                    }
                    var eduMet = candEduLevel >= jdEduLevel;

                    var rankLevels = {
                        '初级':1,'初级工程师':1,'助理工程师':1,'Junior':1,
                        '工程师':2,'Engineer':2,
                        '高级工程师':3,'Senior Engineer':3,
                        '资深工程师':4,'Staff Engineer':4,'主管':4,'Team Lead':4,
                        '专家':5,'经理':5,'Manager':5,
                        '高级经理':6,'Senior Manager':6,'副总监':6,
                        '总监':7,'Director':7,
                        '高级总监':8,'总经理':8,'GM':8,
                        '副总裁':9,'VP':9,'总裁':10
                    };
                    if (semanticCache.level) {
                        semanticCache.level.split('\n').forEach(function(line) {
                            var parts = line.split(' → ');
                            var key = parts[0];
                            var vals = (parts[1] || '').split('、');
                            if (!rankLevels[key]) rankLevels[key] = 3;
                            vals.forEach(function(v) { if (v && !rankLevels[v]) rankLevels[v] = rankLevels[key]; });
                        });
                    }
                    function getLevelRank(text) {
                        if (!text) return 0;
                        var best = 0;
                        for (var lk in rankLevels) {
                            if (text.indexOf(lk) >= 0 && rankLevels[lk] > best) best = rankLevels[lk];
                        }
                        return best;
                    }
                    var jdRankLevel = getLevelRank((jdRank || '') + (jdTitle || ''));
                    var candRankLevel = getLevelRank((info?.latestPosition || '') + (info?.mainFunction || ''));
                    var rankMet = jdRankLevel === 0 || candRankLevel >= jdRankLevel;

                    var hasTargetList = targetList.length > 0;
                    if (!hasTargetList) targetMet = true;

                    // 目标公司+职能 Match → 产品例外
                    if (targetMet && hasTargetList && func?.matchLevel === 'Match' && prod?.relation !== 'different' && !(prod?.missingMustHave || []).length) {
                        prod.matchLevel = 'Match';
                        prod.relation = prod.relation === 'unknown' ? 'exact' : prod.relation;
                        prod.productScore = Math.max(prod?.productScore || 0, 20);
                    }
                    var positionMetViaFunc = func?.matchLevel === 'Match';
                    var hasHoppingReq = jdHopping && jdHopping.trim();

                    var items = dim.items.map(function(it) {
                        if (it.name === '行业') it.met = (prod?.matchLevel !== 'Mismatch');
                        if (it.name === '产品') it.met = (prod?.matchLevel === 'Match');
                        if (it.name === '工作地点') { it.met = locationMet; it.jd = jdLocation; it.candidate = info?.workLocation || ''; }
                        if (it.name === '目标公司') { it.met = targetMet; it.jd = targetCompanies || '无要求'; it.candidate = candCompany; }
                        if (it.name === '工作年限') { it.met = expMet; it.jd = jdMinExp + '-' + jdMaxExp + '年'; it.candidate = expYears + '年'; }
                        if (it.name === '年龄') { it.met = ageMet; it.jd = jdMinAge + '-' + jdMaxAge + '岁'; it.candidate = age + '岁'; }
                        if (it.name === '学历') { it.met = eduMet; it.jd = jdEdu; it.candidate = info?.education || ''; }
                        if (it.name === '职位') { if (positionMetViaFunc) it.met = true; }
                        if (it.name === '职级') { if (rankMet) it.met = true; }
                        if (it.name === '跳槽频率') { if (!hasHoppingReq) it.met = true; }
                        return it;
                    });
                    var metCount = items.filter(function(it) { return it.met === true; }).length;
                    var totalCount = items.length || 1;
                    var mustPct = Math.round(metCount * 100 / totalCount);
                    var missingItems = items.filter(function(it) { return it.met === false; }).map(function(it) { return it.name; });
                    var structuredMissingMust = [];
                    normalizeStringArray(prod?.missingMustHave).forEach(function(it) { structuredMissingMust.push('产品Must:' + it); });
                    normalizeStringArray(func?.missingMustHave).forEach(function(it) { structuredMissingMust.push('职能Must:' + it); });
                    structuredMissingMust.forEach(function(it) { if (missingItems.indexOf(it) < 0) missingItems.push(it); });

                    // ============================================================
                    //  Layer0 首层门槛（四维独立百分制）
                    // ============================================================
                    var prodPct = (prod?.productScore || 0) * 5;   // 20分制 → 百分制
                    var funcPct = (func?.functionScore || 0) * 5;
                    var rankPct = rankMet ? 100 : (candRankLevel === 0 ? mainRules.layer0.rankUnknownPct : (candRankLevel > 0 && jdRankLevel > 0 && candRankLevel >= jdRankLevel - 1 ? mainRules.layer0.rankOneLevelBelowPct : 0));
                    var candidateIndustryEvidence = [
                        info?.mainProduct,
                        info?.mainProductDetail,
                        ...(Array.isArray(info?.experiences) ? info.experiences.map(function(e) { return e && e.description; }) : [])
                    ].join(' ');
                    var industryPct = industryMatchPct(jdIndustry, info?.industry, jdProduct, candidateIndustryEvidence);
                    var lw = mainRules.layer0.weights || { product: 1, function: 1, rank: 1, industry: 1 };
                    var layer0Denom = Math.max((lw.product || 0) + (lw.function || 0) + (lw.rank || 0) + (lw.industry || 0), 1);
                    var layer0Score = Math.round((prodPct * (lw.product || 0) + funcPct * (lw.function || 0) + rankPct * (lw.rank || 0) + industryPct * (lw.industry || 0)) / layer0Denom);
                    console.log('[layered Layer0] prod=' + prodPct + ' func=' + funcPct + ' rank=' + rankPct + ' ind=' + industryPct + ' → ' + layer0Score);

                    var gatePath = 'Match', finalScore = 0, reasons = [];
                    var layer0Pass = layer0Score >= mainRules.layer0.threshold;
                    var layer0Borderline = layer0Score >= (mainRules.layer0.borderlinePartialThreshold || 0);
                    var layer1Checks = [];
                    if (mainRules.layer1.requireExperience) layer1Checks.push(expMet);
                    if (mainRules.layer1.requireAge) layer1Checks.push(ageMet);
                    if (mainRules.layer1.requireEducation) layer1Checks.push(eduMet);
                    if (mainRules.layer1.requireRank) layer1Checks.push(rankMet);
                    var layer1Pass = layer1Checks.every(function(v) { return v === true; });

                    if (!layer0Pass && !layer0Borderline) {
                        // Layer0 严重未过 → 锁到配置分
                        gatePath = 'Mismatch';
                        finalScore = mainRules.layer0.mismatchScore;
                        reasons.push('Layer0 首层门槛分仅 ' + layer0Score + '/100（产品' + prodPct + '+职能' + funcPct + '+职级' + rankPct + '+行业' + industryPct + '）<' + (mainRules.layer0.borderlinePartialThreshold || 0) + '，锁' + mainRules.layer0.mismatchScore + '分');
                        if (prodPct < 50) reasons.push('产品方向不匹配（候选人' + (info?.mainProduct || '未知') + ' vs JD ' + (jdProduct || '未知') + '）');
                        if (funcPct < 50) reasons.push('职能方向不匹配（候选人' + (info?.mainFunction || '未知') + ' vs JD ' + (jdTitle || '未知') + '）');
                    } else {
                        // Layer0 通过或临界通过，按 Must 满足率定 gate
                        var prodMatch = (prod?.matchLevel === 'Match');
                        var funcMatch = (func?.matchLevel === 'Match');
                        var prodMismatch = (prod?.matchLevel === 'Mismatch');
                        var funcMismatch = (func?.matchLevel === 'Mismatch');
                        if (prodMismatch || funcMismatch || mustPct < mainRules.gate.mustMismatchBelowPct) gatePath = 'Mismatch';
                        else if (!layer0Pass || mustPct < mainRules.gate.partialBelowPct || !prodMatch || !funcMatch) gatePath = 'Partial';

                        // baseScore
                        var baseScore = (prod?.productScore || 0) + (func?.functionScore || 0) + dim.continuityScore + dim.educationScore;

                        var deductScore = (gatePath !== 'Mismatch') ? missingItems.length * mainRules.missingItems.deductEach : 0;

                        // ============================================================
                        //  Layer1 校验 / Layer2 加分
                        // ============================================================
                        var bonusScore = 0;
                        if (layer1Pass || !mainRules.layer1.skipBonusWhenFailed) {
                            if (targetMet && hasTargetList) bonusScore += mainRules.bonus.targetCompanyWithList;
                            else if (targetMet && !hasTargetList) bonusScore += mainRules.bonus.targetCompanyWithoutList;
                            if (dim.preferMet === 'all') bonusScore += mainRules.bonus.preferAll;
                            else if (dim.preferMet === 'partial') bonusScore += mainRules.bonus.preferPartial;
                            if (dim.jobHoppingStability === 'stable') bonusScore += mainRules.bonus.stable;
                            else if (dim.jobHoppingStability === 'normal') bonusScore += mainRules.bonus.normalStability;
                            if (prodMatch && funcMatch) bonusScore += mainRules.bonus.productFunctionBothMatch;
                            if (locationMet) bonusScore += mainRules.bonus.locationMatch;
                        } else {
                            reasons.push('Layer1 硬性项未全达标（年限=' + expMet + ' 年龄=' + ageMet + ' 学历=' + eduMet + ' 职级=' + rankMet + '），按配置跳过加分项');
                        }

                        finalScore = baseScore + bonusScore - deductScore - expPenalty;
                        if (gatePath === 'Partial') finalScore = Math.min(finalScore, mainRules.gate.partialCap);
                        if (gatePath === 'Mismatch') finalScore = Math.min(finalScore, mainRules.gate.mismatchCap);
                        if (missingItems.length >= 3) finalScore = Math.min(finalScore, mainRules.missingItems.capAtLeastThree);
                        else if (missingItems.length >= 1) finalScore = Math.min(finalScore, mainRules.missingItems.capAtLeastOne);

                        // 主线信息加入原因
                        if (!hasMainLine && (info.experiences || []).length > 0) {
                            reasons.push('近3年无清晰主线经历（experiences=' + info.experiences.length + '段，主线=0），产品/职能分已 cap 10');
                        }
                        if (!layer0Pass && layer0Borderline) {
                            reasons.push('Layer0 首层门槛分 ' + layer0Score + '/100 未达' + mainRules.layer0.threshold + '，按临界 Partial 路径评估');
                        }
                        if (gatePath === 'Mismatch') {
                            if (prodMismatch) reasons.push('产品主线不匹配（' + (info?.mainProduct || '未知') + '≠' + (jdProduct || '未知') + '）');
                            if (funcMismatch) reasons.push('职能主线不匹配（' + (info?.mainFunction || '未知') + '≠' + (jdTitle || '未知') + '）');
                            if (mustPct < mainRules.gate.mustMismatchBelowPct) reasons.push('Must满足率仅' + mustPct + '%');
                        } else if (gatePath === 'Partial') {
                            if (prodMatch && !funcMatch) reasons.push('产品匹配，职能仅部分匹配');
                            else if (!prodMatch && funcMatch) reasons.push('职能匹配，产品仅部分匹配');
                            else reasons.push('产品+职能均部分匹配');
                            if (missingItems.length) reasons.push('关键缺失：' + missingItems.slice(0, 3).join('、'));
                        } else {
                            if (prodMatch) reasons.push('产品匹配：' + (info?.mainProduct || '') + ' 方向与 JD ' + (jdProduct || '') + ' 一致');
                            if (funcMatch) reasons.push('职能匹配：' + (info?.mainFunctionDetail || info?.mainFunction || '').substring(0, 60));
                            if (targetMet && hasTargetList) reasons.push('目标公司匹配：' + candCompany);
                            if (missingItems.length) reasons.push('不满足项：' + missingItems.join('、'));
                        }
                        if (!expMet && expPenalty > 0) {
                            reasons.push('工作年限不达标：JD要求' + minExp + '年，候选人' + expYears + '年，扣' + expPenalty + '分');
                        }
                        if (ageOverMax) {
                            reasons.push('候选人年龄' + age + '岁超过JD建议上限' + maxAge + '岁，作为软风险提示，不作为核心匹配不通过');
                        }
                    }
                    if (prod?.relation && prod.relation !== 'exact') {
                        reasons.push('产品关系=' + prod.relation + (prod?.evidence ? '，证据：' + prod.evidence : '') + (prod?.missingMustHave?.length ? '，缺失：' + prod.missingMustHave.join('、') : ''));
                    }
                    if (func?.relation && func.relation !== 'exact') {
                        reasons.push('职能关系=' + func.relation + (func?.evidence ? '，证据：' + func.evidence : '') + (func?.missingMustHave?.length ? '，缺失：' + func.missingMustHave.join('、') : ''));
                    }

                    var projectProtection = applyProjectScoreProtections(projectId, finalScore, { resumeText: resumeText, info: info, prod: prod, func: func });
                    if (projectProtection.finalScore > finalScore) {
                        reasons.push(projectProtection.hits[0].name + '，分数保护到' + projectProtection.finalScore + '分（原' + Math.round(finalScore) + '分）');
                        finalScore = projectProtection.finalScore;
                    }

                    var feedbackRuleReview = applyFeedbackHardRules(projectId, {
                        jdText: jdText,
                        resumeText: resumeText,
                        info: info,
                        prod: prod,
                        func: func,
                        mainSummary: mainSummary
                    });
                    var genericHighScoreReview = applyGenericHighScoreReview(finalScore, prod, func, missingItems);
                    var feedbackRuleHits = [];
                    if (feedbackRuleReview.hits && feedbackRuleReview.hits.length) feedbackRuleHits = feedbackRuleHits.concat(feedbackRuleReview.hits);
                    if (genericHighScoreReview.hits && genericHighScoreReview.hits.length) feedbackRuleHits = feedbackRuleHits.concat(genericHighScoreReview.hits);
                    var scoreCap = null;
                    var scoreCapReason = '';
                    [feedbackRuleReview, genericHighScoreReview].forEach(function(r) {
                        if (r && r.scoreCap !== null && r.scoreCap !== undefined) {
                            if (scoreCap === null || r.scoreCap < scoreCap) {
                                scoreCap = r.scoreCap;
                                scoreCapReason = r.scoreCapReason || '';
                            }
                        }
                    });
                    if (scoreCap !== null && finalScore > scoreCap) {
                        reasons.push('命中历史反馈/高分审查规则：' + scoreCapReason + '，最终分封顶' + scoreCap + '分（原' + Math.round(finalScore) + '分）');
                        finalScore = scoreCap;
                    }

                    var postCapProtection = applyProjectScoreProtections(projectId, finalScore, { resumeText: resumeText, info: info, prod: prod, func: func });
                    if (postCapProtection.finalScore > finalScore && (scoreCap === null || scoreCap >= 80 || String(scoreCapReason || '').indexOf('高分审查：关键 Must 缺失较多') >= 0)) {
                        reasons.push(postCapProtection.hits[0].name + '，覆盖通用缺失项封顶，分数保护到' + postCapProtection.finalScore + '分（原' + Math.round(finalScore) + '分）');
                        finalScore = postCapProtection.finalScore;
                    }

                    var positiveSampleProtection = await applyPositiveSampleProtection(projectId, resumeIdForCache || resumeId || resume_id, finalScore, { prod: prod, func: func });
                    if (positiveSampleProtection.finalScore > finalScore) {
                        reasons.push(positiveSampleProtection.hits[0].name + '，' + positiveSampleProtection.hits[0].evidence + '，分数保护到' + positiveSampleProtection.finalScore + '分（原' + Math.round(finalScore) + '分）');
                        feedbackRuleHits = feedbackRuleHits.concat(positiveSampleProtection.hits);
                        finalScore = positiveSampleProtection.finalScore;
                    }

                    finalScore = Math.max(0, Math.min(100, finalScore));
                    var overallRecommendation = recommendationLabel(finalScore, mainRules);

                    var final = {
                        finalScore: finalScore,
                        layer0Score: layer0Score,
                        layer0Pass: layer0Pass,
                        layer1Pass: layer1Pass,
                        gatePath: gatePath,
                        overallRecommendation: overallRecommendation,
                        reasons: reasons,
                        detail: {
                            productScore: prod?.productScore || 0,
                            functionScore: func?.functionScore || 0,
                            continuityScore: dim.continuityScore,
                            educationScore: dim.educationScore,
                            mustHaveMet: mustPct,
                            mustHaveMissing: missingItems,
                            items: items,
                            mainLineCount: mainExps.length,
                            experiencesCount: (info.experiences || []).length,
                            feedbackRuleHits: feedbackRuleHits,
                            scoreCap: scoreCap,
                            scoreCapReason: scoreCapReason,
                            mainPipelineRulesVersion: mainRules.version,
                            layer0Detail: { product: prodPct, function: funcPct, rank: rankPct, industry: industryPct },
                            productRelation: prod?.relation || 'unknown',
                            functionRelation: func?.relation || 'unknown',
                            productMissingMustHave: normalizeStringArray(prod?.missingMustHave),
                            functionMissingMustHave: normalizeStringArray(func?.missingMustHave),
                            productMismatchType: prod?.mismatchType || '',
                            functionMismatchType: func?.mismatchType || ''
                        }
                    };
                    sendEvent('step', { step: 4, name: '最终评分计算', status: 'done', result: final });

                    var cleanResult = {
                        finalScore: final.finalScore,
                        reasons: final.reasons,
                        overallRecommendation: final.overallRecommendation,
                        structuredMatch: {
                            productRelation: prod?.relation || 'unknown',
                            functionRelation: func?.relation || 'unknown',
                            productMismatchType: prod?.mismatchType || '',
                            functionMismatchType: func?.mismatchType || '',
                            productMissingMustHave: normalizeStringArray(prod?.missingMustHave),
                            functionMissingMustHave: normalizeStringArray(func?.missingMustHave),
                            productEvidence: prod?.evidence || '',
                            functionEvidence: func?.evidence || ''
                        },
                        feedbackRuleHits: feedbackRuleHits,
                        scoreCap: scoreCap,
                        scoreCapReason: scoreCapReason
                    };
                    sendEvent('done', { finalScore: cleanResult });
                    res.end();
                })().catch(e => {
                    sendEvent('error', { message: e.message });
                    res.end();
                });
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    res.writeHead(404);
    res.end('Not Found');
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`Chat server running on http://0.0.0.0:${PORT}`);
    console.log(`vLLM backend: ${VLLM_BASE}`);
    console.log(`Model: ${MODEL}`);
    console.log(`Direct vLLM max concurrency: ${DIRECT_VLLM_MAX_CONCURRENCY}`);
});

function shutdown() {
    server.close(async function() {
        var failed = false;
        await careerProfileGenerator.close().catch(function(e) {
            failed = true;
            console.error('[shutdown] career profile generator close failed: ' + e.message);
        });
        await closeScoringRequestLogger().catch(function(e) {
            failed = true;
            console.error('[shutdown] scoring request logger close failed: ' + e.message);
        });
        process.exit(failed ? 1 : 0);
    });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
