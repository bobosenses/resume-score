'use strict';

const { createPool, workerConfig, knowledgeSnapshot, processResume } = require('../../resume_product_function_worker');
const { CAREER_PROFILE_VERSION } = require('../domain/profile-version');

function createLimiter(limit) {
    var active = 0;
    var queue = [];
    function drain() {
        while (active < limit && queue.length) {
            var item = queue.shift();
            active++;
            Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(function() {
                active--;
                drain();
            });
        }
    }
    return function(task) {
        return new Promise(function(resolve, reject) {
            queue.push({ task: task, resolve: resolve, reject: reject });
            drain();
        });
    };
}

function createCareerProfileGenerator(options) {
    options = options || {};
    var pool = options.pool || createPool();
    var getKnowledgeSnapshot = options.knowledgeSnapshot || knowledgeSnapshot;
    var runProcessResume = options.processResume || processResume;
    var config = Object.assign({}, options.config || workerConfig(), { dryRun: false });
    if (process.env.RPF_ALLOW_KNOWLEDGE_COUNT_MISMATCH === undefined) {
        config.allowKnowledgeCountMismatch = true;
    }
    var maxConcurrent = Math.max(1, Number(options.maxConcurrent || process.env.DUAL_AGENT_PROFILE_GENERATION_CONCURRENCY || 2));
    var runLimited = createLimiter(maxConcurrent);
    var inFlight = new Map();
    var snapshotPromise = null;
    var snapshotExpiresAt = 0;

    async function hasProfile(resumeId) {
        var [rows] = await pool.execute(
            'SELECT id, profile_json FROM resume_career_profile WHERE resume_id=? AND status IN (?,?) LIMIT 1',
            [String(resumeId), 'READY', 'CANDIDATE'],
        );
        if (!rows.length) return false;
        try {
            var profile = typeof rows[0].profile_json === 'string'
                ? JSON.parse(rows[0].profile_json) : rows[0].profile_json;
            return profile && profile.profile_version === CAREER_PROFILE_VERSION;
        } catch (_) {
            return false;
        }
    }

    async function snapshot() {
        if (!snapshotPromise || snapshotExpiresAt <= Date.now()) {
            snapshotPromise = getKnowledgeSnapshot(pool, config);
            snapshotExpiresAt = Date.now() + 300000;
            snapshotPromise.catch(function() { snapshotPromise = null; snapshotExpiresAt = 0; });
        }
        return snapshotPromise;
    }

    async function generate(resumeId) {
        if (await hasProfile(resumeId)) return { generated: false, existing: true };
        var result = await runProcessResume(pool, config, String(resumeId), await snapshot(), true);
        if (!await hasProfile(resumeId)) {
            throw new Error('Career Profile生成后仍不可用: resumeId=' + resumeId + ', reason=' + (result.reason || 'unknown'));
        }
        return { generated: true, result: result };
    }

    function ensure(resumeId) {
        var id = String(resumeId || '').trim();
        if (!id) return Promise.reject(new Error('resumeId不能为空'));
        var existing = inFlight.get(id);
        if (existing) return existing;
        var task = runLimited(function() { return generate(id); });
        inFlight.set(id, task);
        task.then(function() { inFlight.delete(id); }, function() { inFlight.delete(id); });
        return task;
    }

    return {
        ensure: ensure,
        inFlightSize: function() { return inFlight.size; },
        close: function() { return pool.end(); },
    };
}

module.exports = { createCareerProfileGenerator };
