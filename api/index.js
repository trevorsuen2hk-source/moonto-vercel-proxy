const TARGET = process.env.TARGET_API_URL || '';
const REAL = process.env.API_KEY || '';
const PUB = process.env.PUBLIC_KEY || '';
const ORIGIN = process.env.ALLOWED_ORIGIN || '*';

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

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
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
        TARGET_API_URL_set: !!TARGET,
        API_KEY_set: !!REAL,
        PUBLIC_KEY_set: !!PUB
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

  if (p === '/proxy' || p.indexOf('/proxy/') === 0) {
    if (!PUB) return send(res, { ok: false, error: { code: 'PUBLIC_KEY_MISSING', message: 'set PUBLIC_KEY first' } }, 503);
    if (!TARGET) return send(res, { ok: false, error: { code: 'TARGET_API_URL_MISSING', message: 'set TARGET_API_URL first' } }, 503);
    if (!REAL) return send(res, { ok: false, error: { code: 'API_KEY_MISSING', message: 'set API_KEY first' } }, 503);

    const au = req.headers.authorization || '';
    let tk = au.slice(0, 7).toLowerCase() === 'bearer ' ? au.slice(7).trim() : au.trim();
    if (!tk) tk = req.headers['x-moon-token'] || '';
    if (!tk) tk = u.searchParams.get('_token') || '';
    u.searchParams.delete('_token');
    if (tk !== PUB) {
      return send(res, { ok: false, error: { code: 'INVALID_PUBLIC_KEY', message: 'bad public key' } }, 401);
    }

    let target;
    try {
      target = new URL(TARGET);
    } catch (e) {
      return send(res, { ok: false, error: { code: 'BAD_TARGET_URL', message: 'invalid TARGET_API_URL' } }, 500);
    }

    let sfx = p === '/proxy' ? '' : p.slice(7);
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

    const body = m === 'POST' ? await readBody(req) : undefined;
    try {
      const up = await fetch(target.toString(), { method: m, headers: headers, body: body });
      const txt = await up.text();
      // 原样透传上游响应：保留 OpenAI 原生结构（choices / data 在顶层），
      // 这样标准 OpenAI SDK 与各类客户端无需解包即可直接使用。
      res.statusCode = up.status;
      Object.keys(CORS).forEach((k) => res.setHeader(k, CORS[k]));
      const upCt = up.headers.get('content-type');
      res.setHeader('Content-Type', upCt || 'application/json');
      return res.end(txt);
    } catch (e) {
      return send(res, { ok: false, error: { code: 'UPSTREAM_ERROR', message: 'upstream failed' } }, 502);
    }
  }

  return send(res, { ok: false, error: { code: 'NOT_FOUND', message: 'unknown path' } }, 404);
};
