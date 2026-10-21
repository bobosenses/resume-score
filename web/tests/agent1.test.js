'use strict';

const assert = require('node:assert');
const { describe, it } = require('node:test');
const { afterEach } = require('node:test');
const { callAgent1, normalizeProfile, parseJson, text } = require('../dual-agent/infrastructure/agent1');

const DESCRIPTION = '负责77GHz毫米波雷达结构设计，完成支架与外壳选型；同时负责整车散热方案设计与装配工艺验证，推动量产落地。';

function experience(overrides) {
    return Object.assign({
        rank: 1,
        description: DESCRIPTION,
        candidate_products: [{ node_id: 'p1', name: '毫米波雷达' }],
        candidate_functions: [{ node_id: 'f1', name: '机械结构设计' }],
    }, overrides);
}

describe('parseJson', function() {
    it('returns objects and arrays untouched', function() {
        const value = { a: 1 };
        assert.strictEqual(parseJson(value, null), value);
        const list = [1];
        assert.strictEqual(parseJson(list, null), list);
    });

    it('parses JSON strings', function() {
        assert.deepStrictEqual(parseJson('[{"node_id":"p1"}]', []), [{ node_id: 'p1' }]);
    });

    it('returns the fallback for unparseable strings', function() {
        assert.deepStrictEqual(parseJson('{oops', []), []);
        assert.deepStrictEqual(parseJson(undefined, 'fb'), 'fb');
    });

    it('returns null for null input because JSON.parse(null) succeeds', function() {
        // 调用方用 `parseJson(x, []) || []` 兼容这一情况
        assert.strictEqual(parseJson(null, []), null);
    });
});

describe('text', function() {
    it('collapses whitespace and trims', function() {
        assert.strictEqual(text('  a \n\t b  ', 100), 'a b');
    });

    it('truncates to the requested length', function() {
        assert.strictEqual(text('abcdef', 3), 'abc');
    });

    it('coerces empty values to an empty string', function() {
        assert.strictEqual(text(null, 10), '');
        assert.strictEqual(text(undefined, 10), '');
        assert.strictEqual(text(0, 10), '');
    });

    it('stringifies numbers', function() {
        assert.strictEqual(text(42, 10), '42');
    });
});

describe('normalizeProfile', function() {
    it('emits one entry per source experience keyed by rank', function() {
        const profile = normalizeProfile({ experiences: [] }, [experience({ rank: 1 }), experience({ rank: 2 })]);
        assert.deepStrictEqual(profile.experiences.map((item) => item.experience_rank), [1, 2]);
    });

    it('treats a non-object agent output as empty', function() {
        const profile = normalizeProfile('nonsense', [experience()]);
        assert.strictEqual(profile.experiences.length, 1);
        assert.strictEqual(profile.experiences[0].industry.status, 'unknown');
    });

    it('matches agent results by experience_rank or rank', function() {
        const byExperienceRank = normalizeProfile({
            experiences: [{ experience_rank: 2, industry: { status: 'exact', evidence: ['毫米波雷达'] } }],
        }, [experience({ rank: 1 }), experience({ rank: 2 })]);
        assert.strictEqual(byExperienceRank.experiences[1].industry.status, 'exact');
        const byRank = normalizeProfile({
            experiences: [{ rank: 1, industry: { status: 'exact', evidence: ['毫米波雷达'] } }],
        }, [experience({ rank: 1 })]);
        assert.strictEqual(byRank.experiences[0].industry.status, 'exact');
    });

    it('expands evidence anchors to the surrounding sentence', function() {
        const profile = normalizeProfile({
            experiences: [{ experience_rank: 1, products: [{ node_id: 'p1', status: 'exact_l2', evidence: ['散热方案'] }] }],
        }, [experience()]);
        assert.deepStrictEqual(profile.experiences[0].products[0].evidence,
            ['同时负责整车散热方案设计与装配工艺验证，推动量产落地']);
    });

    it('keeps the anchor when no sentence delimiter precedes it', function() {
        // 句首没有前置分隔符时，只能从锚点位置向后取，不足 20 字则退回锚点
        const profile = normalizeProfile({
            experiences: [{ experience_rank: 1, products: [{ node_id: 'p1', status: 'exact_l2', evidence: ['外壳选型'] }] }],
        }, [experience()]);
        assert.deepStrictEqual(profile.experiences[0].products[0].evidence, ['外壳选型']);
    });

    it('keeps the raw anchor when the sentence is too short or too long', function() {
        const profile = normalizeProfile({
            experiences: [{ experience_rank: 1, products: [{ node_id: 'p1', status: 'exact_l2', evidence: ['雷达'] }] }],
        }, [experience({ description: '做雷达。' })]);
        assert.deepStrictEqual(profile.experiences[0].products[0].evidence, ['雷达']);
    });

    it('drops evidence that is not present in the description', function() {
        const profile = normalizeProfile({
            experiences: [{ experience_rank: 1, products: [{ node_id: 'p1', status: 'exact_l2', evidence: ['激光雷达标定'] }] }],
        }, [experience()]);
        assert.strictEqual(profile.experiences[0].products[0].status, 'unknown');
        assert.deepStrictEqual(profile.experiences[0].products[0].evidence, []);
    });

    it('downgrades a status without evidence to unknown', function() {
        const profile = normalizeProfile({
            experiences: [{
                experience_rank: 1,
                industry: { status: 'exact', evidence: [] },
                level: { status: 'exact', evidence: [] },
                functions: [{ node_id: 'f1', status: 'exact_l2', evidence: [] }],
            }],
        }, [experience()]);
        assert.strictEqual(profile.experiences[0].industry.status, 'unknown');
        assert.strictEqual(profile.experiences[0].level.status, 'unknown');
        assert.strictEqual(profile.experiences[0].functions[0].status, 'unknown');
    });

    it('rejects statuses outside the allowed set', function() {
        const profile = normalizeProfile({
            experiences: [{
                experience_rank: 1,
                industry: { status: 'sibling_l2', evidence: ['毫米波雷达'] },
                products: [{ node_id: 'p1', status: 'excellent', evidence: ['毫米波雷达'] }],
            }],
        }, [experience()]);
        assert.strictEqual(profile.experiences[0].industry.status, 'unknown');
        assert.strictEqual(profile.experiences[0].products[0].status, 'unknown');
    });

    it('drops matches whose node_id is not a candidate', function() {
        const profile = normalizeProfile({
            experiences: [{ experience_rank: 1, products: [{ node_id: 'ghost', status: 'exact_l2', evidence: ['毫米波雷达'] }] }],
        }, [experience()]);
        assert.deepStrictEqual(profile.experiences[0].products, []);
    });

    it('accepts node ids contributed by the kb context', function() {
        const profile = normalizeProfile({
            experiences: [{ experience_rank: 1, products: [{ node_id: 'kb1', status: 'exact_l2', evidence: ['毫米波雷达'] }] }],
        }, [experience({ candidate_products: [] })], { products: [{ id: 'kb1' }], functions: [] });
        assert.strictEqual(profile.experiences[0].products[0].node_id, 'kb1');
    });

    it('grounds candidates in the description when the agent returns nothing', function() {
        const profile = normalizeProfile({ experiences: [{ experience_rank: 1 }] }, [experience({
            candidate_products: [{ node_id: 'p1', name: '毫米波雷达', evidence: ['毫米波雷达'] }],
            candidate_functions: [],
        })]);
        assert.strictEqual(profile.experiences[0].products[0].status, 'exact_l2');
        assert.ok(profile.experiences[0].products[0].evidence[0].includes('毫米波雷达'));
        assert.deepStrictEqual(profile.experiences[0].functions, []);
    });

    it('ignores candidates without evidence when grounding', function() {
        const profile = normalizeProfile({ experiences: [] }, [experience()]);
        assert.deepStrictEqual(profile.experiences[0].products, []);
    });

    it('accepts object-shaped candidate evidence', function() {
        const profile = normalizeProfile({ experiences: [] }, [experience({
            candidate_products: [{ node_id: 'p1', evidence: [{ text: '散热方案' }] }],
        })]);
        assert.strictEqual(profile.experiences[0].products.length, 1);
    });

    it('parses candidates stored as JSON strings', function() {
        const profile = normalizeProfile({
            experiences: [{ experience_rank: 1, products: [{ node_id: 'p1', status: 'exact_l2', evidence: ['散热方案'] }] }],
        }, [experience({ candidate_products: '[{"node_id":"p1","name":"毫米波雷达"}]' })]);
        assert.strictEqual(profile.experiences[0].products.length, 1);
    });

    it('caps matches at five and truncates reasons', function() {
        const candidates = Array.from({ length: 7 }, (_, index) => ({ node_id: 'p' + index, name: 'n' }));
        const matches = candidates.map((candidate) => ({
            node_id: candidate.node_id, status: 'exact_l2', evidence: ['散热方案'], reason: 'r'.repeat(400),
        }));
        const profile = normalizeProfile({ experiences: [{ experience_rank: 1, products: matches }] },
            [experience({ candidate_products: candidates })]);
        assert.strictEqual(profile.experiences[0].products.length, 5);
        assert.strictEqual(profile.experiences[0].products[0].reason.length, 300);
    });

    it('keeps at most two evidence anchors, each up to 30 chars', function() {
        const profile = normalizeProfile({
            experiences: [{ experience_rank: 1, products: [{ node_id: 'p1', status: 'exact_l2', evidence: ['散热方案', '装配工艺验证', '外壳选型'] }] }],
        }, [experience()]);
        assert.strictEqual(profile.experiences[0].products[0].evidence.length, 2);
    });

    it('normalises the unknowns list', function() {
        const profile = normalizeProfile({ experiences: [], unknowns: ['  学历  待核实 ', '', 'x'.repeat(50)] }, [experience()]);
        assert.deepStrictEqual(profile.unknowns, ['学历 待核实', 'x'.repeat(30)]);
    });

    it('returns an empty unknowns list when the agent omits it', function() {
        assert.deepStrictEqual(normalizeProfile({}, [experience()]).unknowns, []);
    });
});

describe('callAgent1', function() {
    const originalFetch = global.fetch;

    afterEach(function() {
        global.fetch = originalFetch;
    });

    function stubFetch(responses) {
        const calls = [];
        global.fetch = async function(url, options) {
            calls.push({ url: url, body: JSON.parse(options.body) });
            const next = responses.shift();
            return {
                ok: next.ok !== false,
                status: next.status || 200,
                json: async function() {
                    if (next.throws) throw new Error('bad json');
                    return next.payload;
                },
            };
        };
        return calls;
    }

    function llmReply(content) {
        return { payload: { choices: [{ message: { content: content } }] } };
    }

    it('calls the model once per experience and stamps the experience rank', async function() {
        const calls = stubFetch([
            llmReply('{"products":[{"node_id":"p1","status":"exact_l2","evidence":["77GHz毫米波雷达结构设计"]}]}'),
            llmReply('{"functions":[]}'),
        ]);
        const result = await callAgent1([
            { experience_rank: 1, company: 'A', position: '结构工程师', description: DESCRIPTION,
              candidate_products: '[{"node_id":"p1","name":"毫米波雷达","extra":1}]', candidate_functions: null },
            { experience_rank: 2, company: 'B', position: '工程师', description: '负责散热' },
        ], { products: [{ node_id: 'p1' }], functions: [], industries: [], allowedRelations: [] });

        assert.strictEqual(calls.length, 2);
        assert.deepStrictEqual(result.experiences.map(function(item) { return item.experience_rank; }), [1, 2]);
        assert.deepStrictEqual(result.unknowns, []);
    });

    it('sends deterministic non-thinking request parameters', async function() {
        const calls = stubFetch([llmReply('{}')]);
        await callAgent1([{ experience_rank: 1, description: DESCRIPTION }], null);
        const body = calls[0].body;
        assert.strictEqual(body.temperature, 0);
        assert.strictEqual(body.max_tokens, 600);
        assert.deepStrictEqual(body.response_format, { type: 'json_object' });
        assert.deepStrictEqual(body.chat_template_kwargs, { enable_thinking: false });
        assert.strictEqual(body.messages.length, 1);
    });

    it('forwards trimmed candidates and an empty kb context fallback', async function() {
        const calls = stubFetch([llmReply('{}')]);
        await callAgent1([{
            experience_rank: 1,
            company: 'c'.repeat(200),
            description: 'd'.repeat(2000),
            candidate_products: '[{"node_id":"p1","name":"毫米波雷达","extra":1}]',
        }], null);
        const sent = JSON.parse(calls[0].body.messages[0].content.split('正式知识库上下文：\n')[1]);
        assert.strictEqual(sent.company.length, 100);
        assert.strictEqual(sent.description.length, 1200);
        assert.deepStrictEqual(sent.candidates.products, [{ node_id: 'p1', name: '毫米波雷达' }]);
        assert.deepStrictEqual(sent.candidates.functions, []);
        assert.deepStrictEqual(sent.kbContext, { products: [], functions: [], industries: [], allowedRelations: [] });
    });

    it('strips think blocks and surrounding prose before parsing JSON', async function() {
        stubFetch([llmReply('<think>先分析</think>结果如下：\n```json\n{"products":[]}\n```')]);
        const result = await callAgent1([{ experience_rank: 3 }], null);
        assert.deepStrictEqual(result.experiences, [{ products: [], experience_rank: 3 }]);
    });

    it('skips a leading brace that does not open valid JSON', async function() {
        stubFetch([llmReply('{ not json } then {"products":[{"node_id":"p1"}]}')]);
        const result = await callAgent1([{ experience_rank: 1 }], null);
        assert.deepStrictEqual(result.experiences[0].products, [{ node_id: 'p1' }]);
    });

    it('handles quoted braces inside strings', async function() {
        stubFetch([llmReply('{"reason":"包含 { 和 \\" 字符"}')]);
        const result = await callAgent1([{ experience_rank: 1 }], null);
        assert.strictEqual(result.experiences[0].reason, '包含 { 和 " 字符');
    });

    it('rejects responses without any JSON object', async function() {
        stubFetch([llmReply('抱歉，无法判断')]);
        await assert.rejects(callAgent1([{ experience_rank: 1 }], null), /Agent1未返回合法JSON/);
    });

    it('reports the upstream error message on a failed request', async function() {
        stubFetch([{ ok: false, status: 500, payload: { error: { message: '模型过载' } } }]);
        await assert.rejects(callAgent1([{ experience_rank: 1 }], null), /模型过载/);
    });

    it('falls back to the HTTP status when the error body is unusable', async function() {
        stubFetch([{ ok: false, status: 503, throws: true }]);
        await assert.rejects(callAgent1([{ experience_rank: 1 }], null), /Agent1 HTTP 503/);
    });

    it('returns no experiences when there is nothing to score', async function() {
        stubFetch([]);
        assert.deepStrictEqual(await callAgent1([], null), { experiences: [], unknowns: [] });
    });
});
