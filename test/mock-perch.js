/**
 * Mock Perch upstream for tests. Speaks the real protocol:
 *   GET  /api/perchai/account
 *   POST /api/perch-terminal/turn-ticket
 *   POST /api/perch-terminal/model-call  (SSE: reasoning_delta / answer_delta / tool_call_delta / tool_use_end / done)
 *
 * `scenario` can be a function (req, body) => { status, body } or { sse: [events...] } or { raw: string, status }.
 */
import http from 'node:http';

export function createMockPerch({ scenario } = {}) {
  const calls = [];
  let current = scenario;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
    calls.push({ method: req.method, url: req.url, headers: req.headers, body });
    const url = new URL(req.url, 'http://mock');
    const path = url.pathname;

    const sendJson = (status, obj, headers = {}) => {
      const data = JSON.stringify(obj);
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(data);
    };

    const sc = typeof current === 'function' ? current(req, body, path) : current;

    if (path === '/api/perch-terminal/cli-auth/config') {
      if (sc?.authConfig) return sendJson(sc.authConfig.status || 200, sc.authConfig.body);
      return sendJson(200, { ok: true, supabaseUrl: 'https://sb.example.co', supabaseAnonKey: 'anon', providers: ['google', 'github'], authUrl: 'https://sb.example.co' });
    }
    if (path === '/data-edge/auth/v1/token' || path === '/auth/v1/token') {
      const grant = url.searchParams.get('grant_type');
      if (sc?.pkce && grant === 'pkce') return sendJson(200, sc.pkce);
      if (sc?.refresh && grant === 'refresh_token') return sendJson(200, sc.refresh);
      if (sc?.ticket && grant === 'pkce') return sendJson(200, sc.ticket.body);
      return sendJson(400, { error: 'unsupported_grant_type' });
    }
    if (path === '/api/perchai/account') {
      if (sc?.account) return sendJson(sc.account.status || 200, sc.account.body);
      return sendJson(200, { ok: true, session: { userId: 'u1', planCode: 'starter', planName: 'Starter', entitlements: [] }, profile: { email: 'test@example.com', name: 'Tester' }, usageMeter: { monthly: { usedPt: 1000, limitPt: 20000 } }, creditBalancePt: 250 });
    }
    if (path === '/api/perch-terminal/turn-ticket') {
      if (sc?.ticket) return sendJson(sc.ticket.status || 200, sc.ticket.body);
      return sendJson(200, { ok: true, ticket: 'tkt_123', ticketId: 'tid_1', runId: 'run_1', expiresAt: new Date(Date.now() + 300000).toISOString(), profile: 'standard', enforced: false });
    }
    if (path === '/api/perch-terminal/model-call') {
      if (sc?.modelCall) {
        const mc = sc.modelCall;
        if (mc.raw !== undefined) {
          res.writeHead(mc.status || 200, { 'Content-Type': mc.contentType || 'text/event-stream' });
          if (mc.delayMs) {
            // emit raw in chunks separated by \n\n
            const parts = mc.raw.split('\n\n');
            for (const p of parts) { res.write(p + '\n\n'); await new Promise((r) => setTimeout(r, mc.delayMs)); }
            return res.end();
          }
          return res.end(mc.raw);
        }
        if (mc.status && mc.status !== 200) return sendJson(mc.status, mc.body || { ok: false, error: 'err' }, mc.headers || {});
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const ev of mc.sse || []) {
          if (ev.__delay) { await new Promise((r) => setTimeout(r, ev.__delay)); continue; }
          if (ev.__raw) { res.write(ev.__raw); continue; }
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
          if (mc.chunkDelayMs) await new Promise((r) => setTimeout(r, mc.chunkDelayMs));
        }
        return res.end();
      }
      // default: simple answer
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'reasoning_delta', text: 'thinking...' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'answer_delta', text: 'Hello' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'answer_delta', text: ' world' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'done', ok: true, text: 'Hello world', model: 'DeepSeek V4.1 Flash 1214', provider: 'crusoe', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      return res.end();
    }
    sendJson(404, { ok: false, error: 'not found' });
  });

  return {
    server,
    calls,
    setScenario(s) { current = s; },
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    close() { return new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }); }
  };
}
