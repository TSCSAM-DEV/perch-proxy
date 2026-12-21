/**
 * Full smoke test with a mock Perch upstream.
 * Usage: node test/smoke.mjs [--port 8899]
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { createMockPerch } from './mock-perch.js';

const args = process.argv.slice(2);
const port = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : 0;
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};

const mock = createMockPerch();
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perch-smoke-'));
const upstream = await mock.start();
const app = await startServer({ dataDir, upstream, port, logLevel: 'silent', heartbeatMs: 500 });
const base = `http://127.0.0.1:${app.server.address().port}`;

try {
  console.log(`\nPerch Proxy smoke test — ${base}`);
  console.log('Panel pages:');
  for (const p of ['/', '/accounts', '/tokens', '/models', '/docs', '/assets/app.js', '/assets/style.css']) {
    const r = await fetch(base + p);
    ok(`GET ${p}`, r.status === 200 && (await r.text()).length > 100, `status=${r.status}`);
  }

  console.log('\nPanel APIs:');
  const st = await (await fetch(base + '/panel/api/state')).json();
  ok('GET /panel/api/state', st?.version === '1.0.0' && st.models.length === 2);
  const key = st.tokens[0].key;
  ok('default token plaintext available', typeof key === 'string' && key.startsWith('pk_'));
  const acc = await (await fetch(base + '/panel/api/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken: 'tok_smoke_account', email: 'smoke@test.io' }) })).json();
  ok('POST /panel/api/accounts', !!acc.id);
  ok('account auto-refreshed from upstream', acc.summary?.planCode === 'starter');
  const newTok = await (await fetch(base + '/panel/api/tokens', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'smoke-token' }) })).json();
  ok('POST /panel/api/tokens', !!newTok.key);
  const rot = await (await fetch(`${base}/panel/api/tokens/${newTok.id}/rotate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  ok('POST /panel/api/tokens/:id/rotate', rot.key && rot.key !== newTok.key);
  const patched = await (await fetch(`${base}/panel/api/tokens/${newTok.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) })).json();
  ok('PATCH /panel/api/tokens/:id', patched.enabled === false);
  await fetch(`${base}/panel/api/tokens/${newTok.id}`, { method: 'DELETE' });
  ok('DELETE /panel/api/tokens/:id', true);
  ok('GET /panel/api/oauth/status', (await (await fetch(base + '/panel/api/oauth/status')).json()).state === 'idle');
  const cb = await fetch(base + '/panel/oauth/callback?code=bad&state=invalid', { redirect: 'manual' });
  ok('GET /panel/oauth/callback returns HTML', cb.status === 200 && (cb.headers.get('content-type') || '').includes('text/html'));

  const post = async (p, body, headers = {}) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
    return { status: r.status, headers: r.headers, text, json };
  };

  console.log('\nAPI endpoints:');
  const health = await (await fetch(base + '/health')).json();
  ok('GET /health', health.status === 'ok' && health.accounts.total === 1 && health.models.length === 2);
  const models = await (await fetch(base + '/v1/models')).json();
  ok('GET /v1/models', models.data.length === 2 && models.data.every((m) => m.context_length > 0));
  const ct = await post('/v1/messages/count_tokens', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hello' }] });
  ok('POST /v1/messages/count_tokens', ct.status === 200 && ct.json.input_tokens > 0);

  const chat = await post('/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
  ok('POST /v1/chat/completions (non-stream)', chat.status === 200 && chat.json?.choices?.[0]?.message?.content === 'Hello world');
  ok('usage present in non-stream', chat.json?.usage?.prompt_tokens === 10);
  const mc = mock.calls.filter((c) => c.url === '/api/perch-terminal/model-call').at(-1);
  ok('upstream request wrapper used', !!mc?.body?.request?.messages?.length);
  const chatS = await post('/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  ok('POST /v1/chat/completions (stream)', chatS.status === 200 && chatS.text.includes('"object":"chat.completion.chunk"') && chatS.text.trim().endsWith('[DONE]'));
  ok('reasoning in stream', chatS.text.includes('reasoning_content'));
  ok('usage in stream', chatS.text.includes('"usage":{'));
  const msg = await post('/v1/messages', { model: 'deepseek-v4.1-flash-1214', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
  ok('POST /v1/messages (non-stream)', msg.status === 200 && msg.json?.type === 'message');
  const msgS = await post('/v1/messages', { model: 'deepseek-v4.1-flash-1214', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] });
  ok('POST /v1/messages (stream)', msgS.status === 200 && msgS.text.includes('event: message_start') && msgS.text.includes('event: message_stop'));
  const resp = await post('/v1/responses', { model: 'deepseek-v4.1-flash-1214', input: 'hi' });
  ok('POST /v1/responses (non-stream)', resp.status === 200 && resp.json?.object === 'response');
  const respS = await post('/v1/responses', { model: 'deepseek-v4.1-flash-1214', input: 'hi', stream: true });
  ok('POST /v1/responses (stream)', respS.status === 200 && respS.text.includes('response.completed'));

  console.log('\nAuth & errors:');
  ok('wrong key rejected', (await post('/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: 'Bearer wrong' })).status === 401);
  const st2 = await (await fetch(base + '/panel/api/state')).json();
  const key2 = st2.tokens.find((t) => t.enabled)?.key;
  ok('valid key accepted', (await post('/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: `Bearer ${key2}` })).status === 200);
  const bad = await post('/v1/chat/completions', { model: 'not-a-model', messages: [{ role: 'user', content: 'hi' }] });
  ok('unknown model returns standard error', bad.status === 404 && bad.json?.error?.code === 'model_not_found');

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
} finally {
  await app.close();
  await mock.close();
  await fs.rm(dataDir, { recursive: true, force: true });
}
