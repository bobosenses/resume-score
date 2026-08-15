'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { CAREER_PROFILE_VERSION } = require('./dual-agent/domain/profile-version');

const ROOT_DIR = path.join(__dirname, '..');
const WORKER_NAME = 'resume-product-function-incremental-v1';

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

function numberOption(name, fallback, minimum, maximum) {
    var value = Number(process.env[name]);
    if (!Number.isFinite(value)) value = fallback;
    return Math.max(minimum, Math.min(maximum, value));
}

function boolOption(name, fallback) {
    var value = process.env[name];
    if (value === undefined) return fallback;
    return String(value).toLowerCase() === 'true';
}

function workerConfig() {
    return {
        esBaseUrl: String(process.env.ES_BASE_URL || '').replace(/\/$/, ''),
        esUsername: String(process.env.ES_USERNAME || ''),
        esPassword: String(process.env.ES_PASSWORD || ''),
        esConfigPath: String(process.env.ES_CONFIG_PATH || '/root/vLLM/nexis/nexis-ai-server/src/main/resources/application-prod.yml'),
        embeddingUrl: String(process.env.ES_EMBEDDING_URL || 'http://127.0.0.1:8004').replace(/\/$/, ''),
        esProductIndex: String(process.env.ES_PRODUCT_INDEX || 'product_knowledge'),
        esFunctionIndex: String(process.env.ES_FUNCTION_INDEX || 'product_function_knowledge'),
        productCollection: process.env.PRODUCT_KNOWLEDGE_COLLECTION || 'product_knowledge',
        functionCollection: process.env.FUNCTION_KNOWLEDGE_COLLECTION || 'product_function_knowledge',
        pollIntervalMs: numberOption('RPF_POLL_INTERVAL_MS', 10000, 1000, 300000),
        scanBatchSize: numberOption('RPF_SCAN_BATCH_SIZE', 50, 1, 1000),
        settleSeconds: numberOption('RPF_SETTLE_SECONDS', 300, 0, 3600),
        initialLookbackMinutes: numberOption('RPF_INITIAL_LOOKBACK_MINUTES', 10, 0, 1440),
        retryBatchSize: numberOption('RPF_RETRY_BATCH_SIZE', 10, 0, 100),
        maxAttempts: numberOption('RPF_MAX_ATTEMPTS', 5, 1, 20),
        processingTimeoutMinutes: numberOption('RPF_PROCESSING_TIMEOUT_MINUTES', 30, 5, 240),
        topK: numberOption('RPF_TOP_K', 10, 2, 30),
        numCandidates: numberOption('RPF_ES_NUM_CANDIDATES', 200, 50, 2000),
        rerankTopK: numberOption('RPF_RERANK_TOP_K', 5, 1, 20),
        rerank: boolOption('RPF_RERANK_ENABLED', true),
        productRerank: boolOption('RPF_PRODUCT_RERANK_ENABLED', false),
        productRequireLexical: boolOption('RPF_PRODUCT_REQUIRE_LEXICAL', false),
        rerankUrl: String(process.env.RPF_RERANK_URL || 'http://127.0.0.1:8005').replace(/\/$/, ''),
        fetchTimeoutMs: numberOption('RPF_ZVEC_TIMEOUT_MS', 60000, 1000, 300000),
        // Product names are short and often buried in long duty descriptions, so their
        // vector scores are lower than function scores. Keep rerank and lexical gates.
        productVectorMin: numberOption('RPF_PRODUCT_VECTOR_MIN', 0.52, -1, 1),
        functionVectorMin: numberOption('RPF_FUNCTION_VECTOR_MIN', 0.56, -1, 1),
        productRerankMin: numberOption('RPF_PRODUCT_RERANK_MIN', 0.2, -1, 1),
        functionRerankMin: numberOption('RPF_FUNCTION_RERANK_MIN', 0.2, -1, 1),
        candidateRelativeMin: numberOption('RPF_CANDIDATE_RELATIVE_MIN', 0.55, 0, 1),
        productPrimaryMin: numberOption('RPF_PRODUCT_PRIMARY_MIN', 0.52, 0, 1),
        productAuxiliaryMin: numberOption('RPF_PRODUCT_AUXILIARY_MIN', 0.45, 0, 1),
        functionPrimaryMin: numberOption('RPF_FUNCTION_PRIMARY_MIN', 0.72, 0, 1),
        functionAuxiliaryMin: numberOption('RPF_FUNCTION_AUXILIARY_MIN', 0.55, 0, 1),
        maxProducts: numberOption('RPF_MAX_PRODUCTS', 5, 1, 10),
        maxFunctions: numberOption('RPF_MAX_FUNCTIONS', 3, 1, 10),
        queryMaxChars: numberOption('RPF_QUERY_MAX_CHARS', 1800, 200, 10000),
        generatedBy: String(process.env.RPF_GENERATED_BY || 'rpf-es-worker').trim(),
        allowKnowledgeCountMismatch: boolOption('RPF_ALLOW_KNOWLEDGE_COUNT_MISMATCH', false),
        replaceActors: String(process.env.RPF_REPLACE_ACTORS || 'rpf-es-worker,rpf-zvec-worker,rpf-pro6000-backfill')
            .split(',').map(function(value) { return value.trim(); }).filter(Boolean),
        dryRun: boolOption('RPF_DRY_RUN', true),
        once: boolOption('RPF_RUN_ONCE', false),
    };
}

function createPool() {
    var required = ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE'];
    var missing = required.filter(function(name) { return !process.env[name]; });
    if (missing.length) throw new Error('缺少MySQL环境变量: ' + missing.join(', '));
    return mysql.createPool({
        host: process.env.MYSQL_HOST,
        port: Number(process.env.MYSQL_PORT || 3306),
        user: process.env.MYSQL_USER,
        password: process.env.MYSQL_PASSWORD,
        database: process.env.MYSQL_DATABASE,
        connectionLimit: 4,
        charset: 'utf8mb4',
        waitForConnections: true,
        queueLimit: 0,
    });
}

function cleanText(value, maxLength) {
    return String(value === undefined || value === null ? '' : value)
        .normalize('NFKC')
        .replace(/<[^>]+>/g, ' ')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLength);
}

function compactForMatch(value) {
    return cleanText(value, 20000).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function trimCsv(values, maxLength) {
    var result = '';
    for (var value of values) {
        var next = result ? result + ',' + value : value;
        if (next.length > maxLength) break;
        result = next;
    }
    return result || null;
}

function parseJsonArray(value) {
    if (Array.isArray(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return [];
    try {
        var parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
        return [];
    }
}

function experienceMonths(startTime, endTime) {
    if (!startTime) return 0;
    var start = new Date(startTime);
    var end = endTime ? new Date(endTime) : new Date();
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return 0;
    return Math.max(1, Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24 * 30.4375)));
}

function buildExperienceQueries(resume, workExperiences, maxChars) {
    var seen = new Set();
    var queries = [];
    (workExperiences || []).forEach(function(work, index) {
        var position = cleanText(work.position, 300);
        var description = cleanText(work.description, Math.max(200, maxChars - 500));
        var functionParts = [
            position ? '职位：' + position : '',
            description ? '工作职责：' + description : '',
        ].filter(Boolean);
        var productParts = [
            position ? '职位：' + position : '',
            description ? '工作职责：' + description : '',
        ].filter(Boolean);
        var functionQuery = cleanText(functionParts.join('\n'), maxChars);
        var productQuery = cleanText(productParts.join('\n'), maxChars);
        var key = compactForMatch(functionQuery + productQuery);
        if (key.length < 8 || seen.has(key)) return;
        seen.add(key);
        queries.push({
            rank: index + 1,
            weight: Math.max(0.2, 1 - index * 0.1),
            query: functionQuery,
            functionQuery: functionQuery,
            productQuery: productQuery,
            workId: cleanText(work.id, 64) || null,
            company: cleanText(work.company, 500) || null,
            startTime: work.start_time || null,
            endTime: work.end_time || null,
        });
    });
    if (queries.length) return queries;
    var fallback = [
        resume.current_position ? '当前职位：' + cleanText(resume.current_position, 300) : '',
        resume.desired_position ? '求职方向：' + cleanText(resume.desired_position, 500) : '',
        resume.product ? '原产品信息：' + cleanText(resume.product, 300) : '',
        resume.function_label ? '原职能信息：' + cleanText(resume.function_label, 1000) : '',
    ].filter(Boolean).join('\n');
    fallback = cleanText(fallback, maxChars);
    return compactForMatch(fallback).length >= 8
        ? [{ rank: 1, weight: 0.5, query: fallback, functionQuery: fallback, productQuery: fallback, fallback: true }]
        : [];
}

function sourceHash(resumeId, queries) {
    return crypto.createHash('sha256').update(JSON.stringify({ resumeId: String(resumeId), queries: queries })).digest('hex');
}

function buildCareerProfile(source, queries, groups, products, functions) {
    var productIds = new Set(products.map(function(item) { return item.id; }));
    var functionIds = new Set(functions.map(function(item) { return item.id; }));
    var works = source.works || [];
    var experiences = works.map(function(work, index) {
        var rank = index + 1;
        var group = (groups || []).find(function(item) { return item.rank === rank; });
        var productItems = products.filter(function(item) {
            return productIds.has(item.id) && item.ranks.includes(rank);
        }).map(function(item) {
            return {
                node_id: item.id,
                name: item.name,
                match_status: 'candidate',
                confidence: item.confidence,
                evidence: item.evidence.filter(function(evidence) { return evidence.rank === rank; }),
            };
        });
        var functionItems = functions.filter(function(item) {
            return functionIds.has(item.id) && item.ranks.includes(rank);
        }).map(function(item) {
            return {
                node_id: item.id,
                name: item.name,
                match_status: 'candidate',
                confidence: item.confidence,
                evidence: item.evidence.filter(function(evidence) { return evidence.rank === rank; }),
            };
        });
        return {
            rank: rank,
            work_experience_id: cleanText(work.id, 64) || null,
            company: cleanText(work.company, 500) || null,
            position: cleanText(work.position, 500) || null,
            start_time: work.start_time || null,
            end_time: work.end_time || null,
            industry: {
                raw: cleanText(source.resume.industry, 100) || null,
                status: 'unknown',
                evidence: [],
            },
            products: productItems,
            functions: functionItems,
            level: {
                title: cleanText(work.position, 500) || null,
                status: 'unknown',
                evidence: [],
            },
            evidence: group ? [
                { type: 'work_position', text: cleanText(work.position, 500) || null },
                { type: 'work_description', text: cleanText(work.description, 1200) || null },
            ].filter(function(item) { return item.text; }) : [],
        };
    });
    return {
        profile_version: CAREER_PROFILE_VERSION,
        resume_id: String(source.resume.id),
        current_position: cleanText(source.resume.current_position, 100) || null,
        desired_position: cleanText(source.resume.desired_position, 500) || null,
        education: {
            highest_degree: cleanText(source.resume.highest_degree, 100) || null,
            majors: parseJsonArray(source.resume.major_list).map(function(value) { return cleanText(value, 200); }).filter(Boolean),
            universities: parseJsonArray(source.resume.university_list).map(function(value) { return cleanText(value, 300); }).filter(Boolean),
            evidence: [],
        },
        career: {
            total_work_months: Number(source.resume.total_work_years || 0) * 12,
            experience_months: experiences.map(function(experience) {
                return { rank: experience.rank, months: experienceMonths(experience.start_time, experience.end_time) };
            }),
        },
        experiences: experiences,
    };
}

function resultScore(result) {
    if (result.rerank_score !== null && result.rerank_score !== undefined) return Number(result.rerank_score);
    return Number(result.score || 0);
}

function candidateScore(result, lexical) {
    if (!lexical) return resultScore(result);
    return Math.max(Number(result.score || 0), Number(result.rerank_score || 0));
}

function productName(result) {
    return cleanText(result && result.metadata && result.metadata.name, 100);
}

function functionPath(result) {
    var metadata = result && result.metadata || {};
    return [metadata.function_level1, metadata.function_level2, metadata.function_level3]
        .map(function(value) { return cleanText(value, 100); }).filter(Boolean).join('-');
}

function functionName(result) {
    var metadata = result && result.metadata || {};
    return cleanText(metadata.function_level2 || metadata.function_level3 || metadata.function_level1, 255);
}

function textContainsTerm(query, value) {
    var rawValue = cleanText(value, 500).toLowerCase();
    if (!rawValue) return false;
    if (/^[a-z0-9][a-z0-9+.#-]{1,4}$/i.test(rawValue)) {
        var escaped = rawValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp('(^|[^a-z0-9])' + escaped + '([^a-z0-9]|$)', 'i').test(String(query || ''));
    }
    var normalized = compactForMatch(rawValue);
    return normalized.length >= 2 && compactForMatch(query).includes(normalized);
}

function lexicalMatch(query, result, type) {
    var metadata = result && result.metadata || {};
    var values = type === 'product'
        ? [metadata.name, metadata.aliases, metadata.keywords]
        : [metadata.function_level2, metadata.function_level3];
    return values.some(function(value) {
        return String(value || '').split(/[,，、;；|]/).some(function(term) {
            return textContainsTerm(query, term);
        });
    });
}

function boundaryEvidenceMatch(query, result, type) {
    if (type !== 'function') return true;
    var path = functionPath(result);
    var rules = [
        [/半导体/, /半导体|芯片|晶圆|wafer|mosfet|igbt|sic|cmp|litho|etch|pvd|cvd|封装|流片/i],
        [/管理系统实施与运维/, /erp|sap|mes|plm|crm|srm|wms|oracle|管理系统.{0,8}(实施|运维)|系统上线/i],
        [/研发项目管理/, /研发项目|产品开发项目|npi|r&d|研发资源|研发交付/i],
        [/人才获取与招聘/, /招聘|人才获取|人才寻访|猎头|recruit|talent acquisition/i],
        [/客户端开发/, /客户端|桌面应用|windows|mac|electron|\bqt\b/i],
        [/整机集成与属性工程-总布置|系统集成与性能工程-总体布置设计/, /整车总布置|整车布置|空间布置|安装校核|\bdmu\b|\bfov\b|package engineer/i],
        [/软件研发-全栈开发/, /(前端.{0,20}后端|后端.{0,20}前端|全栈|full[ -]?stack)/i],
    ];
    var rule = rules.find(function(entry) { return entry[0].test(path); });
    return !rule || rule[1].test(String(query || ''));
}

async function rerankResults(config, query, results, type) {
    if (!config.rerank || (type === 'product' && !config.productRerank) || !results.length) return results;
    var candidates = results.slice(0, config.rerankTopK);
    try {
        var response = await fetch(config.rerankUrl + '/rerank', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: query, candidates: candidates.map(function(item) {
                return type === 'product' ? productName(item) : functionPath(item);
            }) }),
            signal: AbortSignal.timeout(Math.min(config.fetchTimeoutMs, 30000)),
        });
        var payload = await response.json().catch(function() { return {}; });
        if (!response.ok || !Array.isArray(payload.scores) || payload.scores.length !== candidates.length) return results;
        // The local reranker returns logits. Convert them to a stable 0..1 gate.
        candidates.forEach(function(item, index) {
            var logit = Number(payload.scores[index]);
            item.rerank_score = Number.isFinite(logit) ? 1 / (1 + Math.exp(-logit)) : null;
        });
    } catch (_) {
        return results;
    }
    return results;
}

function qualifyCandidate(result, query, type, config) {
    var vectorMin = type === 'product' ? config.productVectorMin : config.functionVectorMin;
    var rerankMin = type === 'product' ? config.productRerankMin : config.functionRerankMin;
    var vectorScore = Number(result.score || 0);
    var rerankScore = result.rerank_score === null || result.rerank_score === undefined
        ? null : Number(result.rerank_score);
    if (!boundaryEvidenceMatch(query, result, type)) return false;
    if (type === 'product' && config.productRequireLexical && !lexicalMatch(query, result, type)) return false;
    if (lexicalMatch(query, result, type)) return vectorScore >= Math.min(vectorMin, 0.45);
    if (vectorScore < vectorMin) return false;
    return rerankScore === null || rerankScore >= rerankMin;
}

function aggregateCandidates(groups, type, config) {
    var aggregate = new Map();
    groups.forEach(function(group) {
        var query = type === 'product' ? (group.productQuery || group.query) : (group.functionQuery || group.query);
        var qualified = (group.results || []).map(function(result, originalIndex) {
            return { result: result, originalIndex: originalIndex };
        }).filter(function(candidate) {
            return qualifyCandidate(candidate.result, query, type, config);
        });
        if (!qualified.length) return;
        var topScore = qualified.reduce(function(best, candidate) {
            var lexical = lexicalMatch(query, candidate.result, type);
            return Math.max(best, candidateScore(candidate.result, lexical));
        }, 0);
        qualified.forEach(function(candidate) {
            var result = candidate.result;
            var lexical = lexicalMatch(query, result, type);
            var score = candidateScore(result, lexical);
            if (candidate.originalIndex > 0 && topScore > 0 && score < topScore * config.candidateRelativeMin) return;
            var id = cleanText(result.id, 64);
            var name = type === 'product' ? productName(result) : functionPath(result);
            if (!id || !name) return;
            var existing = aggregate.get(id) || {
                id: id,
                name: name,
                functionName: type === 'function' ? functionName(result) : '',
                score: 0,
                vectorScore: 0,
                rerankScore: null,
                hits: 0,
                lexicalHits: 0,
                evidence: [],
                ranks: [],
            };
            existing.score = Math.max(existing.score, score * group.weight);
            existing.vectorScore = Math.max(existing.vectorScore, Number(result.score || 0));
            if (result.rerank_score !== null && result.rerank_score !== undefined) {
                existing.rerankScore = Math.max(existing.rerankScore === null ? 0 : existing.rerankScore,
                    Number(result.rerank_score));
            }
            existing.hits += 1;
            if (lexical) existing.lexicalHits += 1;
            existing.evidence.push({ rank: group.rank, lexical: lexical, text: query.slice(0, 600) });
            existing.ranks.push(group.rank);
            aggregate.set(id, existing);
        });
    });
    var maximum = type === 'product' ? config.maxProducts : config.maxFunctions;
    var primaryMin = type === 'product' ? config.productPrimaryMin : config.functionPrimaryMin;
    var auxiliaryMin = type === 'product' ? config.productAuxiliaryMin : config.functionAuxiliaryMin;
    var ranked = Array.from(aggregate.values()).sort(function(left, right) {
        return (right.lexicalHits - left.lexicalHits) || (right.hits - left.hits)
            || (right.score - left.score) || left.id.localeCompare(right.id);
    });
    var primaryIndex = ranked.findIndex(function(item) { return item.score >= primaryMin; });
    if (primaryIndex < 0) return [];
    if (primaryIndex > 0) {
        ranked = [ranked[primaryIndex]].concat(ranked.filter(function(_, index) { return index !== primaryIndex; }));
    }
    return ranked.filter(function(item, index) {
        return index === 0 || item.score >= auxiliaryMin;
    }).slice(0, maximum).map(function(item, index) {
        item.sortOrder = index;
        item.confidence = Math.max(0, Math.min(1, item.score));
        item.decisionSource = item.lexicalHits ? 'es+lexical'
            : (item.hits >= 2 ? 'es+repeat' : 'es+semantic');
        return item;
    });
}

async function fetchJson(url, options, timeoutMs) {
    var response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    var payload = await response.json().catch(function() { return {}; });
    if (!response.ok) throw new Error(payload.detail || payload.error || 'Zvec返回HTTP ' + response.status);
    return payload;
}

function esConfig(config) {
    if (config.esBaseUrl && config.esUsername && config.esPassword) return config;
    if (!fs.existsSync(config.esConfigPath)) throw new Error('ES配置文件不存在: ' + config.esConfigPath);
    var lines = fs.readFileSync(config.esConfigPath, 'utf8').split(/\r?\n/);
    var start = lines.findIndex(function(line) { return line.trim() === 'elasticsearch:'; });
    var values = {};
    for (var index = start + 1; index >= 0 && index < lines.length && (lines[index].trim() === '' || /^\s/.test(lines[index])); index++) {
        var match = lines[index].match(/^\s{2}([\w-]+):\s*([^#]+?)(?:\s+#.*)?$/);
        if (match) values[match[1]] = match[2].trim();
    }
    config.esBaseUrl = (values.scheme + '://' + values.host + ':' + values.port).replace(/\/$/, '');
    config.esUsername = values.username || '';
    config.esPassword = values.password || '';
    return config;
}

async function embedTexts(config, texts) {
    var payload = await fetchJson(config.embeddingUrl + '/embed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts: texts }),
    }, config.fetchTimeoutMs);
    var vectors = Array.isArray(payload.vectors) ? payload.vectors : [];
    if (vectors.length !== texts.length) throw new Error('Embedding服务返回向量数量不匹配');
    return vectors;
}

function esAuth(config) {
    return Buffer.from(config.esUsername + ':' + config.esPassword).toString('base64');
}

async function searchKnowledgeByVector(config, index, query, vector) {
    var auth = esAuth(config);
    var payload = await fetchJson(config.esBaseUrl + '/' + encodeURIComponent(index) + '/_search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + auth },
        body: JSON.stringify({ size: config.topK, knn: {
            field: 'embedding',
            query_vector: vector,
            k: config.topK,
            num_candidates: Math.max(config.numCandidates, config.topK * 5),
        } }),
    }, config.fetchTimeoutMs);
    var results = (payload.hits && Array.isArray(payload.hits.hits) ? payload.hits.hits : []).map(function(hit) {
        var source = hit._source || {};
        return {
            id: String(hit._id),
            document: source.search_text || '',
            metadata: source,
            score: Number(hit._score || 0),
            rerank_score: null,
        };
    });
    if (!results.length) throw new Error('ES知识索引未返回候选: ' + index);
    return results;
}

async function searchKnowledge(config, collection, query) {
    config = esConfig(config);
    var index = collection === config.productCollection ? config.esProductIndex : config.esFunctionIndex;
    var vector = (await embedTexts(config, [query]))[0];
    return searchKnowledgeByVector(config, index, query, vector);
}

async function ensureTables(pool, config) {
    await pool.query(
        `CREATE TABLE IF NOT EXISTS resume_product_function_worker_cursor (
           worker_name VARCHAR(100) NOT NULL,
           cursor_time DATETIME(3) NOT NULL,
           cursor_id VARCHAR(64) NOT NULL DEFAULT '',
           update_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
           PRIMARY KEY (worker_name)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    );
    await pool.query(
        `CREATE TABLE IF NOT EXISTS resume_product_function_parse_state (
           resume_id VARCHAR(64) NOT NULL,
           source_hash CHAR(64) DEFAULT NULL,
           knowledge_version CHAR(64) DEFAULT NULL,
           source_update_time DATETIME(3) DEFAULT NULL,
           status VARCHAR(32) NOT NULL,
           attempt_count INT NOT NULL DEFAULT 0,
           next_retry_time DATETIME DEFAULT NULL,
           result_json JSON DEFAULT NULL,
           last_error VARCHAR(2000) DEFAULT NULL,
           processed_at DATETIME DEFAULT NULL,
           create_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
           update_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
           PRIMARY KEY (resume_id),
           KEY idx_rpf_parse_retry (status, next_retry_time)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    );
    await pool.query(
        `CREATE TABLE IF NOT EXISTS resume_product_function_detail (
           id VARCHAR(64) NOT NULL,
           resume_product_function_id VARCHAR(64) NOT NULL,
           resume_id VARCHAR(64) NOT NULL,
           item_type VARCHAR(16) NOT NULL,
            knowledge_id VARCHAR(64) NOT NULL,
            knowledge_name VARCHAR(500) DEFAULT NULL,
            sort_order INT NOT NULL DEFAULT 0,
            experience_rank INT DEFAULT NULL,
            confidence DECIMAL(8,6) DEFAULT NULL,
            decision_source VARCHAR(64) DEFAULT NULL,
            evidence TEXT DEFAULT NULL,
            vector_score DECIMAL(8,6) DEFAULT NULL,
            rerank_score DECIMAL(8,6) DEFAULT NULL,
            create_by VARCHAR(50) DEFAULT NULL,
           create_time DATETIME DEFAULT CURRENT_TIMESTAMP,
           update_by VARCHAR(50) DEFAULT NULL,
           update_time DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
           PRIMARY KEY (id),
           UNIQUE KEY uk_resume_type_knowledge (resume_id, item_type, knowledge_id),
           KEY idx_rpf_detail_parent (resume_product_function_id),
           KEY idx_rpf_detail_knowledge (item_type, knowledge_id)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    );
    await pool.query(
        `CREATE TABLE IF NOT EXISTS resume_career_profile (
           id VARCHAR(64) NOT NULL,
           resume_id VARCHAR(64) NOT NULL,
           source_hash CHAR(64) DEFAULT NULL,
           knowledge_version CHAR(64) DEFAULT NULL,
           profile_version VARCHAR(64) NOT NULL,
           status VARCHAR(32) NOT NULL,
           profile_json JSON NOT NULL,
           create_by VARCHAR(50) DEFAULT NULL,
           create_time DATETIME DEFAULT CURRENT_TIMESTAMP,
           update_by VARCHAR(50) DEFAULT NULL,
           update_time DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
           PRIMARY KEY (id),
           UNIQUE KEY uk_resume_career_profile_resume (resume_id),
           KEY idx_resume_career_profile_status (status, update_time)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    );
    await pool.query(
        `CREATE TABLE IF NOT EXISTS resume_career_profile_experience (
           id VARCHAR(64) NOT NULL,
           profile_id VARCHAR(64) NOT NULL,
           resume_id VARCHAR(64) NOT NULL,
           work_experience_id VARCHAR(64) DEFAULT NULL,
           experience_rank INT NOT NULL,
           company VARCHAR(500) DEFAULT NULL,
           position VARCHAR(500) DEFAULT NULL,
           start_time DATETIME DEFAULT NULL,
           end_time DATETIME DEFAULT NULL,
           industry_json JSON DEFAULT NULL,
           product_json JSON DEFAULT NULL,
           function_json JSON DEFAULT NULL,
           level_json JSON DEFAULT NULL,
           evidence_json JSON DEFAULT NULL,
           create_by VARCHAR(50) DEFAULT NULL,
           create_time DATETIME DEFAULT CURRENT_TIMESTAMP,
           update_by VARCHAR(50) DEFAULT NULL,
           update_time DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
           PRIMARY KEY (id),
           UNIQUE KEY uk_resume_career_profile_experience (resume_id, experience_rank),
           KEY idx_resume_career_profile_experience_parent (profile_id),
           KEY idx_resume_career_profile_experience_work (work_experience_id)
         ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    );
    await pool.execute(
        `INSERT IGNORE INTO resume_product_function_worker_cursor (worker_name, cursor_time, cursor_id)
         VALUES (?, TIMESTAMPADD(MINUTE, -?, NOW(3)), '')`,
        [WORKER_NAME, config.initialLookbackMinutes],
    );
}

function policyVersion(config) {
    var policy = {
        productCollection: config.productCollection,
        functionCollection: config.functionCollection,
        topK: config.topK,
        rerankTopK: config.rerankTopK,
        rerank: config.rerank,
        productRerank: config.productRerank,
        productRequireLexical: config.productRequireLexical,
        productVectorMin: config.productVectorMin,
        functionVectorMin: config.functionVectorMin,
        productRerankMin: config.productRerankMin,
        functionRerankMin: config.functionRerankMin,
        candidateRelativeMin: config.candidateRelativeMin,
        productPrimaryMin: config.productPrimaryMin,
        productAuxiliaryMin: config.productAuxiliaryMin,
        functionPrimaryMin: config.functionPrimaryMin,
        functionAuxiliaryMin: config.functionAuxiliaryMin,
        maxProducts: config.maxProducts,
        maxFunctions: config.maxFunctions,
        queryMaxChars: config.queryMaxChars,
        executionMode: config.dryRun ? 'dry-run' : 'live',
    };
    return crypto.createHash('sha256').update(JSON.stringify(policy)).digest('hex');
}

async function vectorCollectionCounts(config) {
    config = esConfig(config);
    var auth = Buffer.from(config.esUsername + ':' + config.esPassword).toString('base64');
    var vectorCounts = await Promise.all([
        fetchJson(config.esBaseUrl + '/' + encodeURIComponent(config.esProductIndex) + '/_count', {
            headers: { Authorization: 'Basic ' + auth },
        }, 30000),
        fetchJson(config.esBaseUrl + '/' + encodeURIComponent(config.esFunctionIndex) + '/_count', {
            headers: { Authorization: 'Basic ' + auth },
        }, 30000),
    ]);
    return {
        productCount: Number(vectorCounts[0].count || 0),
        functionCount: Number(vectorCounts[1].count || 0),
    };
}

async function knowledgeSnapshot(pool, config) {
    var [rows] = await pool.query(
        `SELECT
           (SELECT COUNT(*) FROM product) AS product_count,
           (SELECT COUNT(*) FROM product_function_knowledge) AS function_count,
           SHA2(CONCAT(
             (SELECT CONCAT(COUNT(*), ':', COALESCE(MAX(COALESCE(update_time, create_time)), '')) FROM product), '|',
             (SELECT CONCAT(COUNT(*), ':', COALESCE(MAX(COALESCE(update_time, create_time)), '')) FROM product_function_knowledge)
           ), 256) AS database_version`,
    );
    var databaseVersion = String(rows[0].database_version || '');
    var vectorCounts = await vectorCollectionCounts(config);
    var productCount = Number(rows[0].product_count || 0);
    var functionCount = Number(rows[0].function_count || 0);
    var vectorProductCount = vectorCounts.productCount;
    var vectorFunctionCount = vectorCounts.functionCount;
    if (!productCount || !functionCount) throw new Error('MySQL产品或职能知识库为空');
    var countsDiffer = productCount !== vectorProductCount || functionCount !== vectorFunctionCount;
    if (countsDiffer && !config.allowKnowledgeCountMismatch) {
        throw new Error('MySQL与Zvec知识数量不一致: mysql=' + productCount + '/' + functionCount
            + ' es=' + vectorProductCount + '/' + vectorFunctionCount);
    }
    if (countsDiffer) {
        console.warn('[rpf-worker] 允许MySQL与ES知识数量差异: mysql=' + productCount + '/' + functionCount
            + ' es=' + vectorProductCount + '/' + vectorFunctionCount);
    }
    return {
        databaseVersion: databaseVersion,
        productCount: productCount,
        functionCount: functionCount,
        version: crypto.createHash('sha256')
            .update([databaseVersion, vectorProductCount, vectorFunctionCount, policyVersion(config)].join(':'))
            .digest('hex'),
    };
}

async function readCursor(pool) {
    var [rows] = await pool.execute(
        'SELECT cursor_time, cursor_id FROM resume_product_function_worker_cursor WHERE worker_name=?',
        [WORKER_NAME],
    );
    if (!rows.length) throw new Error('增量游标不存在');
    return rows[0];
}

async function scanUpdatedResumes(pool, config) {
    var cursor = await readCursor(pool);
    var limit = Math.trunc(config.scanBatchSize);
    var [rows] = await pool.execute(
        `SELECT id, update_time
           FROM resume
          WHERE merged_status = 0
            AND update_time IS NOT NULL
            AND update_time <= TIMESTAMPADD(SECOND, -?, NOW(3))
            AND (update_time > ? OR (update_time = ? AND id > ?))
          ORDER BY update_time, id
          LIMIT ${limit}`,
        [config.settleSeconds, cursor.cursor_time, cursor.cursor_time, cursor.cursor_id],
    );
    return rows;
}

async function advanceCursor(pool, row) {
    await pool.execute(
        `UPDATE resume_product_function_worker_cursor
            SET cursor_time=?, cursor_id=?
          WHERE worker_name=?`,
        [row.update_time, row.id, WORKER_NAME],
    );
}

async function loadResumeSource(pool, resumeId) {
    var [resumes] = await pool.execute(
        `SELECT id, update_time, current_position, desired_position, product, function_label,
                 industry, highest_degree, major_list, university_list, total_work_years
           FROM resume WHERE id=? AND merged_status=0 LIMIT 1`,
        [resumeId],
    );
    if (!resumes.length) return null;
    var [works] = await pool.execute(
        `SELECT id, company, position, description, start_time, end_time
           FROM work_experience
          WHERE resume_id=?
            AND (TRIM(COALESCE(position, '')) <> '' OR TRIM(COALESCE(description, '')) <> '')
           ORDER BY (end_time IS NULL) DESC, end_time DESC, start_time DESC, id DESC`,
        [resumeId],
    );
    return { resume: resumes[0], works: works };
}

async function stateForResume(pool, resumeId) {
    var [rows] = await pool.execute(
        `SELECT source_hash, knowledge_version, status, attempt_count
           FROM resume_product_function_parse_state WHERE resume_id=?`,
        [resumeId],
    );
    return rows[0] || null;
}

async function markProcessing(pool, resume, hash, version) {
    await pool.execute(
        `INSERT INTO resume_product_function_parse_state (
             resume_id, source_hash, knowledge_version, source_update_time, status, attempt_count
         ) VALUES (?, ?, ?, ?, 'PROCESSING', 1)
         ON DUPLICATE KEY UPDATE
           attempt_count=IF(NOT(source_hash <=> VALUES(source_hash))
             OR NOT(knowledge_version <=> VALUES(knowledge_version)), 1, attempt_count+1),
           source_hash=VALUES(source_hash), knowledge_version=VALUES(knowledge_version),
           source_update_time=VALUES(source_update_time), status='PROCESSING',
           next_retry_time=NULL, last_error=NULL`,
        [resume.id, hash, version, resume.update_time],
    );
}

async function markFailed(pool, resumeId, error, attemptCount) {
    var retrySeconds = Math.min(3600, 30 * Math.pow(2, Math.max(0, attemptCount - 1)));
    await pool.execute(
        `UPDATE resume_product_function_parse_state
            SET status='FAILED', last_error=?, next_retry_time=TIMESTAMPADD(SECOND, ?, NOW())
          WHERE resume_id=?`,
        [cleanText(error && error.message || error, 2000), retrySeconds, resumeId],
    );
}

async function markTerminal(pool, resumeId, status, message) {
    await pool.execute(
        `UPDATE resume_product_function_parse_state
            SET status=?, next_retry_time=NULL, last_error=?, processed_at=NOW()
          WHERE resume_id=?`,
        [status, cleanText(message, 2000), resumeId],
    );
}

async function persistCareerProfile(connection, config, resume, hash, version, profile) {
    var profileId = crypto.createHash('sha256').update('career-profile-v1:' + resume.id).digest('hex');
    await connection.execute('DELETE FROM resume_career_profile_experience WHERE resume_id=?', [resume.id]);
    await connection.execute('DELETE FROM resume_career_profile WHERE resume_id=?', [resume.id]);
    await connection.execute(
        `INSERT INTO resume_career_profile (
           id, resume_id, source_hash, knowledge_version, profile_version, status,
           profile_json, create_by, create_time, update_by, update_time
         ) VALUES (?, ?, ?, ?, ?, 'CANDIDATE', ?, ?, NOW(), ?, NOW())`,
        [profileId, resume.id, hash, version, profile.profile_version, JSON.stringify(profile),
         config.generatedBy, config.generatedBy],
    );
    for (var experience of profile.experiences || []) {
        var experienceId = crypto.createHash('sha256')
            .update('career-profile-experience-v1:' + resume.id + ':' + experience.rank).digest('hex');
        await connection.execute(
            `INSERT INTO resume_career_profile_experience (
               id, profile_id, resume_id, work_experience_id, experience_rank,
               company, position, start_time, end_time, industry_json, product_json,
               function_json, level_json, evidence_json, create_by, create_time, update_by, update_time
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, NOW())`,
            [experienceId, profileId, resume.id, experience.work_experience_id, experience.rank,
             experience.company, experience.position, experience.start_time, experience.end_time,
             JSON.stringify(experience.industry), JSON.stringify(experience.products),
             JSON.stringify(experience.functions), JSON.stringify(experience.level),
             JSON.stringify(experience.evidence), config.generatedBy, config.generatedBy],
        );
    }
}

async function persistResult(pool, config, resume, hash, version, products, functions, profile) {
    var result = {
        product_ids: products.map(function(item) { return item.id; }),
        product_names: products.map(function(item) { return item.name; }),
        function_ids: functions.map(function(item) { return item.id; }),
        function_names: functions.map(function(item) { return item.name; }),
    };
    if (config.dryRun) {
        await pool.execute(
            `UPDATE resume_product_function_parse_state
                SET status=?, result_json=?, processed_at=NOW(), next_retry_time=NULL, last_error=NULL
              WHERE resume_id=?`,
            [functions.length ? 'DRY_RUN_COMPLETED' : 'DRY_RUN_NO_FUNCTION_MATCH', JSON.stringify(result), resume.id],
        );
        return result;
    }

    var connection = await pool.getConnection();
    var lockName = 'rpf:' + resume.id;
    try {
        var [lockRows] = await connection.execute('SELECT GET_LOCK(?, 10) AS acquired', [lockName]);
        if (Number(lockRows[0].acquired) !== 1) throw new Error('获取简历写入锁超时');
        await connection.beginTransaction();
        var [existingRows] = await connection.execute(
            'SELECT id, create_by FROM resume_product_function WHERE resume_id=? FOR UPDATE',
            [resume.id],
        );
        var existing = existingRows[0] || null;
        if (existing && !config.replaceActors.includes(String(existing.create_by || ''))) {
            await persistCareerProfile(connection, config, resume, hash, version, profile);
            await connection.execute(
                `UPDATE resume_product_function_parse_state
                    SET source_hash=?, knowledge_version=?, status='MANUAL_PRESERVED', result_json=?,
                        processed_at=NOW(), next_retry_time=NULL, last_error=NULL
                  WHERE resume_id=?`,
                [hash, version, JSON.stringify(result), resume.id],
            );
            await connection.commit();
            return result;
        }
        if (config.replaceActors.length) {
            await connection.query(
                'DELETE FROM resume_product_function_detail WHERE resume_id=? AND create_by IN (?)',
                [resume.id, config.replaceActors],
            );
            await connection.query(
                'DELETE FROM resume_product_function WHERE resume_id=? AND create_by IN (?)',
                [resume.id, config.replaceActors],
            );
        }
        var productIds = trimCsv(result.product_ids, 1024);
        var productNames = trimCsv(result.product_names, 1024);
        var functionIds = trimCsv(result.function_ids, 1024);
        var functionNames = trimCsv(result.function_names, 1024);
        var hasResult = products.length > 0 || functions.length > 0;
        var parentId = crypto.createHash('sha256').update('rpf-parent-v1:' + resume.id).digest('hex');
        var primaryFunction = functions[0] || null;
        if (hasResult) {
            await connection.execute(
                `INSERT INTO resume_product_function (
                   id, create_by, create_time, update_by, update_time, resume_id,
                   product_ids, product_names, function_ids, function_names, function_id, function_name
                 ) VALUES (?, ?, NOW(), ?, NOW(), ?, ?, ?, ?, ?, ?, ?)`,
                [parentId, config.generatedBy, config.generatedBy, resume.id, productIds, productNames,
                 functionIds, functionNames, primaryFunction && primaryFunction.id,
                 primaryFunction && primaryFunction.functionName],
            );
        }
        for (var productIndex = 0; productIndex < products.length; productIndex++) {
            var product = products[productIndex];
            var productDetailId = crypto.createHash('sha256')
                .update('rpf-detail-v1:' + resume.id + ':PRODUCT:' + product.id).digest('hex');
            await connection.execute(
                `INSERT INTO resume_product_function_detail (
                   id, resume_product_function_id, resume_id, item_type, knowledge_id,
                   knowledge_name, sort_order, experience_rank, confidence, decision_source,
                   evidence, vector_score, rerank_score, create_by, create_time, update_by, update_time
                 ) VALUES (?, ?, ?, 'PRODUCT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, NOW())`,
                [productDetailId, parentId, resume.id, product.id, product.name,
                 productIndex, product.ranks[0] || null, product.confidence, product.decisionSource,
                 JSON.stringify(product.evidence || []), product.vectorScore, product.rerankScore,
                 config.generatedBy, config.generatedBy],
            );
        }
        for (var functionIndex = 0; functionIndex < functions.length; functionIndex++) {
            var item = functions[functionIndex];
            var functionDetailId = crypto.createHash('sha256')
                .update('rpf-detail-v1:' + resume.id + ':FUNCTION:' + item.id).digest('hex');
            await connection.execute(
                `INSERT INTO resume_product_function_detail (
                   id, resume_product_function_id, resume_id, item_type, knowledge_id,
                   knowledge_name, sort_order, experience_rank, confidence, decision_source,
                   evidence, vector_score, rerank_score, create_by, create_time, update_by, update_time
                 ) VALUES (?, ?, ?, 'FUNCTION', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, NOW())`,
                [functionDetailId, parentId, resume.id, item.id, item.name,
                 functionIndex, item.ranks[0] || null, item.confidence, item.decisionSource,
                 JSON.stringify(item.evidence || []), item.vectorScore, item.rerankScore,
                 config.generatedBy, config.generatedBy],
            );
        }
        await persistCareerProfile(connection, config, resume, hash, version, profile);
        var finalStatus = functions.length ? 'COMPLETED' : (products.length ? 'PRODUCT_ONLY' : 'NO_MATCH');
        await connection.execute(
            `UPDATE resume_product_function_parse_state
                SET source_hash=?, knowledge_version=?, status=?, result_json=?, processed_at=NOW(),
                    next_retry_time=NULL, last_error=NULL
              WHERE resume_id=?`,
            [hash, version, finalStatus, JSON.stringify(result), resume.id],
        );
        await connection.commit();
        return result;
    } catch (error) {
        await connection.rollback().catch(function() {});
        throw error;
    } finally {
        await connection.execute('SELECT RELEASE_LOCK(?)', [lockName]).catch(function() {});
        connection.release();
    }
}

async function processResume(pool, config, resumeId, snapshot, force) {
    var version = snapshot.version;
    var source = await loadResumeSource(pool, resumeId);
    if (!source) {
        await markTerminal(pool, resumeId, 'RESUME_NOT_FOUND', '简历不存在或已合并');
        return { skipped: true, reason: 'resume-not-found' };
    }
    var queries = buildExperienceQueries(source.resume, source.works, config.queryMaxChars);
    var hash = sourceHash(resumeId, queries);
    var previous = await stateForResume(pool, resumeId);
    var [profileRows] = await pool.execute(
        'SELECT profile_version FROM resume_career_profile WHERE resume_id=? LIMIT 1',
        [String(resumeId)],
    );
    var hasCurrentProfile = profileRows.length
        && String(profileRows[0].profile_version || '') === CAREER_PROFILE_VERSION;
    var completedStatuses = config.dryRun
        ? ['COMPLETED', 'PRODUCT_ONLY', 'NO_MATCH', 'MANUAL_PRESERVED',
            'NO_FUNCTION_MATCH', 'DRY_RUN_COMPLETED', 'DRY_RUN_NO_FUNCTION_MATCH']
        : ['COMPLETED', 'PRODUCT_ONLY', 'NO_MATCH', 'MANUAL_PRESERVED', 'NO_FUNCTION_MATCH'];
    if (!force && hasCurrentProfile && previous && previous.source_hash === hash && previous.knowledge_version === version
        && completedStatuses.includes(previous.status)) {
        return { skipped: true, reason: 'unchanged' };
    }
    await markProcessing(pool, source.resume, hash, version);
    var state = await stateForResume(pool, resumeId);
    try {
        if (!queries.length) {
            var empty = await persistResult(pool, config, source.resume, hash, version, [], [],
                buildCareerProfile(source, queries, [], [], []));
            return { skipped: false, products: 0, functions: 0, result: empty };
        }
        config = esConfig(config);
        var productTexts = queries.map(function(query) { return query.productQuery || query.query; });
        var functionTexts = queries.map(function(query) { return query.functionQuery || query.query; });
        var embedded = await Promise.all([
            embedTexts(config, productTexts),
            embedTexts(config, functionTexts),
        ]);
        var productVectors = embedded[0];
        var functionVectors = embedded[1];
        var productIndex = config.esProductIndex;
        var functionIndex = config.esFunctionIndex;
        var searchedGroups = await Promise.all(queries.map(async function(query, queryIndex) {
            var results = await Promise.all([
                searchKnowledgeByVector(config, productIndex, query.productQuery || query.query, productVectors[queryIndex]),
                searchKnowledgeByVector(config, functionIndex, query.functionQuery || query.query, functionVectors[queryIndex]),
            ]);
            results[0] = await rerankResults(config, query.productQuery || query.query, results[0], 'product');
            results[1] = await rerankResults(config, query.functionQuery || query.query, results[1], 'function');
            return {
                rank: query.rank,
                weight: query.weight,
                query: query.query,
                productQuery: query.productQuery || query.query,
                functionQuery: query.functionQuery || query.query,
                productResults: results[0],
                functionResults: results[1],
            };
        }));
        var groups = [];
        groups.push(...searchedGroups);
        var products = aggregateCandidates(groups.map(function(group) {
            return { ...group, results: group.productResults };
        }), 'product', config);
        var functions = aggregateCandidates(groups.map(function(group) {
            return { ...group, results: group.functionResults };
        }), 'function', config);
        var profile = buildCareerProfile(source, queries, groups, products, functions);
        var persisted = await persistResult(pool, config, source.resume, hash, version, products, functions, profile);
        return { skipped: false, products: products.length, functions: functions.length, result: persisted };
    } catch (error) {
        await markFailed(pool, resumeId, error, Number(state && state.attempt_count || 1));
        throw error;
    }
}

async function recoverStaleProcessing(pool, config) {
    await pool.execute(
        `UPDATE resume_product_function_parse_state
            SET status='FAILED', attempt_count=GREATEST(attempt_count-1, 0),
                next_retry_time=NOW(), last_error='Worker中断，恢复超时PROCESSING任务'
          WHERE status='PROCESSING'
            AND update_time < TIMESTAMPADD(MINUTE, -?, NOW())`,
        [config.processingTimeoutMinutes],
    );
}

async function retryPending(pool, config, snapshot, shouldStop) {
    if (!config.retryBatchSize) return 0;
    var version = snapshot.version;
    var limit = Math.trunc(config.retryBatchSize);
    var [rows] = await pool.execute(
        `SELECT resume_id FROM resume_product_function_parse_state
          WHERE status='FAILED' AND attempt_count < ? AND next_retry_time <= NOW()
          ORDER BY (status='FAILED') DESC, update_time, resume_id LIMIT ${limit}`,
        [config.maxAttempts],
    );
    for (var row of rows) {
        if (shouldStop && shouldStop()) break;
        try {
            var result = await processResume(pool, config, row.resume_id, snapshot);
            console.log('[rpf-worker] retry ok resume_id=' + row.resume_id + ' result=' + JSON.stringify(result));
        } catch (error) {
            console.error('[rpf-worker] retry failed resume_id=' + row.resume_id + ' error=' + error.message);
        }
    }
    return rows.length;
}

async function runCycle(pool, config, shouldStop) {
    var snapshot = await knowledgeSnapshot(pool, config);
    await recoverStaleProcessing(pool, config);
    await retryPending(pool, config, snapshot, shouldStop);
    var rows = await scanUpdatedResumes(pool, config);
    for (var row of rows) {
        if (shouldStop && shouldStop()) break;
        try {
            var result = await processResume(pool, config, row.id, snapshot);
            console.log('[rpf-worker] processed resume_id=' + row.id + ' result=' + JSON.stringify(result));
        } catch (error) {
            console.error('[rpf-worker] failed resume_id=' + row.id + ' error=' + error.message);
        } finally {
            await advanceCursor(pool, row);
        }
    }
    return rows.length;
}

function delay(ms) {
    return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

async function start() {
    var config = workerConfig();
    var pool = createPool();
    var lockConnection = await pool.getConnection();
    var stopping = false;
    function stop() { stopping = true; }
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    try {
        var [lockRows] = await lockConnection.execute('SELECT GET_LOCK(?, 0) AS acquired', [WORKER_NAME]);
        if (Number(lockRows[0].acquired) !== 1) throw new Error('已有增量Worker实例在运行');
        await ensureTables(pool, config);
        var snapshot = await knowledgeSnapshot(pool, config);
        console.log('[rpf-worker] started dry_run=' + config.dryRun + ' scan_batch=' + config.scanBatchSize
            + ' lookback_minutes=' + config.initialLookbackMinutes + ' settle_seconds=' + config.settleSeconds
            + ' knowledge_version=' + snapshot.databaseVersion);
        do {
            var count = await runCycle(pool, config, function() { return stopping; });
            if (config.once) break;
            if (!count) await delay(config.pollIntervalMs);
        } while (!stopping);
    } finally {
        await lockConnection.execute('SELECT RELEASE_LOCK(?)', [WORKER_NAME]).catch(function() {});
        lockConnection.release();
        await pool.end();
    }
}

if (require.main === module) {
    start().catch(function(error) {
        console.error('[rpf-worker] fatal:', error);
        process.exitCode = 1;
    });
}

module.exports = {
    aggregateCandidates,
    buildCareerProfile,
    buildExperienceQueries,
    compactForMatch,
    createPool,
    functionName,
    functionPath,
    knowledgeSnapshot,
    processResume,
    qualifyCandidate,
    sourceHash,
    trimCsv,
    policyVersion,
    workerConfig,
};
