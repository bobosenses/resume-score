'use strict';

const assert = require('node:assert');
const { describe, it } = require('node:test');
const { buildKbContext, ids } = require('../dual-agent/infrastructure/kb-context');

function poolReturning(rows) {
    return { query: async function() { return [rows]; } };
}

const failingPool = { query: async function(sql) { throw new Error('unexpected query: ' + sql); } };

describe('ids', function() {
    it('stringifies array entries and drops empty strings', function() {
        assert.deepStrictEqual(ids([1, '2', '']), ['1', '2']);
    });

    it('stringifies null array entries instead of dropping them', function() {
        // String(null) 非空，仍会通过 filter，调用方需保证数组内没有空洞
        assert.deepStrictEqual(ids([null, 'a']), ['null', 'a']);
    });

    it('parses a JSON array string', function() {
        assert.deepStrictEqual(ids('["a","b"]'), ['a', 'b']);
    });

    it('splits delimited strings on ascii and fullwidth separators', function() {
        assert.deepStrictEqual(ids('a, b;c，d；e f'), ['a', 'b', 'c', 'd', 'e', 'f']);
    });

    it('falls back to splitting when the JSON is not an array', function() {
        assert.deepStrictEqual(ids('{"a":1}'), ['{"a":1}']);
    });

    it('returns an empty list for empty input', function() {
        assert.deepStrictEqual(ids(null), []);
        assert.deepStrictEqual(ids(undefined), []);
        assert.deepStrictEqual(ids(''), []);
        assert.deepStrictEqual(ids(0), []);
    });
});

describe('buildKbContext', function() {
    it('skips the industry query when no industry ids are configured', async function() {
        const context = await buildKbContext(failingPool, { dimensions: {} }, [], []);
        assert.deepStrictEqual(context, { products: [], functions: [], industries: [], allowedRelations: [] });
    });

    it('maps product and function parents', async function() {
        const context = await buildKbContext(failingPool, {
            dimensions: { product: { acceptedNodeIds: ['p1'] }, function: { acceptedNodeIds: ['f1'] } },
        }, [{ id: 'p1', name: '毫米波雷达', category: '传感器' }], [{ id: 'f1', name: '结构设计', function_level1: '研发' }]);
        assert.deepStrictEqual(context.products, [{ id: 'p1', name: '毫米波雷达', parent: '传感器' }]);
        assert.deepStrictEqual(context.functions, [{ id: 'f1', name: '结构设计', parent: '研发' }]);
    });

    it('defaults a missing parent to null', async function() {
        const context = await buildKbContext(failingPool, { dimensions: {} }, [{ id: 'p1', name: 'x' }], [{ id: 'f1', name: 'y' }]);
        assert.strictEqual(context.products[0].parent, null);
        assert.strictEqual(context.functions[0].parent, null);
    });

    it('rejects industry ids missing from the knowledge base', async function() {
        await assert.rejects(
            buildKbContext(poolReturning([{ id: 'i1', name: '汽车' }]), {
                dimensions: { industry: { acceptedNodeIds: ['i1', 'i2'] } },
            }, [], []),
            /kbContext缺少正式行业节点: i2/,
        );
    });

    it('rejects product or function ids missing from the accepted nodes', async function() {
        await assert.rejects(
            buildKbContext(failingPool, {
                dimensions: { product: { acceptedNodeIds: ['p1'] }, function: { acceptedNodeIds: ['f1'] } },
            }, [], []),
            /products=p1 functions=f1/,
        );
    });

    it('keeps allowed relations between known nodes', async function() {
        const context = await buildKbContext(failingPool, {
            dimensions: { product: { acceptedNodeIds: ['p1'] }, function: { acceptedNodeIds: ['f1'] } },
            allowedRelations: [{ from: 'p1', to: 'f1', type: 'allowed_adjacent' }],
        }, [{ id: 'p1', name: 'x' }], [{ id: 'f1', name: 'y' }]);
        assert.strictEqual(context.allowedRelations.length, 1);
    });

    it('rejects relations pointing at unknown nodes or unknown types', async function() {
        const config = (relation) => ({
            dimensions: { product: { acceptedNodeIds: ['p1'] } },
            allowedRelations: [relation],
        });
        const products = [{ id: 'p1', name: 'x' }];
        await assert.rejects(buildKbContext(failingPool, config({ from: 'p1', to: 'ghost', type: 'parent_only' }), products, []), /kbContext包含无效关系/);
        await assert.rejects(buildKbContext(failingPool, config({ from: 'p1', to: 'p1', type: 'unsupported' }), products, []), /kbContext包含无效关系/);
        await assert.rejects(buildKbContext(failingPool, config(null), products, []), /kbContext包含无效关系/);
    });

    it('ignores a non-array allowedRelations config', async function() {
        const context = await buildKbContext(failingPool, { dimensions: {}, allowedRelations: 'nope' }, [], []);
        assert.deepStrictEqual(context.allowedRelations, []);
    });
});
