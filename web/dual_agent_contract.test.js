'use strict';

const assert = require('assert');
const { evaluateJobHop } = require('./dual-agent/domain/job-hop');
const { buildKbContext } = require('./dual-agent/infrastructure/kb-context');

var hop = evaluateJobHop({ experiences: [
    { start_time: '2020-01-01', end_time: '2020-06-01' },
    { start_time: '2020-07-01', end_time: '2021-01-01' },
    { start_time: '2021-02-01', end_time: '2021-08-01' },
] }, { enabled: true, shortTenureMonths: 12, minShortTenureCount: 3, maxPenalty: -9 });
assert.strictEqual(hop.adjustment, -3);
assert.strictEqual(hop.shortTenureCount, 3);

(async function() {
    var context = await buildKbContext({
        query: async function(sql) {
            if (sql.includes('FROM industry')) return [[{ id: 'i1', name: '汽车', code: 'auto', description: '' }]];
            throw new Error('unexpected query: ' + sql);
        },
    }, {
        dimensions: {
            industry: { acceptedNodeIds: ['i1'] },
            product: { acceptedNodeIds: ['p1'] },
            function: { acceptedNodeIds: ['f1'] },
        },
    }, [{ id: 'p1', name: 'ADAS传感器' }], [{ id: 'f1', name: '机械结构设计' }]);
    assert.deepStrictEqual(context.industries.map(function(item) { return item.id; }), ['i1']);
    assert.strictEqual(context.products[0].id, 'p1');
    console.log('dual_agent_contract tests passed');
})().catch(function(error) {
    console.error(error);
    process.exitCode = 1;
});
