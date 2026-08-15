'use strict';

const mysql = require('mysql2/promise');
const JD_CONFIG = require('../../../config/jd_ai_product_manager_v1.json');

const MODEL = process.env.LLM_MODEL || '/root/vLLM/models/Qwen3-8B-AWQ';
const LLM_URL = process.env.LLM_URL || 'http://127.0.0.1:8003/v1/chat/completions';
const VALID_PRODUCT_STATUS = new Set(['exact_l2', 'parent_only', 'sibling_l2', 'mismatch', 'unknown']);
const VALID_FUNCTION_STATUS = VALID_PRODUCT_STATUS;

function parseJson(value, fallback) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(value); } catch (_) { return fallback; }
}

function text(value, max) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanEvidence(values) {
    return Array.isArray(values) ? values.map(function(value) { return text(value, 30); }).filter(Boolean).slice(0, 2) : [];
}

function profileEvidence(item) {
    return cleanEvidence((item && item.evidence || []).map(function(value) {
        return value && typeof value === 'object' ? value.text : value;
    }));
}

function normalizeMatches(values, validStatuses, allowedIds, expander) {
    return Array.isArray(values) ? values.map(function(item) {
        item = item && typeof item === 'object' ? item : {};
        var rawEvidence = cleanEvidence(item.evidence);
        var evidence = expander ? expander(rawEvidence) : rawEvidence;
        var status = validStatuses.has(item.status) ? item.status : 'unknown';
        if (status !== 'unknown' && !evidence.length) status = 'unknown';
        return {
            node_id: text(item.node_id, 64) || null,
            status: status,
            evidence: evidence,
            reason: text(item.reason, 300),
        };
    }).filter(function(item) {
        return item.node_id && (!allowedIds || allowedIds.has(item.node_id));
    }).slice(0, 5) : [];
}

function normalizeProfile(value, experiences, kbContext) {
    value = value && typeof value === 'object' ? value : {};
    var source = new Map((experiences || []).map(function(item) { return [item.rank, item]; }));
    var results = Array.isArray(value.experiences) ? value.experiences : [];
    function expandEvidence(anchors, description) {
        var full = description || '';
        return (anchors || []).map(function(anchor) {
            var index = full.indexOf(anchor);
            if (index < 0) return null;
            var sentenceStart = index;
            for (var i = index - 1; i >= 0; i--) {
                if (/[。；;\n]/.test(full[i])) { sentenceStart = i + 1; break; }
            }
            var sentenceEnd = full.length;
            for (var j = index + anchor.length; j < full.length; j++) {
                if (/[。；;\n]/.test(full[j])) { sentenceEnd = j; break; }
            }
            var sentence = full.slice(sentenceStart, sentenceEnd).trim();
            return sentence.length > 20 && sentence.length <= 200 ? sentence : anchor;
        }).filter(Boolean);
    }
    return {
        experiences: experiences.map(function(experience) {
            var found = results.find(function(item) { return Number(item.experience_rank || item.rank) === experience.rank; }) || {};
            var productIds = new Set((parseJson(experience.candidate_products, []) || [])
                .map(function(item) { return String(item.node_id || ''); }));
            var functionIds = new Set((parseJson(experience.candidate_functions, []) || [])
                .map(function(item) { return String(item.node_id || ''); }));
            (kbContext && kbContext.products || []).forEach(function(item) { productIds.add(String(item.id)); });
            (kbContext && kbContext.functions || []).forEach(function(item) { functionIds.add(String(item.id)); });
            var description = experience.description || '';
            function groundedCandidates(items, sourceDescription) {
                return (items || []).filter(function(item) {
                    return item && item.node_id && profileEvidence(item).length;
                }).map(function(item) {
                    return {
                        node_id: item.node_id,
                        status: 'exact_l2',
                        evidence: [sourceDescription || profileEvidence(item)[0]],
                        reason: '',
                    };
                });
            }
            var productMatches = Array.isArray(found.products) && found.products.length
                ? found.products : groundedCandidates(parseJson(experience.candidate_products, []), description);
            var functionMatches = Array.isArray(found.functions) && found.functions.length
                ? found.functions : groundedCandidates(parseJson(experience.candidate_functions, []), description);
            function groundedStatus(candidate, allowed) {
                var evidence = expandEvidence(candidate && candidate.evidence, description);
                var status = allowed.includes(candidate && candidate.status) ? candidate.status : 'unknown';
                if (status !== 'unknown' && !evidence.length) status = 'unknown';
                return { status: status, evidence: evidence, reason: '' };
            }
            return {
                experience_rank: experience.rank,
                industry: groundedStatus(found.industry,
                    ['exact', 'allowed_adjacent', 'parent_only', 'mismatch', 'unknown']),
                products: normalizeMatches(productMatches, VALID_PRODUCT_STATUS, productIds,
                    function(anchors) { return expandEvidence(anchors, description); }),
                functions: normalizeMatches(functionMatches, VALID_FUNCTION_STATUS, functionIds,
                    function(anchors) { return expandEvidence(anchors, description); }),
                level: groundedStatus(found.level, ['exact', 'parent_only', 'mismatch', 'unknown']),
            };
        }),
        unknowns: cleanEvidence(value.unknowns),
    };
}

function extractJson(content) {
    var value = String(content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    for (var start = value.indexOf('{'); start >= 0; start = value.indexOf('{', start + 1)) {
        var depth = 0;
        var quoted = false;
        var escaped = false;
        for (var index = start; index < value.length; index++) {
            var character = value[index];
            if (quoted) {
                if (escaped) escaped = false;
                else if (character === '\\') escaped = true;
                else if (character === '"') quoted = false;
                continue;
            }
            if (character === '"') quoted = true;
            else if (character === '{') depth++;
            else if (character === '}' && --depth === 0) {
                try { return JSON.parse(value.slice(start, index + 1)); } catch (_) { break; }
            }
        }
    }
    throw new Error('Agent1未返回合法JSON');
}

async function callAgent1(experiences, kbContext) {
    var input = experiences.map(function(experience) {
        var candidates = {
            products: (parseJson(experience.candidate_products, []) || []).map(function(item) {
                return { node_id: item.node_id, name: item.name };
            }),
            functions: (parseJson(experience.candidate_functions, []) || []).map(function(item) {
                return { node_id: item.node_id, name: item.name };
            }),
        };
        return {
            experience_rank: experience.experience_rank,
            company: text(experience.company, 100),
            position: text(experience.position, 100),
            start_time: experience.start_time,
            end_time: experience.end_time,
            description: text(experience.description, 1200),
            candidates: candidates,
            kbContext: kbContext || { products: [], functions: [], industries: [], allowedRelations: [] },
        };
    });
    var perExpPrompt = `判断这一段工作经历的候选产品和候选职能匹配。只能从输入候选node_id中选择，不能创建新节点。\n` +
        `exact_l2判定：候选职能/产品与经历的核心职责或核心对象匹配即算exact_l2，候选人职责涉及该职能即命中，混合职责不降低匹配度；必须有具体工作内容或产出作为证据，仅笼统提及不算。\n` +
        `状态只能是exact_l2、parent_only、sibling_l2、mismatch、unknown。没有充分证据使用unknown。\n` +
        `evidence必须从原文逐字截取锚点短语，每条不超过20字，最多2条。reason一律输出空字符串""。\n` +
        `产品和职能各自最多输出2条命中。\n` +
        `行业和级别只能基于当前经历原文；没有正式行业节点或级别证据时输出unknown。只输出JSON，不输出Markdown。格式：{"experience_rank":1,"industry":{"status":"unknown","evidence":[],"reason":""},"products":[{"node_id":"候选node_id","status":"exact_l2","evidence":["锚点"],"reason":""}],"functions":[],"level":{"status":"unknown","evidence":[],"reason":""}}\n` +
        `正确示例：经历"负责77GHz毫米波雷达结构设计，同时负责散热和装配"命中候选"毫米波雷达"时输出{"node_id":"该候选id","status":"exact_l2","evidence":["77GHz毫米波雷达结构设计"],"reason":""}；经历"负责传感器结构设计"命中候选"机械结构设计"时同样输出exact_l2。\n`;

    async function callOne(exp) {
        var prompt = perExpPrompt + `\n经历、候选和正式知识库上下文：\n` + JSON.stringify(exp);
        var response = await fetch(LLM_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: MODEL,
                temperature: 0,
                max_tokens: 600,
                response_format: { type: 'json_object' },
                chat_template_kwargs: { enable_thinking: false },
                messages: [{ role: 'user', content: prompt }],
            }),
            signal: AbortSignal.timeout(180000),
        });
        var payload = await response.json().catch(function() { return {}; });
        if (!response.ok) throw new Error(payload.error && payload.error.message || 'Agent1 HTTP ' + response.status);
        var content = payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content;
        var parsed = extractJson(content);
        if (!parsed || typeof parsed !== 'object') return null;
        parsed.experience_rank = exp.experience_rank;
        return parsed;
    }

    var results = [];
    for (var index = 0; index < input.length; index++) {
        results.push(await callOne(input[index]));
    }
    return {
        experiences: results.filter(Boolean),
        unknowns: [],
    };
}

async function main() {
    var limitArg = process.argv.find(function(value) { return value.startsWith('--limit='); });
    var limit = Math.max(1, Math.min(200, Number(limitArg ? limitArg.slice('--limit='.length) : 10)));
    var connection = await mysql.createConnection({
        host: process.env.MYSQL_HOST,
        port: Number(process.env.MYSQL_PORT || 3306),
        user: process.env.MYSQL_USER,
        password: process.env.MYSQL_PASSWORD,
        database: process.env.MYSQL_DATABASE,
        charset: 'utf8mb4',
    });
    try {
        var [productRows] = await connection.query('SELECT id, description, aliases FROM product');
        var [functionRows] = await connection.query('SELECT id, description, keywords FROM product_function_knowledge');
        var productsById = new Map(productRows.map(function(row) { return [String(row.id), row]; }));
        var functionsById = new Map(functionRows.map(function(row) { return [String(row.id), row]; }));
        var [sets] = await connection.query(`SELECT id, resume_id
                                               FROM resume_career_profile_gold_set
                                              WHERE status='PENDING' ORDER BY create_time LIMIT ${limit}`);
        var processed = 0;
        for (var set of sets) {
            var [resumeRows] = await connection.execute(
                'SELECT highest_degree, major_list, university_list, total_work_years FROM resume WHERE id=?',
                [set.resume_id],
            );
            var resumeFacts = resumeRows[0] || {};
            var [experiences] = await connection.execute(
                `SELECT experience_rank, company, position, start_time, end_time, description,
                        candidate_products, candidate_functions
                   FROM resume_career_profile_gold_experience
                  WHERE gold_set_id=? ORDER BY experience_rank`,
                [set.id],
            );
            experiences = experiences.map(function(experience) {
                return { ...experience, rank: experience.experience_rank };
            });
            try {
                var facts = {
                    highest_degree: text(resumeFacts.highest_degree, 100),
                    majors: parseJson(resumeFacts.major_list, []),
                    universities: parseJson(resumeFacts.university_list, []),
                    total_work_years: Number(resumeFacts.total_work_years || 0),
                };
                var raw = await callAgent1(experiences);
                var normalized = normalizeProfile(raw, experiences);
                await connection.beginTransaction();
                for (var item of normalized.experiences) {
                    await connection.execute(
                        `UPDATE resume_career_profile_gold_experience
                            SET review_industry=?, review_products=?, review_functions=?, review_level=?,
                                reviewed_by='agent1-qwen3-8b', reviewed_at=NOW()
                          WHERE gold_set_id=? AND experience_rank=?`,
                        [JSON.stringify(item.industry), JSON.stringify(item.products), JSON.stringify(item.functions),
                         JSON.stringify(item.level), set.id, item.experience_rank],
                    );
                }
                await connection.execute(
                    `UPDATE resume_career_profile_gold_set
                        SET status='AGENT1_REVIEWED', reviewed_by='agent1-qwen3-8b', reviewed_at=NOW(),
                            review_notes=? WHERE id=?`,
                    [JSON.stringify({ unknowns: normalized.unknowns }), set.id],
                );
                await connection.commit();
                processed++;
                console.log('[agent1] processed=' + processed + '/' + sets.length + ' resume_id=' + set.resume_id);
            } catch (error) {
                await connection.rollback().catch(function() {});
                console.error('[agent1] failed resume_id=' + set.resume_id + ' error=' + error.message);
            }
        }
        console.log(JSON.stringify({ selected: sets.length, processed: processed }));
    } finally {
        await connection.end();
    }
}

if (require.main === module) {
    main().catch(function(error) { console.error(error.message); process.exitCode = 1; });
}

module.exports = { callAgent1, normalizeProfile, parseJson, text };
