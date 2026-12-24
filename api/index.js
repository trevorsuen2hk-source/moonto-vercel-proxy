// ============================================================================
// Moonto API Relay · 多上游分流 + 真流式 + 鉴权/积分/封禁（Vercel Serverless，零依赖）
// ----------------------------------------------------------------------------
// 环境变量：
//   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN   共享数据库（启用多用户模式）
//   TARGET_API_URL + API_KEY                            默认上游 id=or（兼容旧配置）
//   UPSTREAM_<ID>_URL + UPSTREAM_<ID>_KEY                额外上游，如 UPSTREAM_OC_URL
//   PUBLIC_KEY                                          单 key 模式回滚备用
//   ALLOWED_ORIGIN                                      CORS，默认 *
//   ROUTES_CACHE_MS                                     路由表缓存毫秒，默认 0（实时）
//   FETCH_TIMEOUT_MS                                    上游超时毫秒，默认 55000
// ============================================================================

// ---------- Upstash Redis REST 客户端 ----------
const REST_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';

function enabled() {
  return !!(REST_URL && REST_TOKEN);
}
function headers() {
  return { 'Authorization': 'Bearer ' + REST_TOKEN, 'Content-Type': 'application/json' };
}
async function cmd(...args) {
  const r = await fetch(REST_URL, { method: 'POST', headers: headers(), body: JSON.stringify(args) });
  const j = await r.json();
  if (j && j.error) throw new Error(String(j.error));
  return j ? j.result : null;
}
async function pipeline(commands) {
  const r = await fetch(REST_URL + '/pipeline', { method: 'POST', headers: headers(), body: JSON.stringify(commands) });
  const arr = await r.json();
  return Array.isArray(arr) ? arr.map((x) => (x && x.error) ? null : (x ? x.result : null)) : [];
}

// 原子扣积分 + 密钥级累计额度校验：
//   -1 = 用户积分不足；-2 = 该密钥额度已用尽；>=0 = 扣减后用户新余额
//   KEYS[1]=user:{uid}:credits  KEYS[2]=keyused:{token}
//   ARGV[1]=本次消耗  ARGV[2]=该密钥额度上限（0=不限）
const SPEND_LUA =
  "-- moonto:spend:v3;" +
  "local c=tonumber(redis.call('GET',KEYS[1]) or '0');" +
  "local need=tonumber(ARGV[1]);" +
  "if c<need then return -1 end;" +
  "local quota=tonumber(ARGV[2] or '0');" +
  "if quota>0 then" +
  "  local used=tonumber(redis.call('GET',KEYS[2]) or '0');" +
  "  if used+need>quota then return -2 end;" +
  "  redis.call('SET',KEYS[2],used+need);" +
  "end;" +
  "local v=c-need;" +
  "redis.call('SET',KEYS[1],v);" +
  "return v";

async function keyOwner(token) { if (!token) return null; return await cmd('GET', 'key:' + token); }
async function keyStatus(token) { return await cmd('GET', 'keystatus:' + token); }
// 密钥级可配置设定：{ rpm, expireAt, models, ipAllow }；不存在或为空表示不限制（向后兼容）
async function keyConfig(token) {
  if (!token) return {};
  try {
    const v = await cmd('GET', 'keycfg:' + token);
    return v ? (JSON.parse(v) || {}) : {};
  } catch (e) { return {}; }
}
async function userStatus(userId) { return await cmd('GET', 'user:' + userId + ':status'); }
async function ipBan(ip) { if (!ip) return null; return await cmd('GET', 'ipban:' + ip); }
async function modelPrice(model) {
  const v = await cmd('GET', 'model:' + model + ':price');
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
// 权威白名单：只认 models:active SET；为空表示尚未初始化，绝不退回上游全量
async function activeAllowlist() {
  try {
    const set = await cmd('SMEMBERS', 'models:active');
    if (Array.isArray(set)) return set.map(String);
  } catch (e) {}
  return [];
}
async function spendCredits(userId, token, cost, quota) {
  const res = await cmd('EVAL', SPEND_LUA, 2,
    'user:' + userId + ':credits', 'keyused:' + (token || ''),
    String(cost), String(quota || 0));
  return Number(res);
}
// 退款：同时把该密钥的累计已用额度减回（下限 0），避免失败请求白占额度
const REFUND_LUA =
  "-- moonto:refund:v3;" +
  "local c=tonumber(redis.call('GET',KEYS[1]) or '0');" +
  "local d=tonumber(ARGV[1]);" +
  "local v=c+d; if v<0 then v=0 end;" +
  "redis.call('SET',KEYS[1],v);" +
  "local used=tonumber(redis.call('GET',KEYS[2]) or '0');" +
  "local u=used-d; if u<0 then u=0 end;" +
  "redis.call('SET',KEYS[2],u);" +
  "return v";
async function refundCredits(userId, token, cost) {
  try {
    await cmd('EVAL', REFUND_LUA, 2,
      'user:' + userId + ':credits', 'keyused:' + (token || ''), String(cost));
  } catch (e) {}
}
async function logUsage(entry) {
  try {
    await cmd('LPUSH', 'usagelog', JSON.stringify(entry));
    await cmd('LTRIM', 'usagelog', 0, 999);
  } catch (e) {}
}
// 多上游路由表：{ "对外模型ID": "上游ID" | ["上游ID",...] | [{up,model},...] }
// 也兼容数组元素为对象：{ "up": "oc", "model": "上游真实模型ID" }，用于模型 ID 翻译。
let _routesCache = null, _routesAt = 0;
const ROUTES_CACHE_MS = Math.max(0, Number(process.env.ROUTES_CACHE_MS || 0));
async function getRoutes() {
  if (ROUTES_CACHE_MS > 0 && _routesCache && Date.now() - _routesAt < ROUTES_CACHE_MS) return _routesCache;
  try {
    const v = await cmd('GET', 'routes');
    _routesCache = v ? JSON.parse(v) : {};
    _routesAt = Date.now();
    return _routesCache;
  } catch (e) {
    return _routesCache || {};
  }
}
const up = {
  enabled, cmd, pipeline, keyOwner, keyStatus, keyConfig, userStatus, ipBan, modelPrice,
  activeAllowlist, spendCredits, refundCredits, logUsage, getRoutes,
};

// ---------- 上游定义（凭据只在环境变量，不进 Redis） ----------
const UPSTREAMS = {};
const DEFAULT_URL = process.env.TARGET_API_URL || '';
const DEFAULT_KEY = process.env.API_KEY || '';
if (DEFAULT_URL) UPSTREAMS['or'] = { url: DEFAULT_URL, key: DEFAULT_KEY };
for (const k of Object.keys(process.env)) {
  const m = /^UPSTREAM_([A-Z0-9_]+)_URL$/.exec(k);
  if (!m) continue;
  const id = m[1].toLowerCase();
  const url = String(process.env[k] || '').trim();
  const key = String(process.env['UPSTREAM_' + m[1] + '_KEY'] || '').trim();
  if (url) UPSTREAMS[id] = { url, key };
}
const UPSTREAM_IDS = Object.keys(UPSTREAMS);
const DEFAULT_UP = UPSTREAMS['or'] ? 'or' : (UPSTREAM_IDS[0] || '');
const MULTI = up.enabled();
const PUB = process.env.PUBLIC_KEY || '';
const ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const FETCH_TIMEOUT_MS = Math.max(1000, Number(process.env.FETCH_TIMEOUT_MS || 55000));

const EXPOSE_HEADERS = 'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, OpenAI-Processing-Time';
const CORS = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Moon-Token, X-Requested-With, Accept, OpenAI-Organization, OpenAI-Project, X-Stainless-OS, X-Stainless-Arch, X-Stainless-Runtime, X-Stainless-Runtime-Version, X-Stainless-Package-Version, X-Stainless-Lang, X-Stainless-Retry-Count, X-Stainless-Timeout',
  'Access-Control-Expose-Headers': EXPOSE_HEADERS,
};

function send(res, data, status) {
  res.statusCode = status;
  Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}
function oaiError(res, status, message, code) {
  return send(res, { error: { message, type: 'invalid_request_error', code: code || 'invalid_request_error' } }, status);
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
function tokenFrom(req, u) {
  const au = req.headers.authorization || '';
  let t = au.slice(0, 7).toLowerCase() === 'bearer ' ? au.slice(7).trim() : au.trim();
  if (!t) t = req.headers['x-moon-token'] || '';
  if (!t) t = u.searchParams.get('_token') || '';
  u.searchParams.delete('_token');
  return t;
}

// 带超时的 fetch；调用方必须在 finally 里调 done() 释放定时器（流式需等流结束）
function fetchTimed(url, opts) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  const p = fetch(url, Object.assign({}, opts, { signal: ac.signal }));
  return { p, done: () => clearTimeout(timer) };
}

// IPv4 精确匹配与 CIDR 匹配，用于密钥级 IP 白名单
function ipToInt(s) {
  const p = String(s || '').split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const o of p) {
    if (!/^\d{1,3}$/.test(o)) return null;
    const v = Number(o);
    if (v > 255) return null;
    n = ((n << 8) | v) >>> 0;
  }
  return n;
}
function ipAllowed(ip, allow) {
  if (!Array.isArray(allow) || !allow.length) return true;
  const client = ipToInt(ip);
  for (const raw of allow) {
    const rule = String(raw || '').trim();
    if (!rule) continue;
    if (rule === ip) return true;
    const parts = rule.split('/');
    if (parts.length === 2 && client !== null) {
      const base = ipToInt(parts[0]);
      const bits = Number(parts[1]);
      if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((client & mask) === (base & mask)) return true;
    }
  }
  return false;
}

// 多用户鉴权 + 密钥级设定 + 白名单校验 + 积分预扣
async function authorize(req, u, body, allow, enforceAllowlist) {
  const token = tokenFrom(req, u);
  if (!token) return { error: [401, '缺少 API 密钥，请在 Authorization 头提供 sk-moon- 密钥', 'missing_api_key'] };

  let userId, keyState, cfgRaw;
  try {
    [userId, keyState, cfgRaw] = await Promise.all([up.keyOwner(token), up.keyStatus(token), up.keyConfig(token)]);
  } catch (e) {
    return { error: [503, '数据库暂时不可用，请稍后重试', 'db_unavailable'] };
  }
  if (!userId) return { error: [401, 'API 密钥无效或已禁用', 'invalid_api_key'] };
  if (keyState && String(keyState) !== 'active') return { error: [401, 'API 密钥已禁用', 'key_disabled'] };
  const cfg = cfgRaw && typeof cfgRaw === 'object' ? cfgRaw : {};

  // 密钥级过期时间：纯日期按当日 23:59:59Z 到期，留空则永不过期
  if (cfg.expireAt) {
    const rawExp = String(cfg.expireAt).trim();
    const exp = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(rawExp) ? rawExp + 'T23:59:59Z' : rawExp);
    if (Number.isFinite(exp) && Date.now() > exp) {
      return { error: [401, 'API 密钥已过期，请到控制台重新创建', 'key_expired'] };
    }
  }

  let userState;
  try { userState = await up.userStatus(userId); }
  catch (e) { return { error: [503, '数据库暂时不可用，请稍后重试', 'db_unavailable'] }; }
  if (userState && (String(userState) === 'banned' || String(userState) === 'deleted')) {
    return { error: [403, '账号已被封禁，API 访问已停用', 'account_banned'] };
  }

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '';
  if (ip) {
    try { const ban = await up.ipBan(ip); if (ban) return { error: [403, 'IP 已被封禁', 'ip_banned'] }; }
    catch (e) {}
  }
  // 密钥级 IP 白名单：留空不限制；启用后需命中精确 IP 或 CIDR
  if (!ipAllowed(ip, cfg.ipAllow)) {
    return { error: [403, '当前 IP 不在该密钥的白名单内', 'ip_not_allowed'] };
  }

  const model = body && typeof body.model === 'string' ? body.model : '';
  // 密钥级可用模型白名单（与全局上架白名单取交集），留空不限制
  if (model && Array.isArray(cfg.models) && cfg.models.length && !cfg.models.includes(model)) {
    return { error: [403, '该密钥无权调用此模型', 'key_model_not_allowed'] };
  }
  // 模型白名单校验：只有上架模型可调用；白名单为空时拒绝一切业务调用（绝不泄露全量）
  if (enforceAllowlist && model) {
    if (!allow.length) return { error: [503, '模型目录尚未初始化，请联系管理员', 'catalog_empty'] };
    if (!allow.includes(model)) return { error: [403, '该模型未上架或已下架', 'model_unavailable'] };
  }

  // 密钥级 RPM 限制：按自然分钟计数，校验放在扣积分之前，避免限流还扣费
  const rpm = Math.max(0, Math.floor(Number(cfg.rpm) || 0));
  if (rpm > 0) {
    const minute = Math.floor(Date.now() / 60000);
    const rk = 'keyrpm:' + token + ':' + minute;
    let n = 0;
    try {
      n = Number(await up.cmd('INCR', rk));
      if (n === 1) await up.cmd('EXPIRE', rk, 90);
    } catch (e) {}
    if (n > rpm) return { error: [429, '该密钥每分钟请求数已达上限（' + rpm + ' RPM）', 'key_rate_limited'] };
  }

  const quota = Math.max(0, Number(cfg.quota) || 0);
  let cost = 0;
  if (model) { try { cost = await up.modelPrice(model); } catch (e) { cost = 0; } }
  // 单次任务消耗上限：指定模型的单独上限优先，否则用所有模型统一上限；免费模型(cost=0)不受限
  const modelCap = cfg.modelMaxCost && typeof cfg.modelMaxCost === 'object'
    ? Number(cfg.modelMaxCost[model])
    : 0;
  const cap = Number.isFinite(modelCap) && modelCap > 0
    ? modelCap
    : Math.max(0, Number(cfg.maxCost) || 0);
  if (cap > 0 && cost > cap) {
    return { error: [402, '本次调用需消耗 ' + cost + ' 积分，超过该密钥设定的单次上限 ' + cap + ' 积分', 'key_cost_cap_exceeded'] };
  }
  let charged = false;
  if (cost > 0) {
    let left;
    try { left = await up.spendCredits(userId, token, cost, quota); }
    catch (e) { return { error: [503, '积分系统暂时不可用，请稍后重试', 'db_unavailable'] }; }
    if (left === -2) return { error: [402, '该密钥额度已用尽（上限 ' + quota + ' 积分），请到控制台调整或新建密钥', 'key_quota_exceeded'] };
    if (left < 0) return { error: [402, '积分不足，请到控制台获取积分', 'insufficient_credits'] };
    charged = true;
  }
  return { userId, cost, charged, model, ip, token, quota };
}

// 兼容多种路径前缀：/proxy、/v1、/proxy/v1、/v1/proxy
function relaySuffix(path) {
  for (const pre of ['/proxy/v1', '/v1/proxy', '/proxy', '/v1']) {
    if (path === pre) return '';
    if (path.indexOf(pre + '/') === 0) return path.slice(pre.length);
  }
  return null;
}

// 根据路由表解析某模型的有序候选上游列表
function resolveCandidates(model, routes) {
  let entry = routes && routes[model];
  if (entry === undefined) entry = DEFAULT_UP;
  let items;
  if (typeof entry === 'string') items = [entry];
  else if (Array.isArray(entry)) items = entry;
  else if (entry && typeof entry === 'object') items = [entry];
  else items = [DEFAULT_UP];

  const out = [];
  for (const it of items) {
    const id = typeof it === 'string' ? it : (it.up || it.id || DEFAULT_UP);
    const def = UPSTREAMS[id];
    if (!def) continue;
    const targetModel = (it && typeof it === 'object' && it.model) ? it.model : model;
    out.push({ id, url: def.url, key: def.key, model: targetModel });
  }
  return out;
}

// 平均供应：用 Redis 原子 INCR 做轮询起点，把列表旋转，保证多实例间也均匀
async function rotateCandidates(cands, model) {
  if (cands.length <= 1) return cands;
  let start = 0;
  try {
    const n = await up.cmd('INCR', 'route:rr:' + model);
    start = ((Number(n) - 1) % cands.length + cands.length) % cands.length;
  } catch (e) {
    start = Math.floor(Math.random() * cands.length);
  }
  return cands.slice(start).concat(cands.slice(0, start));
}

function buildTargetUrl(baseUrl, sfx, u) {
  const t = new URL(String(baseUrl).replace(/\/+$/, ''));
  let tp = t.pathname.replace(/\/+$/, '');
  let s = String(sfx || '').replace(/^\/+/, '');
  t.pathname = s ? (tp + '/' + s) : tp;
  // 跳过 Vercel rewrite / 应用内部参数，避免严格校验的上游（如 Gemini）因未知 query 报 400
  u.searchParams.forEach((v, k) => {
    if (k === 'path' || k === '__path' || k === '_token') return;
    t.searchParams.append(k, v);
  });
  return t.toString();
}

function makeBody(bodyBuf, model, candModel) {
  if (model === candModel || !bodyBuf) return bodyBuf;
  try {
    const o = JSON.parse(bodyBuf.toString());
    o.model = candModel;
    return Buffer.from(JSON.stringify(o));
  } catch (e) { return bodyBuf; }
}

function makeHeaders(req, key) {
  const h = {};
  if (key) h['Authorization'] = 'Bearer ' + key;
  const ct = req.headers['content-type'];
  if (ct) h['Content-Type'] = ct;
  return h;
}

// 真流式转发：逐块写出，不缓冲整个响应（SSE 边生成边到客户端）
async function streamOut(upResp, res) {
  res.statusCode = upResp.status;
  Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
  const ct = upResp.headers.get('content-type');
  if (ct) res.setHeader('Content-Type', ct);
  ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset'].forEach((h) => {
    const v = upResp.headers.get(h);
    if (v) res.setHeader(h, v);
  });
  const body = upResp.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    let aborted = false;
    const onClose = () => { aborted = true; try { reader.cancel(); } catch (e) {} };
    res.on('close', onClose);
    try {
      while (true) {
        const r = await reader.read();
        if (r.done || aborted) break;
        if (!res.writableEnded) res.write(Buffer.from(r.value));
      }
    } finally {
      res.removeListener('close', onClose);
      try { reader.releaseLock(); } catch (e) {}
    }
    if (!res.writableEnded) res.end();
  } else {
    const txt = await upResp.text();
    if (!res.writableEnded) res.end(txt);
  }
}

// GET /models：合并所有上游的模型元数据，按白名单输出对外 ID（不扣积分）
async function serveModels(req, res, u, allow) {
  const routes = await up.getRoutes();
  const allowSet = new Set(allow);
  const catalog = new Map();
  await Promise.all(UPSTREAM_IDS.map(async (id) => {
    const def = UPSTREAMS[id];
    const url = buildTargetUrl(def.url, 'models', u);
    const t = fetchTimed(url, { method: 'GET', headers: makeHeaders(req, def.key) });
    try {
      const r = await t.p;
      if (!r.ok) return;
      const j = await r.json();
      if (Array.isArray(j.data)) {
        for (const one of j.data) {
          if (one && one.id) catalog.set(id + '|' + String(one.id), one);
        }
      }
    } catch (e) {}
    finally { t.done(); }
  }));

  const data = allow.map((wid) => {
    const items = resolveCandidates(wid, routes);
    // 优先用首个候选的上游真实 ID 取元数据；取不到则用最小对象兜底，保证列表不空
    for (const c of items) {
      const meta = catalog.get(c.id + '|' + c.model);
      if (meta) return Object.assign({}, meta, { id: wid });
    }
    for (const [key, meta] of catalog.entries()) {
      if (key.split('|')[1] === wid) return Object.assign({}, meta, { id: wid });
    }
    return { id: wid, object: 'model', created: 0, owned_by: 'moonto' };
  });
  return send(res, { object: 'list', data }, 200);
}

// 通用转发（含 chat/completions）：多候选轮询 + 429/5xx failover + 真流式 + 积分退还
async function serveRelay(req, res, u, m, sfx, bodyBuf, body, ctx, routes, allow) {
  const model = body && typeof body.model === 'string' ? body.model : '';
  let cands = resolveCandidates(model, routes);
  if (!cands.length) {
    if (ctx && ctx.charged) await refundCredits(ctx.userId, ctx.token, ctx.cost);
    return oaiError(res, 503, '没有可用的上游供应商', 'no_upstream');
  }
  cands = await rotateCandidates(cands, model);

  let lastStatus = 502, lastBody = null, lastCt = null, lastHeaders = null;
  let doneFlag = false;

  for (const cand of cands) {
    const url = buildTargetUrl(cand.url, sfx, u);
    const cb = makeBody(bodyBuf, model, cand.model);
    const t = fetchTimed(url, { method: m, headers: makeHeaders(req, cand.key), body: m === 'GET' ? undefined : cb });
    let upResp;
    try {
      upResp = await t.p;
    } catch (e) {
      t.done();
      lastStatus = 502;
      continue; // 网络错误 → 试下一家
    }

    if (!upResp.ok) {
      // 429 / 5xx / 4xx：记录并尝试下一家；最后一家则原样透传
      lastStatus = upResp.status;
      lastCt = upResp.headers.get('content-type');
      lastHeaders = upResp.headers;
      try { lastBody = await upResp.text(); } catch (e) { lastBody = null; }
      t.done();
      continue;
    }

    // 成功响应：真流式转发
    try {
      await streamOut(upResp, res);
      t.done();
      doneFlag = true;
      if (ctx && ctx.charged) {
        await logUsage({ at: new Date().toISOString(), userId: ctx.userId, model, cost: ctx.cost, ok: true, status: upResp.status, upstream: cand.id });
      }
      break;
    } catch (e) {
      t.done();
      if (res.headersSent) { // 已开始写出，无法重试
        doneFlag = true;
        if (ctx && ctx.charged) await refundCredits(ctx.userId, ctx.token, ctx.cost);
        break;
      }
      lastStatus = 502;
      continue;
    }
  }

  if (doneFlag) return;

  // 全部候选失败：退还积分，透传最后一个上游的原始错误（保留 OpenAI 错误结构）
  if (ctx && ctx.charged) {
    await refundCredits(ctx.userId, ctx.token, ctx.cost);
    await logUsage({ at: new Date().toISOString(), userId: ctx.userId, model, cost: ctx.cost, ok: false, status: lastStatus });
  }
  res.statusCode = lastStatus;
  Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
  res.setHeader('Content-Type', lastCt || 'application/json');
  if (lastHeaders) {
    ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset'].forEach((h) => {
      const v = lastHeaders.get(h);
      if (v) res.setHeader(h, v);
    });
  }
  return res.end(lastBody || JSON.stringify({ error: { message: '上游请求失败，请稍后重试', type: 'upstream_error', code: 'upstream_error' } }));
}

module.exports = async function handler(req, res) {
  const u = new URL(req.url || '/', 'http://localhost');
  const m = (req.method || 'GET').toUpperCase();
  const qp = req.query && req.query.__path;
  let p = (Array.isArray(qp) ? qp[0] : qp) || u.pathname;
  u.searchParams.delete('__path');
  while (p.length > 1 && p.charAt(p.length - 1) === '/') p = p.slice(0, -1);

  if (m === 'OPTIONS') {
    Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
    res.statusCode = 204;
    return res.end();
  }
  if (m !== 'GET' && m !== 'POST') {
    return send(res, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'only GET and POST' } }, 405);
  }

  if (p === '/' || p === '/health') {
    return send(res, {
      ok: true,
      status: 200,
      data: {
        service: 'moonto-vercel-proxy',
        mode: MULTI ? 'multi-user' : 'single-key',
        upstreams: UPSTREAM_IDS,
        default_upstream: DEFAULT_UP,
        UPSTASH_set: up.enabled(),
        TARGET_API_URL_set: !!DEFAULT_URL,
        API_KEY_set: !!DEFAULT_KEY,
        PUBLIC_KEY_set: !!PUB,
      }
    }, 200);
  }

  if (p === '/echo') {
    if (m === 'GET') {
      const q = {};
      u.searchParams.forEach((v, k) => { q[k] = v; });
      return send(res, { ok: true, status: 200, data: { method: m, query: q } }, 200);
    }
    const b = await readBody(req);
    try { return send(res, { ok: true, status: 200, data: { method: m, body: JSON.parse(b.toString()) } }, 200); }
    catch (e) { return send(res, { ok: false, error: { code: 'INVALID_JSON', message: 'body must be JSON' } }, 400); }
  }

  const relayPath = relaySuffix(p);
  if (relayPath !== null) {
    if (!UPSTREAM_IDS.length) return send(res, { ok: false, error: { code: 'NO_UPSTREAM', message: 'set TARGET_API_URL or UPSTREAM_*_URL' } }, 503);

    const bodyBuf = m === 'POST' ? await readBody(req) : undefined;
    let body = null;
    if (bodyBuf && bodyBuf.length) {
      try { body = JSON.parse(bodyBuf.toString()); } catch (e) { body = null; }
    }
    let sfx = relayPath;
    while (sfx.charAt(0) === '/') sfx = sfx.slice(1);

    const allow = MULTI ? await up.activeAllowlist() : [];
    let ctx = null;
    if (MULTI) {
      ctx = await authorize(req, u, body, allow, true);
      if (ctx.error) return oaiError(res, ctx.error[0], ctx.error[1], ctx.error[2]);
    } else {
      if (!PUB) return send(res, { ok: false, error: { code: 'PUBLIC_KEY_MISSING', message: 'set PUBLIC_KEY first' } }, 503);
      const token = tokenFrom(req, u);
      if (token !== PUB) return oaiError(res, 401, 'bad public key', 'invalid_api_key');
    }

    const routes = await up.getRoutes();

    // GET /models（含 /v1/models 等别名）：按白名单输出，不扣积分
    if (m === 'GET' && sfx === 'models' && !allow.length) {
      // 单 key 模式或白名单未初始化：返回空列表，绝不透传全量
      if (!MULTI) return send(res, { object: 'list', data: [] }, 200);
      return oaiError(res, 503, '模型目录尚未初始化，请联系管理员', 'catalog_empty');
    }
    if (m === 'GET' && sfx === 'models') {
      return await serveModels(req, res, u, allow);
    }

    return await serveRelay(req, res, u, m, sfx, bodyBuf, body, ctx, routes, allow);
  }

  return send(res, { ok: false, error: { code: 'NOT_FOUND', message: 'unknown path' } }, 404);
};
module.exports.config = { maxDuration: 60 };
