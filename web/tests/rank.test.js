'use strict';

const assert = require('node:assert');
const { describe, it } = require('node:test');
const { rankLevel, rankMatch } = require('../dual-agent/domain/rank');

describe('rankLevel', function() {
    it('maps chinese titles to levels', function() {
        assert.strictEqual(rankLevel('总裁'), 10);
        assert.strictEqual(rankLevel('总经理'), 8);
        assert.strictEqual(rankLevel('高级总监'), 8);
        assert.strictEqual(rankLevel('总监'), 7);
        assert.strictEqual(rankLevel('高级经理'), 6);
        assert.strictEqual(rankLevel('经理'), 5);
        assert.strictEqual(rankLevel('专家'), 5);
        assert.strictEqual(rankLevel('主管'), 4);
        assert.strictEqual(rankLevel('资深工程师'), 4);
        assert.strictEqual(rankLevel('高级工程师'), 3);
        assert.strictEqual(rankLevel('工程师'), 2);
        assert.strictEqual(rankLevel('助理工程师'), 1);
        assert.strictEqual(rankLevel('初级工程师'), 1);
    });

    it('maps english titles case-insensitively', function() {
        assert.strictEqual(rankLevel('VP'), 9);
        assert.strictEqual(rankLevel('Director'), 7);
        assert.strictEqual(rankLevel('Senior Manager'), 6);
        assert.strictEqual(rankLevel('Staff Engineer'), 4);
        assert.strictEqual(rankLevel('SR ENGINEER'), 3);
        assert.strictEqual(rankLevel('Junior'), 1);
    });

    it('matches by substring, so a deputy title inherits its parent level', function() {
        // 当前实现从高到低做 includes 匹配："副总裁" 含 "总裁"、"副总监" 含 "总监"
        assert.strictEqual(rankLevel('副总裁'), 10);
        assert.strictEqual(rankLevel('Vice President'), 10);
        assert.strictEqual(rankLevel('副总监'), 7);
    });

    it('ignores whitespace, underscores and dashes', function() {
        assert.strictEqual(rankLevel(' team-lead '), 4);
        assert.strictEqual(rankLevel('team_lead'), 4);
        assert.strictEqual(rankLevel('senior   engineer'), 3);
    });

    it('prefers the more senior title when several terms appear', function() {
        assert.strictEqual(rankLevel('副总裁兼总监'), 10);
        assert.strictEqual(rankLevel('高级工程师/工程师'), 3);
    });

    it('returns 0 for empty or unknown titles', function() {
        assert.strictEqual(rankLevel(''), 0);
        assert.strictEqual(rankLevel(null), 0);
        assert.strictEqual(rankLevel(undefined), 0);
        assert.strictEqual(rankLevel('   '), 0);
        assert.strictEqual(rankLevel('实习生'), 0);
    });
});

describe('rankMatch', function() {
    it('returns unknown when either side is unrecognised', function() {
        assert.strictEqual(rankMatch('实习生', '总监'), 'unknown');
        assert.strictEqual(rankMatch('总监', ''), 'unknown');
        assert.strictEqual(rankMatch(null, null), 'unknown');
    });

    it('detects exact matches across languages', function() {
        assert.strictEqual(rankMatch('总监', 'Director'), 'exact');
    });

    it('detects one level above and below', function() {
        assert.strictEqual(rankMatch('高级经理', '经理'), 'one_level_above');
        assert.strictEqual(rankMatch('经理', '高级经理'), 'one_level_below');
    });

    it('detects two levels off in either direction', function() {
        assert.strictEqual(rankMatch('总监', '经理'), 'two_levels_off');
        assert.strictEqual(rankMatch('经理', '总监'), 'two_levels_off');
    });

    it('treats larger gaps as mismatch', function() {
        assert.strictEqual(rankMatch('总裁', '工程师'), 'mismatch');
        assert.strictEqual(rankMatch('工程师', '总裁'), 'mismatch');
    });
});
