import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, atomicWrite } from '../core/config.js';
import { MODELS, getModel } from '../core/canonical.js';
import { ApiError } from '../core/errors.js';
import { OAuthManager } from '../upstream/oauth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

/** Turn a raw upstream error string (often a JSON blob) into a short human message. */
export function cleanErrorMessage(raw) {
  if (!raw) return null;
  let text = String(raw);
  try {
    const j = JSON.parse(text);
    if (j && typeof j === 'object') {
      if (typeof j.error === 'string') text = j.error;
      else if (typeof j.error?.message === 'string') text = j.error.message;
      else if (typeof j.message === 'string') text = j.message;
      else if (typeof j.errorCode === 'string') text = j.errorCode;
    }
  } catch { /* not JSON */ }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 160 ? text.slice(0, 157) + '…' : text;
}

export async function handlePanel(req, res, ctx) {
  const { pathname, url, log, readBody, sendJson } = ctx;

  if (pathname.startsWith('/panel/api/') || pathname === '/panel/oauth/callback') {
    try {
      return await panelApi(req, res, pathname, url, ctx);
    } catch (err) {
      log?.error?.('panel api error', err);
      return sendJson(res, err.status || 500, { error: err.message || 'panel error' });
    }
  }

  if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }

  // SPA routes -> index.html
  const spaRoutes = ['/', '/accounts', '/tokens', '/models', '/docs'];
  let file = spaRoutes.includes(pathname) ? 'index.html' : pathname.replace(/^\/+/, '');
  const safe = path.resolve(PUBLIC_DIR, file);
  if (!safe.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  try {
    const data = await fs.readFile(safe);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(safe)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    return res.end(data);
  } catch {
    try {
      const data = await fs.readFile(path.join(PUBLIC_DIR, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(data);
    } catch { res.writeHead(404); return res.end('not found'); }
  }
}

function escHtml(v) { return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function getOAuth(ctx) {
  let m = ctx.oauthState?.manager || null;
  if (!m) {
    m = new OAuthManager({
      appUrl: ctx.config.upstream,
      proxyBase: ctx.proxyBaseRef?.value || ctx.proxyBase || `http://${ctx.config.host === '0.0.0.0' ? '127.0.0.1' : ctx.config.host}:${ctx.config.port}`,
      logger: ctx.log,
      accountManager: ctx.accounts,
      client: ctx.bridge?.client || null
    });
    if (ctx.oauthState) ctx.oauthState.manager = m; else ctx.oauthState = { manager: m };
  }
  return m;
}

async function panelApi(req, res, pathname, url, ctx) {
  const { accounts, tokens, config, readBody, sendJson, log, bridge } = ctx;
  const method = req.method;
  const route = pathname.startsWith('/panel/api/') ? pathname.slice('/panel/api'.length) : pathname.slice('/panel'.length);

  // ---------- OAuth callback (browser redirect from Supabase) ----------
  if (route === '/oauth/callback' && method === 'GET') {
    const code = url.searchParams.get('code');
    const stateParam = url.searchParams.get('state');
    const err = url.searchParams.get('error_description') || url.searchParams.get('error');
    const oauth = getOAuth(ctx);
    let result;
    if (err) { oauth.status = { state: 'error', error: err, updatedAt: Date.now() }; result = { ok: false, error: err }; }
    else if (!code) { result = { ok: false, error: 'Missing authorization code' }; }
    else result = await oauth.handleCallback(code, stateParam);
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Perch Proxy</title></head><body style="font-family:system-ui;padding:40px;text-align:center"><h2>${result.ok ? 'Signed in' : 'Sign-in failed'}</h2><p>${escHtml(result.ok ? 'You can close this tab and return to the Perch Proxy panel.' : (result.error || 'Unknown error'))}</p><script>setTimeout(()=>window.close(),1500)</script></body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  // ---------- OAuth start / status ----------
  if (route === '/oauth/start' && method === 'POST') {
    const body = await readBody(req, 1024 * 1024);
    try {
      const oauth = getOAuth(ctx);
      return sendJson(res, 200, await oauth.start(body.provider || 'google'));
    } catch (err) {
      return sendJson(res, 200, { ok: false, error: err.message });
    }
  }
  if (route === '/oauth/status' && method === 'GET') {
    return sendJson(res, 200, getOAuth(ctx).getStatus());
  }

  // ---------- state ----------
  if (route === '/state' && method === 'GET') {
    const list = accounts.list();
    const ready = accounts.candidates().length;
    const ordered = [...list].sort((a, b) => a.priority - b.priority);
    return sendJson(res, 200, {
      version: VERSION,
      uptime: Math.floor((Date.now() - bridge.startedAt) / 1000),
      config: {
        host: config.host, port: config.port, upstream: config.upstream, dataDir: config.dataDir,
        loopbackAuth: config.loopbackAuth, reasoningFormat: config.reasoningFormat,
        accountStrategy: config.accountStrategy, bufferMs: config.bufferMs, heartbeatMs: config.heartbeatMs
      },
      health: { status: list.length === 0 || ready > 0 ? 'Ready' : 'Degraded', ready, total: list.length },
      accounts: list.map((a) => ({
        ...a,
        statusDetail: cleanErrorMessage(a.statusDetail),
        lastError: a.lastError ? { ...a.lastError, message: cleanErrorMessage(a.lastError.message) } : null
      })),
      failoverOrder: ordered.filter((a) => a.enabled).map((a) => ({ id: a.id, label: a.label, status: a.status })),
      tokens: tokens.list(),
      models: MODELS,
      stats: accounts.stats
    });
  }

  // ---------- accounts ----------
  if (route === '/accounts' && method === 'POST') {
    const body = await readBody(req, 1024 * 1024);
    const acc = await accounts.add(body);
    try { await accounts.refreshAccount(acc); } catch { /* keep account even if refresh fails */ }
    return sendJson(res, 200, accounts.view(acc));
  }

  if (route.startsWith('/accounts/')) {
    const parts = route.split('/').filter(Boolean);
    const id = parts[1];
    const action = parts[2];
    if (method === 'DELETE' && !action) { await accounts.remove(id); return sendJson(res, 200, { ok: true }); }
    if (method === 'POST' && action === 'primary') return sendJson(res, 200, await accounts.makePrimary(id));
    if (method === 'POST' && action === 'move') {
      const body = await readBody(req, 1024 * 1024);
      return sendJson(res, 200, await accounts.movePriority(id, body.direction));
    }
    if (method === 'POST' && action === 'refresh') {
      const acc = accounts.get(id);
      if (!acc) throw new ApiError(404, 'not_found', 'account not found');
      await accounts.refreshAccount(acc).catch((e) => { if (e.status !== 401) throw e; });
      return sendJson(res, 200, accounts.view(acc));
    }
    if (method === 'POST' && action === 'reset') {
      const acc = accounts.get(id);
      if (!acc) throw new ApiError(404, 'not_found', 'account not found');
      return sendJson(res, 200, await accounts.reset(id));
    }
    if (method === 'PATCH' && !action) {
      const body = await readBody(req, 1024 * 1024);
      const patch = {};
      for (const k of ['enabled', 'priority', 'label', 'accessToken', 'refreshToken', 'expiresAt']) if (body[k] !== undefined) patch[k] = body[k];
      const out = await accounts.update(id, patch);
      if (!out) throw new ApiError(404, 'not_found', 'account not found');
      return sendJson(res, 200, out);
    }
  }

  if (route === '/accounts/refresh-all' && method === 'POST') {
    return sendJson(res, 200, { results: await accounts.refreshAll() });
  }

  // ---------- tokens ----------
  if (route === '/tokens' && method === 'POST') {
    const body = await readBody(req, 1024 * 1024);
    return sendJson(res, 200, await tokens.create(body));
  }
  if (route.startsWith('/tokens/')) {
    const parts = route.split('/').filter(Boolean);
    const id = parts[1];
    const action = parts[2];
    if (method === 'DELETE' && !action) { await tokens.remove(id); return sendJson(res, 200, { ok: true }); }
    if (method === 'POST' && action === 'rotate') return sendJson(res, 200, await tokens.rotate(id));
    if (method === 'GET' && action === 'reveal') {
      const key = tokens.reveal(id);
      return sendJson(res, 200, { key });
    }
    if (method === 'PATCH' && !action) {
      const body = await readBody(req, 1024 * 1024);
      const out = await tokens.update(id, body);
      if (!out) throw new ApiError(404, 'not_found', 'token not found');
      return sendJson(res, 200, out);
    }
  }

  // ---------- config ----------
  if (route === '/config' && method === 'PATCH') {
    const body = await readBody(req, 1024 * 1024);
    let file = {};
    try { file = JSON.parse(await fs.readFile(config.configPath, 'utf8')); } catch { file = {}; }
    for (const k of ['loopbackAuth', 'reasoningFormat', 'accountStrategy', 'bufferMs']) {
      if (body[k] !== undefined) {
        if (k === 'reasoningFormat' && !['field', 'tag'].includes(body[k])) continue;
        if (k === 'accountStrategy' && !['failover', 'primary'].includes(body[k])) continue;
        file[k] = body[k];
        config[k] = body[k];
      }
    }
    await atomicWrite(config.configPath, file);
    return sendJson(res, 200, { ok: true, config: { loopbackAuth: config.loopbackAuth, reasoningFormat: config.reasoningFormat, accountStrategy: config.accountStrategy, bufferMs: config.bufferMs } });
  }

  // ---------- test live ----------
  if (route === '/test' && method === 'POST') {
    const body = await readBody(req, 1024 * 1024);
    const api = body.api || 'openai';
    const model = getModel(body.model)?.id || MODELS[0].id;
    const key = body.tokenId ? (tokens.reveal(body.tokenId) || null) : (tokens.list().find((t) => t.enabled)?.key || null);
    const path = api === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';
    const payload = api === 'anthropic'
      ? { model, max_tokens: 32, messages: [{ role: 'user', content: 'Reply with OK' }] }
      : { model, max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'Reply with OK' }] };
    const start = Date.now();
    const r = await fetch(`http://127.0.0.1:${config.port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120000)
    });
    const text = await r.text();
    return sendJson(res, 200, { ok: r.ok, status: r.status, latencyMs: Date.now() - start, body: text.slice(0, 2000) });
  }

  throw new ApiError(404, 'not_found', 'panel endpoint not found');
}
