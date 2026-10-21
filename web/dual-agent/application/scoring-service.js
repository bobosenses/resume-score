'use strict';

const crypto = require('crypto');
const { callAgent1, normalizeProfile, parseJson, text } = require('../infrastructure/agent1');
const { scoreCareerProfile } = require('../domain/agent2');
const { applyDeterministicRules } = require('../domain/rules');
const { rankMatch } = require('../domain/rank');
const { CAREER_PROFILE_VERSION } = require('../domain/profile-version');
const { buildKbContext, ids } = require('../infrastructure/kb-context');
const { evaluateJobHop } = require('../domain/job-hop');

const AGENT1_MAX_CONCURRENCY = Math.max(1, Number(process.env.DUAL_AGENT1_MAX_CONCURRENCY || 2));
const AGENT1_PROFILE_KEY = process.env.DUAL_AGENT1_PROFILE_VERSION || 'career-profile-agent1-v6';
var agent1Active = 0;
var agent1Queue = [];

function runAgent1Limited(task) {
    return new Promise(function(resolve, reject) {
        agent1Queue.push({ task: task, resolve: resolve, reject: reject });
        drainAgent1Queue();
    });
}

function drainAgent1Queue() {
    while (agent1Active < AGENT1_MAX_CONCURRENCY && agent1Queue.length) {
        var item = agent1Queue.shift();
        agent1Active++;
        Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(function() {
            agent1Active--;
            drainAgent1Queue();
        });
    }
}

function months(start, end) {
    if (!start) return 0;
    var from = new Date(start);
    var to = end ? new Date(end) : new Date();
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) return 0;
    return Math.max(1, Math.round((to - from) / (1000 * 60 * 60 * 24 * 30.4375)));
}

function degreeStatus(degree, minimumDegree) {
    if (!degree) return 'unknown';
    var levels = { '高中': 1, '中专': 1, '中技': 1, '大专': 2, '专科': 2, '本科': 3, '硕士': 4, '研究生': 4, '博士': 5, '博士后': 5 };
    function level(value) {
        return Object.keys(levels).reduce(function(best, name) {
            return String(value || '').includes(name) ? Math.max(best, levels[name]) : best;
        }, 0);
    }
    var actual = level(degree);
    if (!actual) return 'unknown';
    var required = level(minimumDegree) || 3;
    return actual >= required ? 'pass' : 'fail';
}

function nodeIds(items) {
    return (items || []).map(function(item) { return String(item.node_id || item.nodeId || ''); }).filter(Boolean);
}

function prepareExperiences(profile, acceptedProducts, acceptedFunctions) {
    return (profile.experiences || []).map(function(experience, index) {
        var products = (experience.products || []).map(function(item) {
            return { node_id: item.node_id || item.nodeId, name: item.name || '', evidence: item.evidence || [] };
        }).filter(function(item) { return item.node_id; });
        var productIds = new Set(products.map(function(item) { return String(item.node_id); }));
        (acceptedProducts || []).forEach(function(item) {
            if (!productIds.has(String(item.id))) products.push({ node_id: item.id, name: item.name || '' });
        });
        var description = text((experience.evidence || []).map(function(item) { return item.text || item; }).join('\n'), 4000);
        var searchable = text([experience.position, description].join('\n'), 5000).toLowerCase();
        var functions = (experience.functions || []).map(function(item) {
            return { node_id: item.node_id || item.nodeId, name: item.name || '', evidence: item.evidence || [] };
        }).filter(function(item) { return item.node_id; });
        var functionIds = new Set(functions.map(function(item) { return String(item.node_id); }));
        (acceptedFunctions || []).forEach(function(item) {
            if (!functionIds.has(String(item.id))) functions.push({ node_id: item.id, name: item.name || '' });
        });
        var evidence = (experience.evidence || []).map(function(item) { return item.text || item; }).filter(Boolean);
        var productsTrim = products.slice(0, 6);
        var functionsTrim = functions.slice(0, 6);
        return {
            rank: Number(experience.rank || experience.experience_rank || index + 1),
            experience_rank: Number(experience.rank || experience.experience_rank || index + 1),
            company: experience.company || '',
            position: experience.position || '',
            start_time: experience.start_time || experience.start || null,
            end_time: experience.end_time || experience.end || null,
            description: description,
            candidate_products: JSON.stringify(productsTrim),
            candidate_functions: JSON.stringify(functionsTrim),
        };
    });
}

async function readCareerProfile(pool, resumeId) {
    var [rows] = await pool.execute(
        'SELECT profile_json, profile_version, update_time FROM resume_career_profile WHERE resume_id=? AND status IN (?,?) LIMIT 1',
        [String(resumeId), 'READY', 'CANDIDATE'],
    );
    if (!rows.length) return null;
    var profile = parseJson(rows[0].profile_json, null);
    if (!profile || profile.profile_version !== CAREER_PROFILE_VERSION
        || rows[0].profile_version !== CAREER_PROFILE_VERSION) return null;
    if (profile && typeof profile === 'object') profile.__profileUpdatedAt = rows[0].update_time || null;
    return profile && typeof profile === 'object' ? profile : null;
}

var agent1SchemaPromise;
async function ensureOnlineResultTables(pool) {
    if (!pool || typeof pool.execute !== 'function') return;
    if (!agent1SchemaPromise) {
        agent1SchemaPromise = Promise.all([
            pool.execute(`CREATE TABLE IF NOT EXISTS resume_career_profile_agent1_cache (
                id VARCHAR(64) NOT NULL,
                jd_key VARCHAR(100) NOT NULL,
                resume_id VARCHAR(64) NOT NULL,
                profile_version CHAR(64) NOT NULL,
                agent1_json JSON NOT NULL,
                create_time DATETIME DEFAULT CURRENT_TIMESTAMP,
                update_time DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (id),
                UNIQUE KEY uk_agent1_jd_resume_version (jd_key, resume_id, profile_version),
                KEY idx_agent1_jd_resume (jd_key, resume_id, update_time)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`),
            pool.execute(`CREATE TABLE IF NOT EXISTS resume_career_profile_agent2_result (
                id VARCHAR(64) NOT NULL,
                jd_key VARCHAR(100) NOT NULL,
                resume_id VARCHAR(64) NOT NULL,
                result_json JSON NOT NULL,
                create_time DATETIME DEFAULT CURRENT_TIMESTAMP,
                update_time DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (id),
                UNIQUE KEY uk_agent2_jd_resume (jd_key, resume_id),
                KEY idx_agent2_jd_score (jd_key, update_time)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`),
        ]).catch(function(error) {
            agent1SchemaPromise = null;
            throw error;
        });
    }
    await agent1SchemaPromise;
}

function profileVersion(profile) {
    return crypto.createHash('sha256').update(JSON.stringify({
        updatedAt: profile.__profileUpdatedAt || null,
        profile: profile,
    })).digest('hex');
}

function jdKey(config) {
    return text(config.jdKey || crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex'), 100);
}

async function readProjectScoringConfig(pool, projectId) {
    var [rows] = await pool.execute(
        `SELECT p.id project_id,j.id jd_id,j.job_title,j.education_level,j.min_experience_year,
                j.product_ids,j.function_label_ids,j.second_function_ids,j.industry_ids,
                j.must_have,j.prefer,j.target_company,j.rank_level,j.job_response,
                j.hopping_time,j.deduct_percent
           FROM project p JOIN jd_summary j ON p.jd_id=j.id
          WHERE p.id=? LIMIT 1`,
        [String(projectId)],
    );
    if (!rows.length) throw new Error('未找到项目或JD: ' + projectId);
    var row = rows[0];
    function ids(value) {
        if (!value) return [];
        try { var parsed = JSON.parse(value); if (Array.isArray(parsed)) return parsed.map(String); } catch (_) { /* csv fallback */ }
        return String(value).split(/[,，;；\s]+/).map(function(item) { return item.trim(); }).filter(Boolean);
    }
    var productIds = ids(row.product_ids);
    var functionLabelIds = ids(row.function_label_ids).map(function(id) {
        var path = id.split('-').filter(Boolean);
        return path[path.length - 1];
    }).filter(Boolean);
    var functionIds = [...new Set(ids(row.second_function_ids).concat(functionLabelIds))];
    var industryIds = ids(row.industry_ids);
    var mustValue = parseJson(row.must_have, []);
    var preferValue = parseJson(row.prefer, []);
    var must = Array.isArray(mustValue) ? mustValue : (mustValue ? [mustValue] : []);
    var prefer = Array.isArray(preferValue) ? preferValue : (preferValue ? [preferValue] : []);
    var hardRequirements = [];
    if (row.education_level) hardRequirements.push({ id: 'degree', minimumDegree: row.education_level, unknownPolicy: 'cap59' });
    return {
        jdKey: 'project:' + String(projectId),
        projectId: String(projectId),
        jdId: String(row.jd_id),
        title: row.job_title || '',
        jdText: [row.job_response, row.must_have, row.prefer].filter(Boolean).join('\n'),
        rankLevelText: row.rank_level || row.job_title || '',
        requiredDimensions: industryIds.length ? ['industry', 'product', 'function'] : ['product', 'function'],
        hardRequirements: hardRequirements,
        dedupedMust: must,
        prefer: prefer,
        targetCompany: row.target_company || '',
        jobHopRule: row.hopping_time ? {
            enabled: true,
            shortTenureMonths: 12,
            minShortTenureCount: Math.max(2, Number(row.hopping_time) || 3),
            maxPenalty: -Math.min(3, Math.abs(Number(row.deduct_percent) || 3)),
        } : null,
        directionYears: { targetYears: Number(row.min_experience_year || 0) },
        dimensions: {
            industry: { acceptanceMode: 'allow_list', acceptedNodeIds: industryIds },
            product: { acceptanceMode: 'allow_list', acceptedNodeIds: productIds },
            function: { acceptanceMode: 'allow_list', acceptedNodeIds: functionIds },
        },
    };
}

function applyIndustryEvidence(profile, reviewed, kbContext) {
    var industries = kbContext.industries || [];
    if (!industries.length) return;
    reviewed.experiences.forEach(function(experience) {
        var source = (profile.experiences || []).find(function(item) {
            return Number(item.rank || item.experience_rank) === Number(experience.experience_rank);
        }) || {};
        var raw = String(source.industry && (source.industry.raw || source.industry.name) || '').trim();
        var evidence = [source.position, ...(source.evidence || []).map(function(item) { return item.text || item; })]
            .filter(Boolean).join(' ');
        var match = industries.find(function(industry) {
            var name = String(industry.name || '');
            return name && evidence.includes(name) && (raw.includes(name) || evidence.includes(name));
        });
        if (match) {
            experience.industry = { node_id: match.id, status: 'exact', evidence: [evidence || raw].slice(0, 2) };
        }
    });
}

async function readAgent1Cache(pool, key, resumeId, version) {
    if (!pool || typeof pool.execute !== 'function') return null;
    try {
        var [rows] = await pool.execute(
            'SELECT agent1_json FROM resume_career_profile_agent1_cache WHERE jd_key=? AND resume_id=? AND profile_version=? LIMIT 1',
            [key, String(resumeId), version],
        );
        return rows.length ? parseJson(rows[0].agent1_json, null) : null;
    } catch (error) {
        console.error('[career-profile-score] Agent1 cache read failed:', error.message);
        return null;
    }
}

async function writeOnlineResults(pool, resultKey, agent1Key, resumeId, version, agent1, hard, agent2) {
    if (!pool || typeof pool.execute !== 'function') return;
    var cacheId = crypto.createHash('sha256').update('agent1:' + agent1Key + ':' + resumeId + ':' + version).digest('hex');
    var resultId = crypto.createHash('sha256').update('agent2:' + resultKey + ':' + resumeId).digest('hex');
    await pool.execute(
        `INSERT INTO resume_career_profile_agent1_cache
           (id,jd_key,resume_id,profile_version,agent1_json,create_time,update_time)
         VALUES (?,?,?,?,?,NOW(),NOW())
         ON DUPLICATE KEY UPDATE agent1_json=VALUES(agent1_json),update_time=NOW()`,
         [cacheId, agent1Key, String(resumeId), version, JSON.stringify(agent1)],
    );
    await pool.execute(
        `INSERT INTO resume_career_profile_agent2_result
           (id,jd_key,resume_id,result_json,create_time,update_time)
         VALUES (?,?,?,?,NOW(),NOW())
         ON DUPLICATE KEY UPDATE result_json=VALUES(result_json),update_time=NOW()`,
        [resultId, resultKey, String(resumeId), JSON.stringify({ agent1: agent1, hardRequirements: hard, agent2: agent2 })],
    );
}

async function knowledgeMaps(pool, experiences) {
    var productIds = [...new Set(experiences.reduce(function(all, item) {
        return all.concat(nodeIds(parseJson(item.candidate_products, [])));
    }, []))];
    var functionIds = [...new Set(experiences.reduce(function(all, item) {
        return all.concat(nodeIds(parseJson(item.candidate_functions, [])));
    }, []))];
    var products = productIds.length ? (await pool.query('SELECT id,description,aliases FROM product WHERE id IN (?)', [productIds]))[0] : [];
    var functions = functionIds.length ? (await pool.query('SELECT id,description,keywords FROM product_function_knowledge WHERE id IN (?)', [functionIds]))[0] : [];
    return {
        productsById: new Map(products.map(function(item) { return [String(item.id), item]; })),
        functionsById: new Map(functions.map(function(item) { return [String(item.id), item]; })),
    };
}

function hardRequirements(profile, reviewed, config) {
    var productIds = new Set(((config.dimensions || {}).product || {}).acceptedNodeIds || []);
    var functionIds = new Set(((config.dimensions || {}).function || {}).acceptedNodeIds || []);
    var functionMonths = 0;
    var productMonths = 0;
    (reviewed.experiences || []).forEach(function(experience) {
        var source = (profile.experiences || []).find(function(item) {
            return Number(item.rank || item.experience_rank) === Number(experience.experience_rank);
        }) || {};
        var duration = months(source.start_time || source.start, source.end_time || source.end);
        if ((experience.functions || []).some(function(item) { return item.status === 'exact_l2' && functionIds.has(String(item.node_id)); })) functionMonths += duration;
        if ((experience.products || []).some(function(item) { return item.status === 'exact_l2' && productIds.has(String(item.node_id)); })) productMonths += duration;
    });
    return (config.hardRequirements || []).map(function(requirement) {
        if (requirement.id === 'degree') return { id: 'degree', status: degreeStatus(profile.education && profile.education.highest_degree, requirement.minimumDegree), evidence: profile.education && profile.education.highest_degree ? ['Career Profile学历：' + profile.education.highest_degree] : [], reason: '结构化学历字段' };
        if (requirement.id === 'product_years') {
            var requiredProductMonths = Math.max(0, Number(requirement.minimumYears || 1) * 12);
            return { id: 'product_years', status: productMonths >= requiredProductMonths ? 'pass' : (productMonths > 0 ? 'fail' : 'unknown'), verifiedMonths: productMonths, requiredMonths: requiredProductMonths, evidence: productMonths ? ['正式产品累计' + productMonths + '个月'] : [], reason: 'Agent 1 exact_l2产品节点累计' };
        }
        if (requirement.id === 'ai_years') {
            var requiredAiMonths = Math.max(0, Number(requirement.minimumYears || 1) * 12);
            return { id: 'ai_years', status: productMonths >= requiredAiMonths ? 'pass' : (productMonths > 0 ? 'fail' : 'unknown'), verifiedMonths: productMonths, requiredMonths: requiredAiMonths, evidence: productMonths ? ['正式AI产品节点累计' + productMonths + '个月'] : [], reason: 'Agent 1 exact_l2产品节点累计' };
        }
        return { id: requirement.id, status: 'unknown', evidence: [], reason: '接口未配置该硬门槛的确定性计算器' };
    });
}

const RERANK_URL = process.env.RERANK_URL || 'http://127.0.0.1:8005';

async function rerankCandidates(experiences) {
    var enabled = String(process.env.DUAL_AGENT_RERANK_PRESELECT || 'true').toLowerCase() !== 'false';
    if (!enabled) return experiences;
    try {
        var health = await fetch(RERANK_URL + '/health', { signal: AbortSignal.timeout(3000) });
        if (!health.ok) {
            console.warn('[rerank] 重排服务 ' + RERANK_URL + ' 健康检查返回 ' + health.status + ', 跳过候选重排');
            return experiences;
        }
    } catch (error) {
        console.warn('[rerank] 重排服务 ' + RERANK_URL + ' 不可用, 跳过候选重排: ' + error.message);
        return experiences;
    }
    var reranked = await Promise.all(experiences.map(async function(exp) {
        var products = parseJson(exp.candidate_products, []);
        var functions = parseJson(exp.candidate_functions, []);
        if (!products.length && !functions.length) return exp;
        var query = text([exp.position, exp.description].join(' '), 600);
        var result = {};
        if (products.length > 2) {
            try {
                var r = await fetch(RERANK_URL + '/rerank', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ query: query, candidates: products.map(function(item) { return item.name; }) }),
                    signal: AbortSignal.timeout(15000),
                });
                if (!r.ok) throw new Error('rerank http ' + r.status);
                var payload = await r.json();
                if (!Array.isArray(payload.scores) || payload.scores.length !== products.length) {
                    throw new Error('rerank 返回 scores 与候选数不匹配: scores=' + (payload.scores || []).length + ' candidates=' + products.length);
                }
                var order = products.map(function(item, index) { return { item: item, score: payload.scores[index] }; })
                    .sort(function(a, b) { return b.score - a.score; }).map(function(x) { return x.item; });
                result.candidate_products = JSON.stringify(order.slice(0, 3));
            } catch (error) {
                console.warn('[rerank] 产品候选重排失败, 保留原顺序 (position=' + (exp.position || '') + '): ' + error.message);
            }
        }
        if (functions.length > 2) {
            try {
                var r2 = await fetch(RERANK_URL + '/rerank', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ query: query, candidates: functions.map(function(item) { return item.name; }) }),
                    signal: AbortSignal.timeout(15000),
                });
                if (!r2.ok) throw new Error('rerank http ' + r2.status);
                var payload2 = await r2.json();
                if (!Array.isArray(payload2.scores) || payload2.scores.length !== functions.length) {
                    throw new Error('rerank 返回 scores 与候选数不匹配: scores=' + (payload2.scores || []).length + ' candidates=' + functions.length);
                }
                var keepIds = new Set(functions.filter(function(item) { return item.keep; })
                    .map(function(item) { return String(item.node_id); }));
                var order2 = functions.map(function(item, index) { return { item: item, score: payload2.scores[index] }; })
                    .sort(function(a, b) { return b.score - a.score; }).map(function(x) { return x.item; });
                var combined = [];
                order2.forEach(function(item) {
                    if (keepIds.has(String(item.node_id)) && !combined.some(function(x) { return String(x.node_id) === String(item.node_id); })) {
                        combined.push(item);
                    }
                });
                order2.forEach(function(item) {
                    if (!keepIds.has(String(item.node_id)) && combined.length < 3
                        && !combined.some(function(x) { return String(x.node_id) === String(item.node_id); })) {
                        combined.push(item);
                    }
                });
                result.candidate_functions = JSON.stringify(combined.slice(0, 3));
            } catch (error) {
                console.warn('[rerank] 职能候选重排失败, 保留原顺序 (position=' + (exp.position || '') + '): ' + error.message);
            }
        }
        return Object.assign({}, exp, result);
    }));
    return reranked;
}

async function scoreCareerProfileRequest(pool, input) {
    var config = input.jdScoringConfig || (input.projectId ? await readProjectScoringConfig(pool, input.projectId) : {});
    var profile = input.careerProfile || await readCareerProfile(pool, input.resumeId);
    if (!profile || profile.profile_version !== CAREER_PROFILE_VERSION) {
        throw new Error('未找到可评分的Career Profile');
    }
    var acceptedProductIds = new Set(((config.dimensions || {}).product || {}).acceptedNodeIds || []);
    var acceptedProducts = [];
    if (acceptedProductIds.size) {
        var [productRows] = await pool.query('SELECT id,name,aliases,category FROM product WHERE id IN (?)', [Array.from(acceptedProductIds)]);
        acceptedProducts = productRows;
    }
    var acceptedFunctionIds = new Set(((config.dimensions || {}).function || {}).acceptedNodeIds || []);
    var acceptedFunctions = [];
    if (acceptedFunctionIds.size) {
        var [functionRows] = await pool.query(
            'SELECT id, function_level1, function_level2, function_level3, CONCAT_WS("-",function_level1,function_level2,function_level3) name FROM product_function_knowledge WHERE id IN (?)',
            [Array.from(acceptedFunctionIds)],
        );
        acceptedFunctions = functionRows;
        var foundFunctionIds = new Set(functionRows.map(function(item) { return String(item.id); }));
        var legacyFunctionIds = Array.from(acceptedFunctionIds).filter(function(id) {
            return !foundFunctionIds.has(String(id));
        });
        if (legacyFunctionIds.length) {
            var [legacyRows] = await pool.query(
                'SELECT id,name,level,parent_id FROM function_info WHERE id IN (?)',
                [legacyFunctionIds],
            );
            acceptedFunctions = acceptedFunctions.concat(legacyRows.map(function(item) {
                return {
                    id: item.id,
                    name: item.name,
                    function_level1: item.level === 1 ? item.name : null,
                    function_level2: item.level === 2 ? item.name : null,
                    function_level3: item.level === 3 ? item.name : null,
                    parent_id: item.parent_id,
                };
            }));
        }
    }
    var kbContext = await buildKbContext(pool, config, acceptedProducts, acceptedFunctions);
        var experiences = prepareExperiences(profile, acceptedProducts, acceptedFunctions);
    if (!experiences.length) throw new Error('Career Profile没有工作经历');
    experiences = await rerankCandidates(experiences);
    var maps = await knowledgeMaps(pool, experiences);
    var facts = {
        highest_degree: profile.education && profile.education.highest_degree || '',
        majors: profile.education && profile.education.majors || [],
        universities: profile.education && profile.education.universities || [],
        total_work_years: Number((profile.career || {}).total_work_months || 0) / 12,
    };
    var key = jdKey(config);
    var version = profileVersion(profile);
    await ensureOnlineResultTables(pool);
    var resumeId = profile.resume_id || input.resumeId;
    var agent1CacheKey = AGENT1_PROFILE_KEY + ':' + crypto.createHash('sha256').update(JSON.stringify({
        products: ((config.dimensions || {}).product || {}).acceptedNodeIds || [],
        relatedProducts: ((config.dimensions || {}).product || {}).relatedNodeIds || [],
        functions: ((config.dimensions || {}).function || {}).acceptedNodeIds || [],
    })).digest('hex').slice(0, 32);
    var rawAgent1 = await readAgent1Cache(pool, agent1CacheKey, resumeId, version);
    var agent1Status = rawAgent1 ? 'cache' : 'live';
    var agent1Error = null;
    if (!rawAgent1) {
        try {
        var agent1Runner = typeof input.agent1Runner === 'function' ? input.agent1Runner : callAgent1;
            if (process.env.DEBUG_AGENT1_INPUT === 'true') {
                console.log('[debug-agent1] resume=' + resumeId + ' experiences=' + JSON.stringify(experiences.map(function(e) {
                    return { rank: e.experience_rank, funcs: JSON.parse(e.candidate_functions || '[]').map(function(x) { return x.name; }), prods: JSON.parse(e.candidate_products || '[]').map(function(x) { return x.name; }) };
                })));
            }
            rawAgent1 = await runAgent1Limited(function() { return agent1Runner(experiences, kbContext); });
        } catch (error) {
            agent1Status = 'degraded';
            agent1Error = error.message;
            rawAgent1 = { experiences: [], unknowns: ['Agent1调用失败：' + error.message] };
        }
    }
        var agent1 = normalizeProfile(rawAgent1, experiences, kbContext);
    agent1.status = agent1Status;
    if (agent1Error) agent1.error = agent1Error;
    applyIndustryEvidence(profile, agent1, kbContext);
    var hard = hardRequirements(profile, agent1, config);
    var candidateRankText = [profile.current_position].concat((profile.experiences || []).map(function(item) {
        return item.position || '';
    })).filter(Boolean).join(' ');
    var derivedRankMatch = input.rankMatch || rankMatch(candidateRankText, config.rankLevelText || config.title || '');
    var jobHop = evaluateJobHop(profile, config.jobHopRule);
    var scoringInput = {
        jdScoringConfig: config,
        kbContext: kbContext,
        careerProfile: { resume_id: profile.resume_id || String(input.resumeId || ''), experiences: agent1.experiences.map(function(item) { return Object.assign({ rank: item.experience_rank }, item); }) },
        hardRequirementResults: hard,
        directionYears: input.directionYears || { targetYears: Number((config.directionYears || {}).targetYears || 0), verifiedMonths: directionMonths(profile, agent1, config), status: 'calculated' },
        mustResult: input.mustResult || evaluateMust(profile, config.dedupedMust),
        targetCompanyBonus: input.targetCompanyBonus !== undefined
            ? input.targetCompanyBonus : targetCompanyBonus(profile, config),
        preferBonus: input.preferBonus !== undefined
            ? input.preferBonus : evaluatePrefer(profile, config.prefer),
        jobHopAdjustment: input.jobHopAdjustment !== undefined ? input.jobHopAdjustment : jobHop.adjustment,
        contactFlags: jobHop.contactFlags,
        rankMatch: derivedRankMatch,
        evidence: agent1.experiences.flatMap(function(item) { return (item.products || []).concat(item.functions || []).flatMap(function(match) { return match.evidence || []; }); }),
        unknowns: agent1.unknowns,
    };
    var softResult = scoreCareerProfile(scoringInput);
    var result = applyDeterministicRules(softResult, scoringInput);
    var persistenceStatus = 'saved';
    try {
        await writeOnlineResults(pool, key, agent1CacheKey, resumeId, version, agent1, hard, result);
    } catch (error) {
        persistenceStatus = 'failed';
        console.error('[career-profile-score] result persistence failed:', error.message);
    }
    return { resumeId: String(input.resumeId || profile.resume_id || ''), jdKey: key,
        careerProfileVersion: CAREER_PROFILE_VERSION, agent1ProfileVersion: AGENT1_PROFILE_KEY,
        scoringSource: 'dual-agent', rankingComparable: agent1Status !== 'degraded',
        agent1: agent1, hardRequirements: hard, kbContext: kbContext, agent2: result,
        persistenceStatus: persistenceStatus, requestId: crypto.randomUUID() };
}

function directionMonths(profile, reviewed, config) {
    var productIds = new Set((((config.dimensions || {}).product || {}).acceptedNodeIds || []).map(String));
    var functionIds = new Set((((config.dimensions || {}).function || {}).acceptedNodeIds || []).map(String));
    var intervals = (reviewed.experiences || []).filter(function(experience) {
        return (experience.products || []).some(function(item) { return item.status === 'exact_l2' && productIds.has(String(item.node_id)); })
            && (experience.functions || []).some(function(item) { return item.status === 'exact_l2' && functionIds.has(String(item.node_id)); });
    }).map(function(experience) {
        var source = (profile.experiences || []).find(function(item) {
            return Number(item.rank || item.experience_rank) === Number(experience.experience_rank);
        }) || {};
        return { start: new Date(source.start_time || source.start), end: new Date(source.end_time || source.end || Date.now()) };
    }).filter(function(interval) { return !Number.isNaN(interval.start.getTime()) && interval.end > interval.start; })
        .sort(function(a, b) { return a.start - b.start; });
    var merged = [];
    intervals.forEach(function(interval) {
        var previous = merged[merged.length - 1];
        if (previous && interval.start <= previous.end) previous.end = new Date(Math.max(previous.end, interval.end));
        else merged.push(interval);
    });
    return merged.reduce(function(total, interval) {
        return total + Math.max(1, Math.round((interval.end - interval.start) / (1000 * 60 * 60 * 24 * 30.4375)));
    }, 0);
}

function mustText(item) {
    return typeof item === 'string' ? item : String(item && (item.requirement || item.text || item.description) || '');
}

function evaluateMust(profile, must) {
    var items = (must || []).map(mustText).filter(Boolean);
    var evidence = (profile.experiences || []).map(function(experience) {
        return [experience.position].concat((experience.evidence || []).map(function(item) { return item.text || item; })).join(' ');
    });
    var satisfied = items.filter(function(item) {
        var terms = item.replace(/[0-9、.。:：()（）【】\[\] ]/g, ' ').split(/\s+/).filter(function(term) { return term.length >= 2; });
        return terms.length > 0 && evidence.some(function(value) {
            return terms.filter(function(term) { return value.includes(term); }).length >= Math.min(2, terms.length);
        });
    }).length;
    return { total: items.length, satisfied: satisfied };
}

function targetCompanyBonus(profile, config) {
    var target = String(config.targetCompany || '').trim();
    if (!target) return 0;
    var current = (profile.experiences || [])[0];
    if (current && String(current.company || '').includes(target)) return 4;
    return (profile.experiences || []).some(function(experience) { return String(experience.company || '').includes(target); }) ? 2 : 0;
}

function evaluatePrefer(profile, prefer) {
    var items = (prefer || []).map(mustText).filter(Boolean);
    if (!items.length) return 0;
    var evidence = (profile.experiences || []).map(function(experience) {
        return [experience.position].concat((experience.evidence || []).map(function(item) { return item.text || item; })).join(' ');
    }).join(' ');
    var satisfied = items.filter(function(item) { return evidence.includes(item); }).length;
    return satisfied === items.length ? 3 : (satisfied >= items.length / 2 ? 1 : 0);
}

module.exports = { scoreCareerProfileRequest, readCareerProfile, readProjectScoringConfig };
