// throttle/monitor_api.js
// 监控数据聚合 API -- 独立进程, 端口 3101
//
// 端点:
//   GET /health                  -> ok
//   GET /stats/throttle          -> 代理 gateway:3100/stats
//   GET /stats/vllm              -> 解析 vLLM:8003/metrics
//   GET /stats/resume?window=10m -> 调 python 查 sqlite
//   GET /stats/all?window=10m    -> 一次性聚合上面三个
//   GET /feedback                -> 打分反馈查看页
//   GET /api/score-feedback      -> 打分反馈列表
//
// 全部带 CORS 头, monitor.html 跨域访问

const http = require('http');
const fs = require('fs');
const { execFile } = require('child_process');
const path = require('path');
const { createRequire } = require('module');

const PORT             = parseInt(process.env.MONITOR_API_PORT || '3101', 10);
const GATEWAY_BASE     = process.env.GATEWAY_BASE || 'http://127.0.0.1:3100';
const VLLM_BASE        = process.env.VLLM_BASE_URL || 'http://127.0.0.1:8003';
const WEB_BASE         = process.env.WEB_BASE_URL || 'http://127.0.0.1:3000';
const STATS_PY         = path.join(__dirname, 'resume_stats.py');
const MONITOR_HTML     = path.join(__dirname, '..', 'web', 'monitor.html');
const SCORE_FEEDBACK_HTML = path.join(__dirname, '..', 'web', 'score_feedback.html');
const ALLOWED_ORIGINS   = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const STATS_CACHE_TTL  = 4000;   // 4s 缓存 (sqlite 查询有成本)
const STATS_TIMEOUT_MS = 8000;

// ===== MySQL (复用 web 依赖, 避免 throttle 单独 npm install) =====
let mysql = null;
let mysqlPool = null;
try {
    const webRequire = createRequire(path.join(__dirname, '..', 'web', 'server.js'));
    mysql = webRequire('mysql2/promise');
} catch (e) {
    console.error('[feedback] mysql2 unavailable:', e.message);
}

function hasMysqlEnv() {
    return !!(process.env.MYSQL_HOST && process.env.MYSQL_USER && process.env.MYSQL_PASSWORD && process.env.MYSQL_DATABASE);
}

function getMysqlPool() {
    if (!mysql) throw new Error('mysql2 unavailable');
    if (!hasMysqlEnv()) throw new Error('mysql env missing');
    if (!mysqlPool) {
        mysqlPool = mysql.createPool({
            host: process.env.MYSQL_HOST,
            port: parseInt(process.env.MYSQL_PORT || '3306', 10),
            user: process.env.MYSQL_USER,
            password: process.env.MYSQL_PASSWORD,
            database: process.env.MYSQL_DATABASE,
            charset: 'utf8mb4',
            waitForConnections: true,
            connectionLimit: 3,
            queueLimit: 0,
            dateStrings: true,
        });
        console.log('[feedback] mysql pool enabled');
    }
    return mysqlPool;
}

// ===== sqlite 查询缓存 =====
const cache = new Map();  // key=window, value={ts, data}

function getResumeStats(window) {
    return new Promise((resolve, reject) => {
        const now = Date.now();
        const cached = cache.get(window);
        if (cached && (now - cached.ts) < STATS_CACHE_TTL) {
            return resolve(cached.data);
        }
        execFile('python3', [STATS_PY, window], {timeout: STATS_TIMEOUT_MS}, (err, stdout, stderr) => {
            if (err) {
                console.error(`[resume_stats] ${window}:`, err.message, stderr);
                return reject(err);
            }
            try {
                const data = JSON.parse(stdout);
                cache.set(window, {ts: now, data});
                resolve(data);
            } catch (e) {
                reject(e);
            }
        });
    });
}

// ===== 调下游 HTTP =====
function fetchJSON(url, timeout = 3000) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const req = http.request({
            hostname: u.hostname, port: u.port, path: u.pathname + u.search,
            method: 'GET', timeout,
        }, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        req.end();
    });
}

function fetchText(url, timeout = 3000) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const req = http.request({
            hostname: u.hostname, port: u.port, path: u.pathname + u.search,
            method: 'GET', timeout,
        }, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => resolve(data));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
        req.end();
    });
}

async function getThrottleStats() {
    try {
        return await fetchJSON(`${GATEWAY_BASE}/stats`);
    } catch (e) {
        return {error: `gateway unreachable: ${e.message}`};
    }
}

async function getVllmStats() {
    try {
        const text = await fetchText(`${VLLM_BASE}/metrics`);
        const g = re => { const m = text.match(re); return m ? parseFloat(m[1]) : 0; };
        return {
            running:     g(/vllm:num_requests_running\{[^}]*\}\s+([\d.]+)/),
            waiting:     g(/vllm:num_requests_waiting\{[^}]*\}\s+([\d.]+)/),
            kvUsage:     g(/vllm:kv_cache_usage_perc\{[^}]*\}\s+([\d.e+-]+)/),
            preemptions: g(/vllm:num_preemptions_total\{[^}]*\}\s+([\d.e+]+)/),
            prefixCacheQueries: g(/vllm:prefix_cache_queries_total\{[^}]*\}\s+([\d.e+]+)/),
            prefixCacheHits:    g(/vllm:prefix_cache_hits_total\{[^}]*\}\s+([\d.e+]+)/),
        };
    } catch (e) {
        return {error: `vllm unreachable: ${e.message}`};
    }
}

// ===== score_feedback helpers =====
function clampInt(value, def, min, max) {
    const n = parseInt(value || '', 10);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, n));
}

function parseNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function validDateLike(value) {
    if (!value) return null;
    const s = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + ' 00:00:00';
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s)) return s.replace('T', ' ');
    return null;
}

function placeholders(n) {
    return Array.from({length: n}, () => '?').join(',');
}

function uniqIds(rows, key) {
    return Array.from(new Set(rows.map(r => r[key]).filter(Boolean).map(v => String(v))));
}

function redactText(text) {
    if (!text) return '';
    let s = String(text);
    s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]');
    s = s.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[PHONE]');
    s = s.replace(/(?<!\d)\d{17}[0-9Xx](?!\d)/g, '[ID_CARD]');
    s = s.replace(/(?:微信|wechat|WeChat|wx|WX)[:：\s]*[A-Za-z0-9_\-]{5,}/g, '微信:[WECHAT]');
    s = s.replace(/(?:QQ|qq)[:：\s]*\d{5,12}/g, 'QQ:[QQ]');
    return s;
}

function redactAndLimit(value, maxChars) {
    const s = redactText(typeof value === 'string' ? value : JSON.stringify(value || '', null, 2));
    return {
        text: s.length > maxChars ? s.slice(0, maxChars) : s,
        truncated: s.length > maxChars,
    };
}

function parseJSONMaybe(value) {
    if (!value || typeof value !== 'string') return value || null;
    try { return JSON.parse(value); } catch (e) { return value; }
}

function compactMatchResult(value) {
    const parsed = parseJSONMaybe(value);
    if (!parsed || typeof parsed !== 'object') return null;
    const pick = {};
    ['finalScore', 'score', 'matchScore', 'level', 'summary', 'reason', 'conclusion', 'decision'].forEach(k => {
        if (parsed[k] !== undefined) pick[k] = parsed[k];
    });
    return Object.keys(pick).length ? pick : null;
}

function buildFeedbackFilters(params, opts) {
    const where = [];
    const values = [];
    const since = validDateLike(params.get('since'));
    const until = validDateLike(params.get('until'));
    const type = (params.get('type') || '').trim();
    const projectId = (params.get('projectId') || '').trim();
    const resumeId = (params.get('resumeId') || '').trim();
    const matchId = (params.get('matchId') || '').trim();
    const q = (params.get('q') || '').trim().slice(0, 100);
    const minScore = parseNumber(params.get('minScore'));
    const maxScore = parseNumber(params.get('maxScore'));

    if (since) { where.push('sf.create_time >= ?'); values.push(since); }
    if (until) { where.push('sf.create_time <= ?'); values.push(until); }
    if (type && ['like', 'dislike'].includes(type)) { where.push('sf.feedback_type = ?'); values.push(type); }
    if (projectId) { where.push('sf.project_id = ?'); values.push(projectId); }
    if (resumeId) { where.push('sf.resume_id = ?'); values.push(resumeId); }
    if (matchId) { where.push('sf.match_id = ?'); values.push(matchId); }
    if (q) { where.push('sf.feedback_content LIKE ?'); values.push('%' + q + '%'); }
    if (minScore !== null) { where.push('pmr.match_score >= ?'); values.push(minScore); opts.joinScore = true; }
    if (maxScore !== null) { where.push('pmr.match_score <= ?'); values.push(maxScore); opts.joinScore = true; }
    return {where, values, filters: {since, until, type, projectId, resumeId, matchId, q, minScore, maxScore}};
}

function mapFeedbackRow(row, matchById, projectById) {
    const mid = String(row.match_id || '');
    const pid = String(row.project_id || '');
    const m = matchById[mid] || {};
    const p = projectById[pid] || {};
    const matchScore = m.match_score === undefined || m.match_score === null ? null : Number(m.match_score);
    return {
        feedbackId: row.feedback_id,
        createdAt: row.create_time,
        feedbackType: row.feedback_type,
        feedbackContent: row.feedback_content || '',
        matchId: row.match_id,
        projectId: row.project_id,
        resumeId: row.resume_id,
        userId: row.user_id,
        createBy: row.create_by,
        matchScore,
        matchSummary: compactMatchResult(m.match_result),
        project: {
            name: p.project_name || '',
            jobTitle: p.project_job_title || p.job_title || '',
            industry: p.industry || '',
            product: p.product || '',
            functionLabel: p.function_label || '',
        },
    };
}

async function hydrateFeedback(pool, rows) {
    const matchIds = uniqIds(rows, 'match_id');
    const projectIds = uniqIds(rows, 'project_id');
    const matchById = {};
    const projectById = {};

    if (matchIds.length) {
        const [matches] = await pool.execute(
            `SELECT id, match_score, match_result FROM project_match_result WHERE id IN (${placeholders(matchIds.length)})`,
            matchIds,
        );
        matches.forEach(m => { matchById[String(m.id)] = m; });
    }

    if (projectIds.length) {
        const [projects] = await pool.execute(
            `SELECT
                p.id AS project_id,
                p.name AS project_name,
                p.job_title AS project_job_title,
                j.job_title, j.industry, j.product, j.function_label
             FROM project p
             LEFT JOIN jd_summary j ON p.jd_id = j.id
             WHERE p.id IN (${placeholders(projectIds.length)})`,
            projectIds,
        );
        projects.forEach(p => { projectById[String(p.project_id)] = p; });
    }

    return {matchById, projectById};
}

async function listScoreFeedback(params) {
    const pool = getMysqlPool();
    const limit = clampInt(params.get('limit'), 50, 1, 200);
    const offset = clampInt(params.get('offset'), 0, 0, 100000);
    const opts = {joinScore: false};
    const {where, values, filters} = buildFeedbackFilters(params, opts);
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const joinSql = opts.joinScore ? 'LEFT JOIN project_match_result pmr ON pmr.id = sf.match_id' : '';

    const [rows] = await pool.execute(
        `SELECT
            sf.id AS feedback_id,
            sf.create_by,
            sf.create_time,
            sf.match_id,
            sf.project_id,
            sf.resume_id,
            sf.user_id,
            sf.feedback_type,
            sf.feedback_content
         FROM score_feedback sf
         ${joinSql}
         ${whereSql}
         ORDER BY sf.create_time DESC
         LIMIT ${limit + 1} OFFSET ${offset}`,
        values,
    );

    const slice = rows.slice(0, limit);
    const {matchById, projectById} = await hydrateFeedback(pool, slice);
    return {
        data: slice.map(r => mapFeedbackRow(r, matchById, projectById)),
        page: {limit, offset, count: slice.length, hasMore: rows.length > limit},
        filters,
        generatedAt: new Date().toISOString(),
    };
}

function buildJdText(row) {
    const lines = [];
    if (row.company_name) lines.push('公司名称：' + row.company_name);
    if (row.job_title) lines.push('职位名称：' + row.job_title);
    if (row.department) lines.push('需求部门：' + row.department);
    if (row.work_location) lines.push('工作城市：' + row.work_location);
    if (row.rank_level) lines.push('职级：' + row.rank_level);
    const must = [];
    if (row.industry) must.push('行业：' + row.industry);
    if (row.product) must.push('产品：' + row.product);
    if (row.min_experience_year !== null && row.min_experience_year !== undefined) must.push('最低工作年限：' + row.min_experience_year);
    if (row.max_experience_year !== null && row.max_experience_year !== undefined) must.push('最高工作年限：' + row.max_experience_year);
    if (row.education_level) must.push('学历要求：' + row.education_level);
    if (row.education_major) must.push('专业要求：' + row.education_major);
    if (row.job_response) must.push('工作职责：' + row.job_response);
    if (row.must_have) must.push('原始要求：' + row.must_have);
    let out = '【职位信息】\n' + lines.join('\n');
    if (must.length) out += '\n\n【硬性要求】\n' + must.join('\n');
    if (row.prefer) out += '\n\n【加分项】\n' + row.prefer;
    if (row.target_company) out += '\n\n【目标公司】\n' + row.target_company;
    return out;
}

async function getScoreFeedbackDetail(params) {
    const id = (params.get('id') || '').trim();
    if (!id) {
        const err = new Error('missing id');
        err.statusCode = 400;
        throw err;
    }
    const pool = getMysqlPool();
    const [rows] = await pool.execute(
        `SELECT
            sf.id AS feedback_id,
            sf.create_by,
            sf.create_time,
            sf.match_id,
            sf.project_id,
            sf.resume_id,
            sf.user_id,
            sf.feedback_type,
            sf.feedback_content
         FROM score_feedback sf
         WHERE sf.id = ?
         LIMIT 1`,
        [id],
    );
    if (!rows.length) {
        const err = new Error('not found');
        err.statusCode = 404;
        throw err;
    }
    const row = rows[0];
    const [matches] = await pool.execute('SELECT id, match_score, match_result FROM project_match_result WHERE id = ? LIMIT 1', [row.match_id]);
    const [projects] = await pool.execute(
        `SELECT
            p.id AS project_id,
            p.name AS project_name,
            p.job_title AS project_job_title,
            j.company_name, j.job_title, j.department, j.work_location,
            j.industry, j.product, j.min_experience_year, j.max_experience_year,
            j.education_level, j.education_major, j.job_response, j.must_have,
            j.prefer, j.target_company, j.rank_level, j.function_label
         FROM project p
         LEFT JOIN jd_summary j ON p.jd_id = j.id
         WHERE p.id = ?
         LIMIT 1`,
        [row.project_id],
    );
    const [resumes] = await pool.execute('SELECT resume_id, raw_resume_content FROM resume_detail WHERE resume_id = ? LIMIT 1', [row.resume_id]);
    const m = matches[0] || {};
    const p = projects[0] || {};
    const resume = resumes[0] || {};
    const matchResult = redactAndLimit(m.match_result || '', 6000);
    const resumePreview = redactAndLimit(resume.raw_resume_content || '', 1800);

    return {
        data: {
            feedbackId: row.feedback_id,
            createdAt: row.create_time,
            feedbackType: row.feedback_type,
            feedbackContent: row.feedback_content || '',
            matchId: row.match_id,
            projectId: row.project_id,
            resumeId: row.resume_id,
            userId: row.user_id,
            createBy: row.create_by,
            matchScore: m.match_score === undefined || m.match_score === null ? null : Number(m.match_score),
            matchSummary: compactMatchResult(m.match_result),
            matchResultPreview: matchResult,
            project: {
                name: p.project_name || '',
                jobTitle: p.project_job_title || p.job_title || '',
                industry: p.industry || '',
                product: p.product || '',
                functionLabel: p.function_label || '',
                jdText: buildJdText(p),
            },
            resumePreview: {
                available: !!resume.raw_resume_content,
                redacted: true,
                truncated: resumePreview.truncated,
                text: resumePreview.text,
            },
        },
        generatedAt: new Date().toISOString(),
    };
}

async function getScoreFeedbackSummary(params) {
    const pool = getMysqlPool();
    const opts = {joinScore: false};
    const {where, values, filters} = buildFeedbackFilters(params, opts);
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const joinSql = opts.joinScore ? 'LEFT JOIN project_match_result pmr ON pmr.id = sf.match_id' : '';
    const [byTypeRows] = await pool.execute(
        `SELECT sf.feedback_type, COUNT(*) AS cnt
         FROM score_feedback sf
         ${joinSql}
         ${whereSql}
         GROUP BY sf.feedback_type`,
        values,
    );
    const [topRows] = await pool.execute(
        `SELECT sf.project_id, COUNT(*) AS total,
                SUM(CASE WHEN sf.feedback_type='like' THEN 1 ELSE 0 END) AS likes,
                SUM(CASE WHEN sf.feedback_type='dislike' THEN 1 ELSE 0 END) AS dislikes
         FROM score_feedback sf
         ${joinSql}
         ${whereSql}
         GROUP BY sf.project_id
         ORDER BY total DESC
         LIMIT 10`,
        values,
    );
    const projectIds = topRows.map(r => r.project_id).filter(Boolean).map(String);
    const projectById = {};
    if (projectIds.length) {
        const [projects] = await pool.execute(
            `SELECT id AS project_id, name AS project_name FROM project WHERE id IN (${placeholders(projectIds.length)})`,
            projectIds,
        );
        projects.forEach(p => { projectById[String(p.project_id)] = p; });
    }
    const byType = {};
    let total = 0;
    byTypeRows.forEach(r => {
        const cnt = Number(r.cnt || 0);
        byType[r.feedback_type || 'unknown'] = cnt;
        total += cnt;
    });
    return {
        total,
        byType,
        topProjects: topRows.map(r => ({
            projectId: r.project_id,
            projectName: (projectById[String(r.project_id)] || {}).project_name || '',
            total: Number(r.total || 0),
            like: Number(r.likes || 0),
            dislike: Number(r.dislikes || 0),
        })),
        filters,
        generatedAt: new Date().toISOString(),
    };
}

// ===== HTTP server =====
// CORS 白名单: ALLOWED_ORIGINS 环境变量(逗号分隔); 未配置时只允许与本服务同主机名的来源
function originAllowed(origin, hostHeader) {
    if (!origin) return false;
    if (ALLOWED_ORIGINS.includes('*')) return true;
    if (ALLOWED_ORIGINS.includes(origin)) return true;
    if (ALLOWED_ORIGINS.length) return false;
    try {
        const hostname = new URL(origin).hostname;
        const selfHost = String(hostHeader || '').split(':')[0];
        return hostname === selfHost || hostname === 'localhost' || hostname === '127.0.0.1';
    } catch (e) {
        return false;
    }
}

function cors(req, res) {
    const origin = req.headers.origin;
    if (originAllowed(origin, req.headers.host)) {
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('vary', 'Origin');
    }
    res.setHeader('access-control-allow-methods', 'GET,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type');
}

function sendJSON(res, statusCode, data, noStore) {
    const headers = {'content-type': 'application/json; charset=utf-8'};
    if (noStore) headers['cache-control'] = 'no-store';
    res.writeHead(statusCode, headers);
    res.end(JSON.stringify(data));
}

function sendFeedbackError(res, e) {
    const status = e.statusCode || (String(e.message).includes('mysql') || String(e.message).includes('env') ? 503 : 500);
    const msg = status === 400 ? e.message : status === 404 ? 'not found' : 'feedback query failed';
    if (status >= 500) console.error('[feedback]', e.message);
    sendJSON(res, status, {error: msg}, true);
}

const server = http.createServer(async (req, res) => {
    cors(req, res);
    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    const u = new URL(req.url, `http://${req.headers.host}`);
    const p = u.pathname;

    if (p.startsWith('/api/score-feedback') && req.method !== 'GET') {
        return sendJSON(res, 405, {error: 'method not allowed'}, true);
    }

    if (p === '/health') {
        return res.end('ok\n');
    }

    if (p === '/stats/throttle') {
        const data = await getThrottleStats();
        res.setHeader('content-type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify(data));
    }

    if (p === '/stats/vllm') {
        const data = await getVllmStats();
        res.setHeader('content-type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify(data));
    }

    if (p === '/stats/resume') {
        const window = u.searchParams.get('window') || '10m';
        try {
            const data = await getResumeStats(window);
            res.setHeader('content-type', 'application/json; charset=utf-8');
            return res.end(JSON.stringify(data));
        } catch (e) {
            res.writeHead(500, {'content-type': 'application/json'});
            return res.end(JSON.stringify({error: e.message}));
        }
    }

    if (p === '/stats/all') {
        const window = u.searchParams.get('window') || '10m';
        const [throttle, vllm, resume] = await Promise.all([
            getThrottleStats(),
            getVllmStats(),
            getResumeStats(window).catch(e => ({error: e.message})),
        ]);
        res.setHeader('content-type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify({throttle, vllm, resume, generatedAt: new Date().toISOString()}));
    }

    if (p === '/api/score-feedback') {
        try {
            const data = await listScoreFeedback(u.searchParams);
            return sendJSON(res, 200, data, true);
        } catch (e) {
            return sendFeedbackError(res, e);
        }
    }

    if (p === '/api/score-feedback/detail') {
        try {
            const data = await getScoreFeedbackDetail(u.searchParams);
            return sendJSON(res, 200, data, true);
        } catch (e) {
            return sendFeedbackError(res, e);
        }
    }

    if (p === '/api/score-feedback/summary') {
        try {
            const data = await getScoreFeedbackSummary(u.searchParams);
            return sendJSON(res, 200, data, true);
        } catch (e) {
            return sendFeedbackError(res, e);
        }
    }

    // ===== score_feedback.html (内部只读反馈查看页) =====
    if (p === '/feedback' || p === '/score-feedback' || p === '/score-feedback.html') {
        try {
            const html = fs.readFileSync(SCORE_FEEDBACK_HTML, 'utf8');
            res.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'});
            return res.end(html);
        } catch (e) {
            res.writeHead(500); return res.end('cannot read score_feedback.html: ' + e.message);
        }
    }

    // ===== monitor.html (同源访问, 避免跨端口) =====
    if (p === '/monitor' || p === '/monitor.html' || p === '/') {
        try {
            const html = fs.readFileSync(MONITOR_HTML, 'utf8');
            res.setHeader('content-type', 'text/html; charset=utf-8');
            return res.end(html);
        } catch (e) {
            res.writeHead(500); return res.end('cannot read monitor.html: ' + e.message);
        }
    }

    // ===== /api/monitor 反代到 web/server.js (vLLM + GPU 数据) =====
    if (p === '/api/monitor') {
        try {
            const data = await fetchJSON(`${WEB_BASE}/api/monitor`, 5000);
            res.setHeader('content-type', 'application/json; charset=utf-8');
            return res.end(JSON.stringify(data));
        } catch (e) {
            res.writeHead(502, {'content-type': 'application/json'});
            return res.end(JSON.stringify({error: 'web upstream: ' + e.message}));
        }
    }

    res.writeHead(404, {'content-type': 'application/json'});
    res.end(JSON.stringify({error: 'not found', tried: p}));
});

server.listen(PORT, process.env.MONITOR_BIND_HOST || '0.0.0.0', () => {
    console.log(`[${new Date().toISOString()}] monitor api listening on :${PORT}`);
    console.log(`  gateway: ${GATEWAY_BASE}`);
    console.log(`  vllm:    ${VLLM_BASE}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT',  () => server.close(() => process.exit(0)));
