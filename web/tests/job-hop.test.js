'use strict';

const assert = require('node:assert');
const { describe, it } = require('node:test');
const { evaluateJobHop } = require('../dual-agent/domain/job-hop');

const RULE = { enabled: true, shortTenureMonths: 12, minShortTenureCount: 3, maxPenalty: -9 };

function stint(start, end) {
    return { start_time: start, end_time: end };
}

describe('evaluateJobHop', function() {
    it('is a no-op without a rule or when disabled', function() {
        const none = { adjustment: 0, shortTenureCount: 0, contactFlags: [] };
        assert.deepStrictEqual(evaluateJobHop({ experiences: [stint('2020-01-01', '2020-03-01')] }, null), none);
        assert.deepStrictEqual(evaluateJobHop({ experiences: [stint('2020-01-01', '2020-03-01')] }, { enabled: false }), none);
    });

    it('does not penalise fewer short stints than the threshold', function() {
        const result = evaluateJobHop({ experiences: [stint('2020-01-01', '2020-06-01'), stint('2020-07-01', '2021-01-01')] }, RULE);
        assert.strictEqual(result.shortTenureCount, 2);
        assert.strictEqual(result.adjustment, 0);
        assert.deepStrictEqual(result.contactFlags, []);
    });

    it('caps the penalty at three points and flags the count', function() {
        const result = evaluateJobHop({ experiences: [
            stint('2020-01-01', '2020-06-01'),
            stint('2020-07-01', '2021-01-01'),
            stint('2021-02-01', '2021-08-01'),
            stint('2021-09-01', '2022-01-01'),
        ] }, RULE);
        assert.strictEqual(result.shortTenureCount, 4);
        assert.strictEqual(result.adjustment, -3);
        assert.deepStrictEqual(result.contactFlags, ['jobHopRule:short-tenure-4']);
    });

    it('honours a smaller configured penalty', function() {
        const result = evaluateJobHop({ experiences: [
            stint('2020-01-01', '2020-06-01'), stint('2020-07-01', '2021-01-01'), stint('2021-02-01', '2021-08-01'),
        ] }, Object.assign({}, RULE, { maxPenalty: -1 }));
        assert.strictEqual(result.adjustment, -1);
    });

    it('applies defaults for missing rule thresholds', function() {
        const result = evaluateJobHop({ experiences: [
            stint('2020-01-01', '2020-06-01'), stint('2020-07-01', '2021-01-01'), stint('2021-02-01', '2021-08-01'),
        ] }, { enabled: true });
        assert.strictEqual(result.adjustment, -3);
    });

    it('ignores ongoing roles and roles without a start date', function() {
        const result = evaluateJobHop({ experiences: [
            { start_time: '2024-01-01' },
            { end_time: '2024-06-01' },
            stint('2024-02-01', '2024-04-01'),
        ] }, Object.assign({}, RULE, { minShortTenureCount: 1 }));
        assert.strictEqual(result.shortTenureCount, 1);
    });

    it('accepts the short start/end field aliases', function() {
        const result = evaluateJobHop({ experiences: [{ start: '2024-01-01', end: '2024-04-01' }] },
            Object.assign({}, RULE, { minShortTenureCount: 1 }));
        assert.strictEqual(result.shortTenureCount, 1);
    });

    it('does not count tenures at or above the threshold', function() {
        const result = evaluateJobHop({ experiences: [stint('2020-01-01', '2021-01-01')] },
            Object.assign({}, RULE, { minShortTenureCount: 1 }));
        assert.strictEqual(result.shortTenureCount, 0);
    });

    it('treats unparseable or reversed dates as zero months, which counts as short', function() {
        // months() 对非法/倒挂日期返回 0，因此这些经历会被算作短期任职
        const result = evaluateJobHop({ experiences: [
            stint('not-a-date', '2021-01-01'),
            stint('2021-06-01', '2020-01-01'),
        ] }, Object.assign({}, RULE, { minShortTenureCount: 1 }));
        assert.strictEqual(result.shortTenureCount, 2);
        assert.strictEqual(result.adjustment, -3);
    });

    it('handles a profile with no experiences', function() {
        assert.strictEqual(evaluateJobHop({}, RULE).shortTenureCount, 0);
    });
});
