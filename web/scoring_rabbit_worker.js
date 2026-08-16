const fs = require('fs');
const path = require('path');
const amqp = require('amqplib');
const mysql = require('mysql2/promise');

const ROOT_DIR = path.join(__dirname, '..');
const TOPOLOGY = {
    exchange: 'scoring.exchange',
    requestQueue: 'scoring.request',
    priorityQueue: 'scoring.request.priority',
    monitorQueue: 'scoring.monitor',
    resultQueue: 'scoring.result',
    retryQueue: 'scoring.retry',
    deadQueue: 'scoring.dlq',
    deadExchange: 'scoring.dlx',
};

function loadEnvFile(filePath) {
    if (!fs.existsSync(filePath)) return;
    fs.readFileSync(filePath, 'utf8').split(/\r?\n/).forEach(function(line) {
        var match = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
        if (!match || process.env[match[1]] !== undefined) return;
        var value = match[2].trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        process.env[match[1]] = value;
    });
}

loadEnvFile(path.join(ROOT_DIR, '.env.local'));
loadEnvFile(path.join(ROOT_DIR, '.env.rabbitmq.company.local'));

function createMysqlTracker() {
    var pool = mysql.createPool({
        host: process.env.MYSQL_HOST,
        port: Number(process.env.MYSQL_PORT || 3306),
        user: process.env.MYSQL_USER,
        password: process.env.MYSQL_PASSWORD,
        database: process.env.MYSQL_DATABASE,
        connectionLimit: 4,
        charset: 'utf8mb4',
    });
    async function getDualAgentCanaryMode(projectId) {
        const [rows] = await pool.execute(
            'SELECT mode FROM dual_agent_canary_project WHERE project_id=? AND enabled=1 LIMIT 1',
            [projectId],
        );
        return rows.length ? String(rows[0].mode || 'off').toLowerCase() : 'off';
    }
    async function upsert(request, status) {
        await pool.execute(
            `INSERT INTO scoring_queue_task (
               job_id, match_result_id, project_id, resume_id, status, attempt,
               queued_at, consumed_at, finished_at, create_time, update_time
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NOW(), NOW())
             ON DUPLICATE KEY UPDATE status=VALUES(status), attempt=VALUES(attempt),
               consumed_at=COALESCE(VALUES(consumed_at), consumed_at), update_time=NOW()`,
            [request.jobId, request.matchResultId, request.projectId, request.resumeId, status, request.attempt,
             new Date(request.createdAt), status === 'PROCESSING' ? new Date() : null],
        );
    }
    return {
        isProjectScoringEnabled: async function(projectId) {
            const [rows] = await pool.execute(
                'SELECT match_status FROM project WHERE id=? LIMIT 1',
                [projectId],
            );
            return rows.length > 0 && rows[0].match_status === 'start';
        },
        getDualAgentCanaryMode: getDualAgentCanaryMode,
        processing: function(request) { return upsert(request, 'PROCESSING'); },
        queued: function(request) {
            return pool.execute(
                `INSERT INTO scoring_queue_task (
                   job_id, match_result_id, project_id, resume_id, status, attempt,
                   queued_at, create_time, update_time
                 ) VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, NOW(), NOW())
                 ON DUPLICATE KEY UPDATE status=IF(status IN ('PROCESSING','COMPLETED','FAILED','CANCELLED'), status, 'QUEUED'),
                   attempt=GREATEST(attempt, VALUES(attempt)), queued_at=COALESCE(queued_at, VALUES(queued_at)), update_time=NOW()`,
                [request.jobId, request.matchResultId, request.projectId, request.resumeId,
                 request.attempt, new Date(request.createdAt)],
            );
        },
        finished: function(request, status) {
            return pool.execute(
                `UPDATE scoring_queue_task SET status=?, finished_at=NOW(), update_time=NOW()
                  WHERE job_id=?`,
                [status, request.jobId],
            );
        },
        close: function() { return pool.end(); },
    };
}

function requiredString(value, field, maxLength) {
    var text = String(value === undefined || value === null ? '' : value).trim();
    if (!text || text.length > maxLength) throw new Error(field + '无效');
    return text;
}

function validateRequest(value) {
    var request = value && typeof value === 'object' ? value : {};
    var payload = request.payload && typeof request.payload === 'object' ? request.payload : {};
    return {
        jobId: requiredString(request.jobId, 'jobId', 128),
        matchResultId: requiredString(request.matchResultId, 'matchResultId', 128),
        projectId: requiredString(request.projectId, 'projectId', 128),
        resumeId: requiredString(request.resumeId, 'resumeId', 128),
        attempt: Math.max(0, Number(request.attempt) || 0),
        createdAt: requiredString(request.createdAt, 'createdAt', 80),
        fallbackPrompt: String(request.fallbackPrompt || ''),
        fallbackAppId: String(request.fallbackAppId || ''),
        payload: {
            jdText: requiredString(payload.jdText, 'payload.jdText', 200000),
            resumeText: requiredString(payload.resumeText, 'payload.resumeText', 1000000),
            projectId: requiredString(payload.projectId || request.projectId, 'payload.projectId', 128),
            resumeId: requiredString(payload.resumeId || request.resumeId, 'payload.resumeId', 128),
            targetCompanies: String(payload.targetCompanies || ''),
            temperature: Number.isFinite(Number(payload.temperature)) ? Number(payload.temperature) : 0,
            max_tokens: Math.max(1, Number(payload.max_tokens || payload.maxTokens) || 8000),
        },
    };
}

function parseScoringResponse(text) {
    var trimmed = String(text || '').trim();
    if (!trimmed) throw new Error('打分服务返回为空');
    if (trimmed.startsWith('{')) {
        var direct = JSON.parse(trimmed);
        return direct.finalScore && typeof direct.finalScore === 'object' ? direct.finalScore : direct;
    }
    var currentEvent = '';
    var done = null;
    var logicalError = '';
    var droppedLines = 0;
    trimmed.split(/\r?\n/).forEach(function(line) {
        if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
            return;
        }
        if (!line.startsWith('data:')) return;
        var payload;
        try { payload = JSON.parse(line.slice(5).trim()); }
        catch (_error) { droppedLines++; return; }
        if (currentEvent === 'done') done = payload;
        if (currentEvent === 'error') logicalError = String(payload.message || payload.error || '打分失败');
    });
    if (logicalError) throw new Error(logicalError);
    if (!done) throw new Error('打分服务未返回done事件' + (droppedLines ? ' (另有 ' + droppedLines + ' 行 SSE 数据无法解析)' : ''));
    return done.finalScore && typeof done.finalScore === 'object' ? done.finalScore : done;
}

function queueOptions(deadExchange, deadRoutingKey, maxLength, maxBytes) {
    return {
        durable: true,
        arguments: {
            'x-max-length': maxLength || Number(process.env.SCORING_QUEUE_MAX_LENGTH || 50000),
            'x-max-length-bytes': maxBytes || Number(process.env.SCORING_QUEUE_MAX_BYTES || 536870912),
            'x-overflow': process.env.SCORING_QUEUE_OVERFLOW || 'reject-publish-dlx',
            'x-dead-letter-exchange': deadExchange,
            'x-dead-letter-routing-key': deadRoutingKey,
        },
    };
}

async function assertTopology(channel) {
    await channel.assertExchange(TOPOLOGY.exchange, 'direct', { durable: true });
    await channel.assertExchange(TOPOLOGY.deadExchange, 'direct', { durable: true });
    await channel.assertQueue(TOPOLOGY.requestQueue, queueOptions(TOPOLOGY.deadExchange, 'dead'));
    await channel.assertQueue(TOPOLOGY.priorityQueue, queueOptions(TOPOLOGY.deadExchange, 'dead'));
    await channel.assertQueue(TOPOLOGY.resultQueue, queueOptions(TOPOLOGY.deadExchange, 'dead', 10000, 268435456));
    await channel.assertQueue(TOPOLOGY.retryQueue, {
        ...queueOptions(TOPOLOGY.exchange, 'request', 10000, 268435456),
        messageTtl: 30000,
    });
    await channel.assertQueue(TOPOLOGY.deadQueue, {
        durable: true,
        arguments: {
            'x-max-length': 100000,
            'x-max-length-bytes': 1073741824,
            'x-overflow': 'drop-head',
        },
    });
    await channel.bindQueue(TOPOLOGY.requestQueue, TOPOLOGY.exchange, 'request');
    await channel.bindQueue(TOPOLOGY.priorityQueue, TOPOLOGY.exchange, 'priority');
    await channel.bindQueue(TOPOLOGY.resultQueue, TOPOLOGY.exchange, 'result');
    await channel.bindQueue(TOPOLOGY.retryQueue, TOPOLOGY.deadExchange, 'retry');
    await channel.bindQueue(TOPOLOGY.deadQueue, TOPOLOGY.deadExchange, 'dead');
}

function publishConfirmed(channel, exchange, routingKey, body, properties) {
    return new Promise(function(resolve, reject) {
        channel.publish(exchange, routingKey, Buffer.from(JSON.stringify(body)), {
            persistent: true,
            contentType: 'application/json',
            ...properties,
        }, function(error) {
            if (error) reject(error);
            else resolve();
        });
    });
}

function createResultCache(ttlMs, maxSize) {
    var values = new Map();
    return {
        get: function(key) {
            var item = values.get(key);
            if (!item || item.expiresAt <= Date.now()) {
                values.delete(key);
                return null;
            }
            return item.value;
        },
        set: function(key, value) {
            while (values.size >= maxSize) values.delete(values.keys().next().value);
            values.set(key, { value: value, expiresAt: Date.now() + ttlMs });
        },
    };
}

async function callScoringService(payload, url, timeoutMs) {
    var response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
    });
    var text = await response.text();
    if (!response.ok) {
        var error = new Error('打分服务返回' + response.status + ': ' + text.slice(0, 500));
        error.retryable = response.status >= 500 || response.status === 429;
        throw error;
    }
    return parseScoringResponse(text);
}

async function callDualAgentService(request, url, timeoutMs) {
    var response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            projectId: request.projectId,
            resumeId: request.resumeId,
        }),
        signal: AbortSignal.timeout(timeoutMs),
    });
    var text = await response.text();
    var body;
    try { body = JSON.parse(text); } catch (_error) { body = null; }
    if (!response.ok || !body || body.ok !== true || !body.result || !body.result.agent2) {
        var error = new Error('双Agent打分服务返回' + response.status + ': ' + text.slice(0, 500));
        error.retryable = response.status >= 500 || response.status === 429;
        throw error;
    }
    var agent2 = body.result.agent2;
    if (agent2.finalScore === undefined || agent2.finalScore === null) {
        throw new Error('双Agent结果缺少finalScore');
    }
    // Preserve the full scoring object so Java and audit consumers can use sortKey.
    return {
        result: agent2,
        scoringSource: 'dual-agent',
        rankingComparable: body.result.rankingComparable !== false
            && (!body.result.agent1 || body.result.agent1.status !== 'degraded'),
    };
}

function createWorker(options) {
    var config = {
        rabbitUrl: options.rabbitUrl,
        scoringUrl: options.scoringUrl || 'http://127.0.0.1:3000/api/score-layered',
        dualAgentUrl: options.dualAgentUrl || 'http://127.0.0.1:3000/api/score-career-profile',
        scoringMode: String(options.scoringMode || process.env.SCORING_MODE || 'layered').toLowerCase(),
        dualAgentFallback: String(options.dualAgentFallback || process.env.DUAL_AGENT_FALLBACK_TO_LAYERED || 'true').toLowerCase() !== 'false',
        cancelWhenProjectStopped: String(options.cancelWhenProjectStopped
            || process.env.SCORING_CANCEL_WHEN_PROJECT_STOPPED || 'false').toLowerCase() === 'true',
        concurrency: Math.max(1, Number(options.concurrency) || 30),
        maxRetries: Math.max(0, Number(options.maxRetries) || 3),
        maxQueueAgeMs: Math.max(60000, Number(options.maxQueueAgeMs) || 14400000),
        scoringTimeoutMs: Math.max(1000, Number(options.scoringTimeoutMs) || 600000),
        reconnectDelayMs: Math.max(100, Number(options.reconnectDelayMs) || 5000),
        requestQueue: options.requestQueue || TOPOLOGY.requestQueue,
        priorityQueue: options.priorityQueue || null,
        priorityConcurrency: Math.max(0, Number(options.priorityConcurrency) || 0),
        tracker: options.tracker || null,
    };
    var stopping = false;
    var connection = null;
    var channel = null;
    var monitorChannel = null;
    var reconnectTimer = null;
    var active = new Set();
    var cache = createResultCache(
        Math.max(60000, Number(options.resultCacheTtlMs) || 600000),
        Math.max(100, Number(options.resultCacheMaxSize) || 10000)
    );

    async function track(action, request, status) {
        if (!config.tracker || typeof config.tracker[action] !== 'function') return;
        try { await config.tracker[action](request, status); }
        catch (error) { console.error('[scoring-worker] tracking failed action=' + action + ' job=' + request.jobId + ': ' + error.message); }
    }

    function terminalResult(request, status, result, errorMessage, started, source, comparable) {
        return {
            jobId: request.jobId,
            matchResultId: request.matchResultId,
            projectId: request.projectId,
            resumeId: request.resumeId,
            status: status,
            result: result || null,
            errorMessage: errorMessage || null,
            attempt: request.attempt,
            totalElapsedMs: Date.now() - started,
            completedAt: new Date().toISOString(),
            fallbackPrompt: status === 'ERROR' ? request.fallbackPrompt : null,
            fallbackAppId: status === 'ERROR' ? request.fallbackAppId : null,
            scoringSource: source || (config.scoringMode === 'dual-agent' ? 'dual-agent' : 'layered'),
            rankingComparable: comparable === true,
        };
    }

    async function processMessage(message, deliveryChannel) {
        var request;
        var started = Date.now();
        try {
            request = validateRequest(JSON.parse(message.content.toString('utf8')));
            var queueAge = Date.now() - Date.parse(request.createdAt);
            if (!Number.isFinite(queueAge) || queueAge > config.maxQueueAgeMs) {
                throw new Error('打分任务排队时间超过限制: ' + queueAge + 'ms');
            }
            if (config.cancelWhenProjectStopped && config.tracker
                && typeof config.tracker.isProjectScoringEnabled === 'function'
                && !(await config.tracker.isProjectScoringEnabled(request.projectId))) {
                await track('finished', request, 'CANCELLED');
                deliveryChannel.ack(message);
                console.log('[scoring-worker] job=' + request.jobId + ' status=CANCELLED project=' + request.projectId);
                return;
            }
            await track('processing', request);
            var resultMessage = cache.get(request.jobId);
            if (!resultMessage) {
                var result;
                var scoringSource;
                var rankingComparable;
                var canaryMode = 'off';
                if (config.tracker && typeof config.tracker.getDualAgentCanaryMode === 'function') {
                    try { canaryMode = await config.tracker.getDualAgentCanaryMode(request.projectId); }
                    catch (error) { console.error('[scoring-worker] canary lookup failed project=' + request.projectId + ': ' + error.message); }
                }
                var useDualAgent = config.scoringMode === 'dual-agent' || canaryMode === 'active';
                if (useDualAgent) {
                    try {
                        var dualOutcome = await callDualAgentService(request, config.dualAgentUrl, config.scoringTimeoutMs);
                        result = dualOutcome.result;
                        scoringSource = dualOutcome.scoringSource;
                        rankingComparable = dualOutcome.rankingComparable;
                    } catch (dualError) {
                        if (!config.dualAgentFallback) throw dualError;
                        console.error('[scoring-worker] dual-agent failed, falling back to layered job=' + request.jobId + ': ' + dualError.message);
                        result = await callScoringService(request.payload, config.scoringUrl, config.scoringTimeoutMs);
                        scoringSource = 'layered-fallback';
                        rankingComparable = false;
                    }
                } else {
                    result = await callScoringService(request.payload, config.scoringUrl, config.scoringTimeoutMs);
                    scoringSource = 'layered';
                    rankingComparable = true;
                }
                resultMessage = terminalResult(request, 'SUCCESS', result, null, started,
                    scoringSource, rankingComparable);
                cache.set(request.jobId, resultMessage);
            }
            await publishConfirmed(deliveryChannel, TOPOLOGY.exchange, 'result', resultMessage, {
                messageId: request.jobId,
                type: 'scoring.result',
            });
            await track('finished', request, 'COMPLETED');
            deliveryChannel.ack(message);
            console.log('[scoring-worker] job=' + request.jobId + ' status=SUCCESS totalMs=' + resultMessage.totalElapsedMs);
        } catch (error) {
            if (request && request.attempt < config.maxRetries && error.retryable !== false) {
                var retry = { ...request, attempt: request.attempt + 1 };
                await publishConfirmed(deliveryChannel, TOPOLOGY.deadExchange, 'retry', retry, {
                    messageId: request.jobId,
                    type: 'scoring.retry',
                });
                await track('queued', retry);
                deliveryChannel.ack(message);
                console.warn('[scoring-worker] job=' + request.jobId + ' status=RETRY attempt=' + retry.attempt + ' error=' + error.message);
                return;
            }
            if (request) {
                var failed = terminalResult(request, 'ERROR', null, String(error.message || error), started,
                    config.scoringMode === 'dual-agent' || canaryMode === 'active' ? 'dual-agent' : 'layered', false);
                await publishConfirmed(deliveryChannel, TOPOLOGY.exchange, 'result', failed, {
                    messageId: request.jobId,
                    type: 'scoring.result',
                });
                await track('finished', request, 'FAILED');
                deliveryChannel.ack(message);
                console.error('[scoring-worker] job=' + request.jobId + ' status=ERROR error=' + failed.errorMessage);
                return;
            }
            deliveryChannel.nack(message, false, false);
            console.error('[scoring-worker] malformed request: ' + error.message);
        }
    }

    async function connect() {
        if (stopping) return;
        try {
            console.log('[scoring-worker] scoring mode=' + config.scoringMode
                + ' dual-agent fallback=' + config.dualAgentFallback);
            connection = await amqp.connect(config.rabbitUrl);
            connection.on('error', function(error) {
                if (!stopping) console.error('[scoring-worker] connection error: ' + error.message);
            });
            connection.on('close', scheduleReconnect);
            channel = await connection.createConfirmChannel();
            channel.on('error', function(error) {
                if (!stopping) console.error('[scoring-worker] channel error: ' + error.message);
            });
            channel.on('close', scheduleReconnect);
            await assertTopology(channel);
            monitorChannel = await connection.createChannel();
            await monitorChannel.assertQueue(TOPOLOGY.monitorQueue, queueOptions(TOPOLOGY.deadExchange, 'dead', 10000, 268435456));
            await monitorChannel.bindQueue(TOPOLOGY.monitorQueue, TOPOLOGY.exchange, 'request');
            await monitorChannel.consume(TOPOLOGY.monitorQueue, function(message) {
                if (!message) return;
                try {
                    var request = validateRequest(JSON.parse(message.content.toString('utf8')));
                    track('queued', request).finally(function() { monitorChannel.ack(message); });
                } catch (error) {
                    console.error('[scoring-worker] monitor message invalid: ' + error.message);
                    monitorChannel.nack(message, false, false);
                }
            }, { noAck: false });
            await channel.prefetch(config.concurrency);
            await channel.consume(config.requestQueue, function(message) {
                if (!message) return;
                var deliveryChannel = channel;
                var task = processMessage(message, deliveryChannel).catch(function(error) {
                    console.error('[scoring-worker] publish/processing failure: ' + error.message);
                    try { deliveryChannel.nack(message, false, true); } catch (nackError) {
                        console.error('[scoring-worker] requeue nack failed, message may be redelivered on reconnect: ' + nackError.message);
                    }
                }).finally(function() { active.delete(task); });
                active.add(task);
            }, { noAck: false });
            if (config.priorityQueue) {
                var priorityChannel = await connection.createConfirmChannel();
                priorityChannel.on('error', function(error) {
                    if (!stopping) console.error('[scoring-worker] priority channel error: ' + error.message);
                });
                priorityChannel.on('close', scheduleReconnect);
                await assertTopology(priorityChannel);
                await priorityChannel.prefetch(config.priorityConcurrency || config.concurrency);
                await priorityChannel.consume(config.priorityQueue, function(message) {
                    if (!message) return;
                    var task = processMessage(message, priorityChannel).catch(function(error) {
                        console.error('[scoring-worker] priority processing failure: ' + error.message);
                        try { priorityChannel.nack(message, false, true); } catch (nackError) {
                            console.error('[scoring-worker] priority requeue nack failed, message may be redelivered on reconnect: ' + nackError.message);
                        }
                    }).finally(function() { active.delete(task); });
                    active.add(task);
                }, { noAck: false });
                console.log('[scoring-worker] priority queue consuming concurrency=' + (config.priorityConcurrency || config.concurrency));
            }
            console.log('[scoring-worker] connected concurrency=' + config.concurrency);
        } catch (error) {
            console.error('[scoring-worker] connect failed: ' + error.message);
            scheduleReconnect();
        }
    }

    function scheduleReconnect() {
        if (stopping || reconnectTimer) return;
        reconnectTimer = setTimeout(function() {
            reconnectTimer = null;
            connect();
        }, config.reconnectDelayMs);
    }

    return {
        start: connect,
        stop: async function() {
            stopping = true;
            if (reconnectTimer) clearTimeout(reconnectTimer);
            await Promise.allSettled(Array.from(active));
            if (channel) await channel.close().catch(function() {});
            if (monitorChannel) await monitorChannel.close().catch(function() {});
            if (connection) await connection.close().catch(function() {});
            if (config.tracker) await config.tracker.close().catch(function() {});
        },
    };
}

if (require.main === module) {
    if (String(process.env.SCORING_RABBITMQ_WORKER_ENABLED || 'false').toLowerCase() !== 'true') {
        console.error('SCORING_RABBITMQ_WORKER_ENABLED未启用');
        process.exit(1);
    }
    var worker = createWorker({
        rabbitUrl: process.env.RABBITMQ_URL,
        scoringUrl: process.env.SCORING_HTTP_URL,
        requestQueue: process.env.SCORING_REQUEST_QUEUE,
        priorityQueue: process.env.SCORING_PRIORITY_QUEUE,
        priorityConcurrency: process.env.SCORING_PRIORITY_CONCURRENCY,
        concurrency: process.env.SCORING_WORKER_CONCURRENCY,
        maxRetries: process.env.SCORING_MAX_RETRIES,
        maxQueueAgeMs: process.env.SCORING_MAX_QUEUE_AGE_MS,
        scoringTimeoutMs: process.env.SCORING_TIMEOUT_MS,
        reconnectDelayMs: process.env.SCORING_RECONNECT_DELAY_MS,
        resultCacheTtlMs: process.env.SCORING_RESULT_CACHE_TTL_MS,
        resultCacheMaxSize: process.env.SCORING_RESULT_CACHE_MAX_SIZE,
        tracker: createMysqlTracker(),
    });
    worker.start();
    var shutdown = function() { worker.stop().finally(function() { process.exit(0); }); };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

module.exports = { TOPOLOGY, assertTopology, createMysqlTracker, createWorker, parseScoringResponse, validateRequest };
