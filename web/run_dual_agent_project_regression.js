'use strict';

const mysql = require('mysql2/promise');
const { processResume, createPool, workerConfig, knowledgeSnapshot } = require('./resume_product_function_worker');
const { CAREER_PROFILE_VERSION } = require('./dual-agent/domain/profile-version');

const PROJECT_IDS = process.argv.slice(2);
const SAMPLE_SIZE = Math.max(1, Number(process.env.DUAL_AGENT_REGRESSION_SAMPLE_SIZE || 20));

async function ensureProfiles(pool, config, snapshot, cases) {
    var unique = [...new Set(cases.map(function(item) { return item.resume_id; }))];
    var failures = [];
    for (var resumeId of unique) {
        var [profiles] = await pool.execute(
            'SELECT id FROM resume_career_profile WHERE resume_id=? AND profile_version=? LIMIT 1',
            [resumeId, CAREER_PROFILE_VERSION],
        );
        if (profiles.length) continue;
        if (!snapshot) {
            failures.push({ resume_id: resumeId, error: '知识库快照不可用，无法生成Career Profile' });
            continue;
        }
        try {
            var result = await processResume(pool, config, resumeId, snapshot, true);
            var [after] = await pool.execute(
                'SELECT id FROM resume_career_profile WHERE resume_id=? AND profile_version=? LIMIT 1',
                [resumeId, CAREER_PROFILE_VERSION],
            );
            if (!after.length) failures.push({ resume_id: resumeId, error: result.reason || 'Career Profile未生成' });
        } catch (error) {
            failures.push({ resume_id: resumeId, error: error.message });
        }
    }
    return { unique: unique.length, failures: failures };
}

async function scoreOne(item) {
    var started = Date.now();
    try {
        var response = await fetch('http://127.0.0.1:3000/api/score-career-profile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId: item.project_id, resumeId: item.resume_id }),
        });
        var payload = await response.json();
        if (!response.ok) return Object.assign({}, item, { error: payload.error || 'HTTP ' + response.status, elapsed_ms: Date.now() - started });
        var result = payload.result;
        return Object.assign({}, item, {
            new_score: result.agent2.finalScore,
            agent1: result.agent1.status,
            hard_gate: result.agent2.gate.hardGate,
            direction_gate: result.agent2.gate.directionGate,
            product: result.agent2.directionMatch.product,
            function: result.agent2.directionMatch.function,
            scoring_source: result.scoringSource,
            ranking_comparable: result.rankingComparable,
            elapsed_ms: Date.now() - started,
        });
    } catch (error) {
        return Object.assign({}, item, { error: error.message, elapsed_ms: Date.now() - started });
    }
}

async function main() {
    if (!PROJECT_IDS.length) throw new Error('用法：node run_dual_agent_project_regression.js <projectId>...');
    var pool = createPool();
    var snapshot = null;
    try {
        snapshot = await knowledgeSnapshot(pool, Object.assign(workerConfig(), { allowKnowledgeCountMismatch: true }));
    } catch (error) {
        console.warn('知识库快照不可用，继续使用已有Career Profile回放: ' + error.message);
    }
    var cases = [];
    for (var projectId of PROJECT_IDS) {
        var [rows] = await pool.execute(
            `SELECT m.project_id,m.resume_id,m.match_score,m.status
               FROM project_match_result m FORCE INDEX (idx_project_match_score)
               JOIN resume r ON r.id=m.resume_id AND r.merged_status=0
              WHERE m.project_id=? AND m.match_score IS NOT NULL
              ORDER BY m.match_score DESC,m.update_time DESC LIMIT ${SAMPLE_SIZE}`,
            [projectId],
        );
        var [projectRows] = await pool.execute('SELECT id FROM project WHERE id=? LIMIT 1', [projectId]);
        if (!projectRows.length) throw new Error('项目不存在: ' + projectId);
        cases = cases.concat(rows);
    }
    var profileSummary = await ensureProfiles(pool, workerConfig(), snapshot, cases);
    var output = new Array(cases.length);
    var next = 0;
    async function worker() {
        while (true) {
            var index = next++;
            if (index >= cases.length) return;
            output[index] = await scoreOne(cases[index]);
            console.log(JSON.stringify({ index: index + 1, project: output[index].project_id, resume: output[index].resume_id, old: output[index].match_score, new: output[index].new_score, agent1: output[index].agent1, error: output[index].error || null, ms: output[index].elapsed_ms }));
        }
    }
    await Promise.all([worker(), worker()]);
    var scored = output.filter(function(item) { return item.new_score !== undefined; });
    var summary = {
        projects: PROJECT_IDS,
        sample_size_per_project: SAMPLE_SIZE,
        cases: output.length,
        profile_summary: profileSummary,
        scored: scored.length,
        failed: output.length - scored.length,
        agent1: scored.reduce(function(result, item) { result[item.agent1] = (result[item.agent1] || 0) + 1; return result; }, {}),
        scores: scored.reduce(function(result, item) { result[item.new_score] = (result[item.new_score] || 0) + 1; return result; }, {}),
        hard_gate: scored.reduce(function(result, item) { result[item.hard_gate] = (result[item.hard_gate] || 0) + 1; return result; }, {}),
        direction_gate: scored.reduce(function(result, item) { result[item.direction_gate] = (result[item.direction_gate] || 0) + 1; return result; }, {}),
        average_elapsed_ms: scored.length ? Math.round(scored.reduce(function(total, item) { return total + item.elapsed_ms; }, 0) / scored.length) : 0,
        results: output,
    };
    console.log('FINAL_REPORT ' + JSON.stringify(summary));
    await pool.end();
}

main().catch(function(error) { console.error(error.stack || error.message); process.exitCode = 1; });
