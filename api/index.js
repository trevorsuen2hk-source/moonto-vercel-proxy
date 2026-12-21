// Upstash Redis REST 客户端（零依赖，使用全局 fetch）
// 仅当 UPSTASH_REDIS_REST_URL 与 UPSTASH_REDIS_REST_TOKEN 都配置时启用。
const REST_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REST_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || '');

function enabled() {
  return !!(REST_URL && REST_TOKEN);
}

function headers() {
  return { 'Authorization': 'Bearer ' + REST_TOKEN, 'Content-Type': 'application/json' };
}

// 单命令：POST REST_URL，body 为 ["CMD", arg1, ...]
async function cmd(...args) {
  const r = await fetch(REST_URL, { method: 'POST', headers: headers(), body: JSON.stringify(args) });
  const j = await r.json();
  if (j && j.error) throw new Error(String(j.error));
  return j ? j.result : null;
}

// 批量命令：POST REST_URL/pipeline，body 为二维数组；返回 result 数组
async function pipeline(commands) {
  const r = await fetch(REST_URL + '/pipeline', { method: 'POST', headers: headers(), body: JSON.stringify(commands) });
  const arr = await r.json();
  return Array.isArray(arr) ? arr.map((x) => (x && x.error) ? null : (x ? x.result : null)) : [];
}

// 原子扣积分脚本：余额不足返回 -1，足够则扣减并返回新余额
// 积分下限为 0：余额 < 需求量时一律拒绝，绝不为负。
const SPEND_LUA =
  "local c=tonumber(redis.call('GET',KEYS[1]) or '0');" +
  "local need=tonumber(ARGV[1]);" +
  "if c<need then return -1 end;" +
  "redis.call('DECRBY',KEYS[1],need);" +
  "return c-need";

// ---------- 高层封装 ----------

// 查 key 归属：key:{key} 存 userId；返回 null 表示无效
async function keyOwner(token) {
  if (!token) return null;
  return await cmd('GET', 'key:' + token);
}

// 查 key 状态：disabled 的 key 直接拒绝
async function keyStatus(token) {
  return await cmd('GET', 'keystatus:' + token);
}

// 查用户状态：banned / deleted 拒绝
async function userStatus(userId) {
  return await cmd('GET', 'user:' + userId + ':status');
}

// 查 IP 封禁：返回原因或 null
async function ipBan(ip) {
  if (!ip) return null;
  return await cmd('GET', 'ipban:' + ip);
}

// 查模型单价（积分数）；不存在视为 0（免费）
async function modelPrice(model) {
  const v = await cmd('GET', 'model:' + model + ':price');
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// 对外可见的模型白名单（后台「上架」的模型 slug 集合）。
// 优先读 models:active SET；若为空（旧数据未 seed），退回用 model:*:price 的键推导。
async function activeModels() {
  try {
    const set = await cmd('SMEMBERS', 'models:active');
    if (Array.isArray(set) && set.length) return set.map(String);
  } catch (e) { /* 落到下面的兼容分支 */ }
  // 兼容旧数据：没有 models:active 时，从单价键推导（含所有上架过的模型）
  try {
    const keys = await cmd('KEYS', 'model:*:price');
    if (Array.isArray(keys)) {
      return keys.map((k) => String(k).replace(/^model:/, '').replace(/:price$/, ''));
    }
  } catch (e) {}
  return [];
}

// 原子扣积分：成功返回新余额，不足返回 -1
async function spendCredits(userId, cost) {
  const res = await cmd('EVAL', SPEND_LUA, 1, 'user:' + userId + ':credits', String(cost));
  return Number(res);
}

// 退还积分（上游失败 / 网络异常）
async function refundCredits(userId, cost) {
  await cmd('INCRBY', 'user:' + userId + ':credits', String(cost));
}

// 记录调用日志（可选）
async function logUsage(entry) {
  try {
    await cmd('LPUSH', 'usagelog', JSON.stringify(entry));
    await cmd('LTRIM', 'usagelog', 0, 999);
  } catch (e) { /* 日志失败不影响主流程 */ }
}
// 汇总为 up 对象，供下方主逻辑调用
const up = { enabled, cmd, pipeline, keyOwner, keyStatus, userStatus, ipBan, modelPrice, activeModels, spendCredits, refundCredits, logUsage };


const TARGET = process.env.TARGET_API_URL || '';
const REAL = process.env.API_KEY || '';
const PUB = process.env.PUBLIC_KEY || '';
const ORIGIN = process.env.ALLOWED_ORIGIN || '*';
// 多用户模式开关：配置了 Upstash 凭据即自动启用；否则退回单公开 Key 模式
const MULTI = up.enabled();

const CORS = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Moon-Token'
};

function send(res, data, status) {
  res.statusCode = status;
  Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}

// OpenAI 兼容错误体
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

// 多用户鉴权 + 积分检查。返回 {userId, cost} 或错误响应。
async function authorize(req, u, body) {
  const token = tokenFrom(req, u);
  if (!token) return { error: [401, '缺少 API 密钥，请在 Authorization 头提供 sk-moon- 密钥', 'missing_api_key'] };

  let userId, keyState, userState;
  try {
    [userId, keyState, userState] = await Promise.all([
      up.keyOwner(token),
      up.keyStatus(token),
      // keyOwner 拿到 userId 后才能查 user 状态，这里串行补查
      Promise.resolve(null),
    ]);
  } catch (e) {
    return { error: [503, '数据库暂时不可用，请稍后重试', 'db_unavailable'] };
  }
  if (!userId) return { error: [401, 'API 密钥无效或已禁用', 'invalid_api_key'] };
  if (keyState && String(keyState) !== 'active') return { error: [401, 'API 密钥已禁用', 'key_disabled'] };

  try {
    userState = await up.userStatus(userId);
  } catch (e) {
    return { error: [503, '数据库暂时不可用，请稍后重试', 'db_unavailable'] };
  }
  if (userState && (String(userState) === 'banned' || String(userState) === 'deleted')) {
    return { error: [403, '账号已被封禁，API 访问已停用', 'account_banned'] };
  }

  // IP 封禁
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '';
  if (ip) {
    try {
      const ban = await up.ipBan(ip);
      if (ban) return { error: [403, 'IP 已被封禁', 'ip_banned'] };
    } catch (e) { /* IP 查询失败不阻断 */ }
  }

  // 模型单价
  const model = body && typeof body.model === 'string' ? body.model : '';
  let cost = 0;
  if (model) {
    try { cost = await up.modelPrice(model); } catch (e) { cost = 0; }
  }

  // 原子扣积分（仅 chat/completions 且单价 > 0）
  let charged = false;
  if (cost > 0) {
    let left;
    try { left = await up.spendCredits(userId, cost); } catch (e) {
      return { error: [503, '积分系统暂时不可用，请稍后重试', 'db_unavailable'] };
    }
    if (left < 0) return { error: [402, '积分不足，请到控制台获取积分', 'insufficient_credits'] };
    charged = true;
  }

  return { userId, cost, charged, model, ip, token };
}

// 兼容多种路径前缀：/proxy（原）、/v1（行业标准）、/proxy/v1 与 /v1/proxy（部分客户端会自动补 /v1）
// 返回剥掉前缀后的剩余路径；不是代理路径则返回 null。
function relaySuffix(path) {
  for (const pre of ['/proxy/v1', '/v1/proxy', '/proxy', '/v1']) {
    if (path === pre) return ''
    if (path.indexOf(pre + '/') === 0) return path.slice(pre.length)
  }
  return null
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
        TARGET_API_URL_set: !!TARGET,
        API_KEY_set: !!REAL,
        PUBLIC_KEY_set: !!PUB,
        UPSTASH_set: up.enabled(),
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
    try {
      return send(res, { ok: true, status: 200, data: { method: m, body: JSON.parse(b.toString()) } }, 200);
    } catch (e) {
      return send(res, { ok: false, error: { code: 'INVALID_JSON', message: 'body must be JSON' } }, 400);
    }
  }

  const relayPath = relaySuffix(p)
  if (relayPath !== null) {
    if (!TARGET) return send(res, { ok: false, error: { code: 'TARGET_API_URL_MISSING', message: 'set TARGET_API_URL first' } }, 503);
    if (!REAL) return send(res, { ok: false, error: { code: 'API_KEY_MISSING', message: 'set API_KEY first' } }, 503);

    const bodyBuf = m === 'POST' ? await readBody(req) : undefined;
    let body = null;
    if (bodyBuf && bodyBuf.length) {
      try { body = JSON.parse(bodyBuf.toString()); } catch (e) { body = null; }
    }

    let ctx = null;

    if (MULTI) {
      // ---------- 多用户模式 ----------
      ctx = await authorize(req, u, body);
      if (ctx.error) return oaiError(res, ctx.error[0], ctx.error[1], ctx.error[2]);
    } else {
      // ---------- 单公开 Key 模式（兼容旧链路） ----------
      if (!PUB) return send(res, { ok: false, error: { code: 'PUBLIC_KEY_MISSING', message: 'set PUBLIC_KEY first' } }, 503);
      const token = tokenFrom(req, u);
      if (token !== PUB) return oaiError(res, 401, 'bad public key', 'invalid_api_key');
    }

    let target;
    try {
      target = new URL(TARGET);
    } catch (e) {
      return send(res, { ok: false, error: { code: 'BAD_TARGET_URL', message: 'invalid TARGET_API_URL' } }, 500);
    }

    let sfx = relayPath;
    while (sfx.charAt(0) === '/') sfx = sfx.slice(1);
    if (sfx) {
      let tp = target.pathname;
      while (tp.length > 1 && tp.charAt(tp.length - 1) === '/') tp = tp.slice(0, -1);
      target.pathname = tp + '/' + sfx;
    }
    u.searchParams.forEach((v, k) => target.searchParams.append(k, v));

    const headers = { 'Authorization': 'Bearer ' + REAL };
    const ct = req.headers['content-type'];
    if (ct) headers['Content-Type'] = ct;

    try {
      const upResp = await fetch(target.toString(), { method: m, headers: headers, body: bodyBuf });
      let txt = await upResp.text();

      // ---------- /models：只返回后台上架的白名单模型，不再全量透传上游 ----------
      if (m === 'GET' && sfx === 'models' && upResp.ok) {
        try {
          const allow = await up.activeModels();
          if (Array.isArray(allow) && allow.length) {
            const allowSet = new Set(allow.map(String));
            const obj = JSON.parse(txt);
            const all = Array.isArray(obj.data) ? obj.data : [];
            const filtered = all.filter((one) => one && allowSet.has(String(one.id)));
            txt = JSON.stringify({ object: 'list', data: filtered });
          }
        } catch (e) { /* 过滤失败则保留上游原样，避免 models 整体不可用 */ }
      }

      // 多用户模式下：上游失败则退还积分
      if (MULTI && ctx && ctx.charged && !upResp.ok) {
        try { await up.refundCredits(ctx.userId, ctx.cost); } catch (e) { /* 退还失败需人工介入 */ }
        try { await up.logUsage({ at: new Date().toISOString(), userId: ctx.userId, model: ctx.model, cost: ctx.cost, ok: false, status: upResp.status }); } catch (e) {}
      } else if (MULTI && ctx && ctx.charged) {
        try { await up.logUsage({ at: new Date().toISOString(), userId: ctx.userId, model: ctx.model, cost: ctx.cost, ok: true, status: upResp.status }); } catch (e) {}
      }

      // 原样透传上游响应：保留 OpenAI 原生结构（choices / data 在顶层）
      res.statusCode = upResp.status;
      Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
      const upCt = upResp.headers.get('content-type');
      res.setHeader('Content-Type', upCt || 'application/json');
      return res.end(txt);
    } catch (e) {
      // 网络异常同样退还积分
      if (MULTI && ctx && ctx.charged) {
        try { await up.refundCredits(ctx.userId, ctx.cost); } catch (e2) {}
      }
      return oaiError(res, 502, '上游请求失败：' + (e instanceof Error ? e.message : String(e)), 'upstream_error');
    }
  }

  return send(res, { ok: false, error: { code: 'NOT_FOUND', message: 'unknown path' } }, 404);
};
