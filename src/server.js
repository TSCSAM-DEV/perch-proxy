import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, VERSION } from './core/config.js';
import { createLogger, EventBus } from './core/logger.js';
import { ApiError, errorBody, errors } from './core/errors.js';
import { keepAlive, uid } from './core/util.js';
import { MODELS, resolveModel, getModel } from './core/canonical.js';
import { PerchClient } from './upstream/perch.js';
import { AccountManager } from './upstream/account-manager.js';
import { TokenManager } from './upstream/token-manager.js';
import { PerchBridge } from './upstream/bridge.js';
import { normalizeOpenAIRequest } from './adapters/inbound/openai.js';
import { normalizeAnthropicRequest } from './adapters/inbound/anthropic.js';
import { normalizeResponsesRequest } from './adapters/inbound/responses.js';
import { OpenAIStreamEncoder } from './adapters/outbound/openai.js';
import { AnthropicStreamEncoder } from './adapters/outbound/anthropic.js';
import { ResponsesStreamEncoder } from './adapters/outbound/responses.js';
import { countTokens } from './upstream/request-builder.js';
import { handlePanel } from './panel/api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function readBody(req, limitBytes) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw errors.badRequest('Request body too large', 'payload_too_large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw errors.badRequest('Invalid JSON body', 'invalid_json'); }
}

function sendJson(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    ...headers
  });
  res.end(data);
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, X-API-Key, Content-Type, Accept, anthropic-version, anthropic-beta, OpenAI-Beta, x-api-key');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function extractKey(req) {
  const auth = req.headers.authorization || '';
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const x = req.headers['x-api-key'];
  if (x) return String(x).trim();
  return null;
}

function isLoopback(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function flatModels() {
  return MODELS.map((m) => ({
    id: m.id,
    object: 'model',
    created: m.created,
    owned_by: 'perchai',
    name: m.name,
    display_name: m.display,
    description: `${m.display} via Perch AI`,
    context_length: m.context_window,
    max_output_tokens: m.max_output_tokens,
    reasoning_efforts: m.reasoning_efforts,
    supported_parameters: ['tools', 'tool_choice', 'response_format', 'max_tokens', 'temperature', 'top_p', 'stop', 'stream', 'reasoning_effort', 'thinking'],
    capabilities: { tools: m.tools, thinking: m.thinking, vision: m.vision, parallel_tools: true, response_format: true },
    free: m.free,
    pricing: { input: 0, output: 0 },
    aliases: m.aliases
  }));
}

export function createApp({ config, logger, accounts, tokens, bridge, bus, oauthState, proxyBaseRef }) {
  const log = logger;
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    try {
      // ---- health & models ----
      if (pathname === '/health' && req.method === 'GET') {
        const ready = accounts.candidates().length;
        const total = accounts.accounts.length;
        return sendJson(res, 200, {
          status: total === 0 ? 'ok' : ready > 0 ? 'ok' : 'degraded',
          version: VERSION,
          uptime: Math.floor((Date.now() - bridge.startedAt) / 1000),
          accounts: { total, ready, limited: accounts.accounts.filter((a) => a.cooldownUntil > Date.now()).length, disabled: accounts.accounts.filter((a) => a.enabled === false).length },
          network: { upstream: config.upstream },
          models: MODELS.map((m) => m.id),
          stats: accounts.stats
        });
      }

      // ---- panel ----
      if (pathname === '/' || pathname === '/accounts' || pathname === '/tokens' || pathname === '/models' || pathname === '/docs'
        || pathname === '/panel/oauth/callback'
        || pathname === '/favicon.ico' || pathname.startsWith('/assets/') || pathname.startsWith('/panel/api/')) {
        return handlePanel(req, res, { pathname, url, config, accounts, tokens, bridge, bus, log, readBody, sendJson, client: bridge.client, oauthState, proxyBaseRef });
      }

      // ---- API ----
      if (!pathname.startsWith('/v1/')) {
        return sendJson(res, 404, { error: { message: 'Not found', type: 'invalid_request_error', code: 'not_found' } });
      }

      // auth: loopback bypass unless loopbackAuth is on; remote always requires a key
      const key = extractKey(req);
      let tokenRecord = null;
      if (config.loopbackAuth || !isLoopback(req)) {
        tokenRecord = tokens.getByKey(key);
        if (!tokenRecord) throw errors.unauthorized('Invalid or missing API key');
      } else if (key) {
        tokenRecord = tokens.getByKey(key);
        if (!tokenRecord) throw errors.unauthorized('Invalid API key');
      }

      if (pathname === '/v1/models' && req.method === 'GET') {
        return sendJson(res, 200, { object: 'list', data: flatModels() });
      }

      if (pathname === '/v1/messages/count_tokens' && req.method === 'POST') {
        const body = await readBody(req, config.bodyLimitMb * 1024 * 1024);
        const reqNorm = normalizeAnthropicRequest(body);
        return sendJson(res, 200, { input_tokens: countTokens(reqNorm) });
      }

      const endpoints = {
        '/v1/chat/completions': 'openai',
        '/v1/messages': 'anthropic',
        '/v1/responses': 'responses'
      };
      const api = endpoints[pathname];
      if (!api || req.method !== 'POST') {
        return sendJson(res, 404, { error: { message: 'Unknown endpoint', type: 'invalid_request_error', code: 'not_found' } });
      }

      const body = await readBody(req, config.bodyLimitMb * 1024 * 1024);
      const reqNorm = api === 'anthropic' ? normalizeAnthropicRequest(body) : api === 'responses' ? normalizeResponsesRequest(body) : normalizeOpenAIRequest(body);
      if (!reqNorm.model) throw errors.badRequest('model is required', 'missing_model');
      const modelId = resolveModel(reqNorm.model);
      if (!modelId) throw new ApiError(404, 'model_not_found', `Unknown model "${reqNorm.model}". Available: ${MODELS.map((m) => m.id).join(', ')}`);
      reqNorm.model = modelId;

      if (tokenRecord) {
        const check = tokens.validate(tokenRecord, modelId);
        if (!check.ok) throw new ApiError(check.status, check.code, check.message, check.retryAfter ? { retryAfter: check.retryAfter } : {});
      }

      const controller = new AbortController();
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      req.on('close', onClose);
      res.on('close', onClose);

      if (reqNorm.stream) {
        return await streamResponse({ req, res, api, reqNorm, controller, bridge, config, tokens, tokenRecord, log });
      }

      const result = await bridge.run(reqNorm, controller.signal);
      result.reasoningFormat = config.reasoningFormat;
      const out = api === 'anthropic' ? AnthropicStreamEncoder.nonStream(reqNorm, result)
        : api === 'responses' ? ResponsesStreamEncoder.nonStream(reqNorm, result)
        : OpenAIStreamEncoder.nonStream(reqNorm, result);
      tokens.record(tokenRecord, result.usage?.input_tokens, result.usage?.output_tokens);
      return sendJson(res, 200, out);
    } catch (err) {
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      const { status, body: errBody } = errorBody(err);
      const extra = err?.extra?.retryAfter ? { 'Retry-After': String(err.extra.retryAfter) } : {};
      if (!(err instanceof ApiError)) log.error('request error', err);
      return sendJson(res, status, errBody, extra);
    }
  });
}

async function streamResponse({ req, res, api, reqNorm, controller, bridge, config, tokens, tokenRecord, log }) {
  // buffer the first event before committing headers so pre-stream failures become real HTTP errors
  const pending = [];
  let headersSent = false;
  let encoder = null;
  let heartbeat = null;

  const writeFrames = (frames) => {
    if (!frames) return;
    for (const f of [].concat(frames)) {
      if (!f || res.destroyed) continue;
      if (api === 'anthropic') {
        res.write(`event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`);
      } else if (f.event === 'error') {
        res.write(`event: error\ndata: ${JSON.stringify(f.data)}\n\n`);
      } else {
        const d = f.data;
        res.write(typeof d === 'string' ? `data: ${d}\n\n` : `data: ${JSON.stringify(d)}\n\n`);
      }
    }
  };

  const startHeaders = () => {
    if (headersSent) return;
    headersSent = true;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Transfer-Encoding': 'chunked'
    });
    if (api === 'anthropic') res.write(': event-stream\n\n');
    if (api === 'openai') {
      // role chunk first so clients that wait for the first frame get one immediately
      writeFrames(encoder._roleChunk().map((f) => ({ event: null, data: f.data })));
    } else if (api === 'anthropic') {
      writeFrames(encoder._startMessage());
    } else if (api === 'responses') {
      writeFrames(encoder._start());
    }
    for (const p of pending) writeFrames(p);
    pending.length = 0;
    heartbeat = setInterval(() => { if (!res.destroyed && headersSent) res.write(keepAlive); }, config.heartbeatMs);
    heartbeat.unref?.();
  };

  encoder = api === 'anthropic' ? new AnthropicStreamEncoder(reqNorm)
    : api === 'responses' ? new ResponsesStreamEncoder(reqNorm)
    : new OpenAIStreamEncoder(reqNorm);
  if (encoder.configure) encoder.configure({ reasoningFormat: config.reasoningFormat });

  const deliver = (ev) => {
    const frames = encoder.encode(ev);
    if (!headersSent) {
      // defer until the first real content event arrives
      if (ev.type === 'usage' || ev.type === 'finish') return; // handled at the end
      pending.push(frames);
      startHeaders(); // writes the opening frames first, then the pending ones
      return;
    }
    writeFrames(frames);
  };

  try {
    const result = await bridge.stream(reqNorm, deliver, controller.signal);
    if (controller.signal.aborted || res.destroyed) return;
    startHeaders();
    writeFrames(encoder.finish());
    tokens.record(tokenRecord, result?.usage?.input_tokens, result?.usage?.output_tokens);
  } catch (err) {
    if (!headersSent) {
      clearInterval(heartbeat);
      if (controller.signal.aborted) return;
      const { status, body: errBody } = errorBody(err);
      const extra = err?.extra?.retryAfter ? { 'Retry-After': String(err.extra.retryAfter) } : {};
      if (!(err instanceof ApiError)) log.error('stream error', err);
      if (!res.headersSent) return sendJson(res, status, errBody, extra);
      return;
    }
    // error mid-stream: canonical error event, never plain text
    if (!res.destroyed) {
      if (api === 'anthropic') {
        res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message || 'Upstream error' } })}\n\n`);
      } else {
        res.write(`event: error\ndata: ${JSON.stringify({ error: { message: err.message || 'Upstream error', type: 'api_error', code: err.code || 'upstream_error' } })}\n\n`);
        if (api === 'openai') res.write('data: [DONE]\n\n');
      }
    }
  } finally {
    clearInterval(heartbeat);
    try { if (!res.writableEnded) res.end(); } catch { /* ignore */ }
  }
}

export async function startServer(overrides = {}) {
  const config = { ...(await loadConfig()), ...overrides };
  if (overrides.port === 0) config.port = 0;
  if (overrides.dataDir && !overrides.accountsPath) {
    config.accountsPath = path.join(overrides.dataDir, 'accounts.json');
    config.tokensPath = path.join(overrides.dataDir, 'tokens.json');
    config.statsPath = path.join(overrides.dataDir, 'stats.json');
    config.configPath = path.join(overrides.dataDir, 'config.json');
  }
  const log = createLogger(config.logLevel || 'info');
  const bus = new EventBus();
  const client = overrides.client || new PerchClient({ baseUrl: config.upstream, logger: log, requestTimeoutMs: config.requestTimeoutMs, streamIdleTimeoutMs: config.streamIdleTimeoutMs });
  const accounts = new AccountManager(config, client, log, bus);
  await accounts.init();
  const tokens = await new TokenManager(config, log).init();
  const bridge = new PerchBridge({ accounts, client, config, logger: log, bus });
  const oauthState = { manager: null };

  const refreshTimer = setInterval(() => {
    accounts.refreshAll().catch(() => {});
  }, Math.max(60000, Number(config.accountRefreshMs) || 300000));
  refreshTimer.unref?.();

  const proxyBaseRef = { value: null };
  const server = createApp({ config, logger: log, accounts, tokens, bridge, bus, client, oauthState, proxyBaseRef });
  server.requestTimeout = config.requestTimeoutMs;
  server.headersTimeout = config.requestTimeoutMs + 10000;
  server.keepAliveTimeout = 65000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  const boundPort = server.address()?.port || config.port;
  config.port = boundPort;
  const proxyBase = `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${boundPort}`;
  proxyBaseRef.value = proxyBase;
  log.info(`Perch Proxy v${VERSION} listening on http://${config.host}:${config.port}`);
  return { server, config, accounts, tokens, bridge, log, bus, close: () => new Promise((r) => { clearInterval(refreshTimer); server.close(() => r()); server.closeAllConnections?.(); }) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__dirname, 'server.js')) {
  startServer().then(({ server, config, log }) => {
    log.info('data dir:', config.dataDir);
    const shutdown = () => { log.info('shutting down'); server.close(() => process.exit(0)); server.closeAllConnections?.(); setTimeout(() => process.exit(0), 2000).unref(); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }).catch((err) => { console.error('fatal:', err); process.exit(1); });
}
