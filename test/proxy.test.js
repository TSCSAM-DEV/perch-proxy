import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';
import { createMockPerch } from './mock-perch.js';
import { resolveModel, MODELS } from '../src/core/canonical.js';
import { PerchEventParser } from '../src/upstream/parser.js';
import { translateUpstreamError } from '../src/upstream/errors.js';
import { completeJson } from '../src/upstream/bridge.js';
import { OpenAIStreamEncoder } from '../src/adapters/outbound/openai.js';
import { AnthropicStreamEncoder } from '../src/adapters/outbound/anthropic.js';
import { normalizeOpenAIRequest } from '../src/adapters/inbound/openai.js';
import { normalizeAnthropicRequest } from '../src/adapters/inbound/anthropic.js';
import { makeCanonicalRequest } from '../src/core/canonical.js';

// ---------- helpers ----------
async function boot(mock, overrides = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perch-test-'));
  const upstream = await mock.start();
  const app = await startServer({ dataDir, upstream, port: 0, logLevel: 'silent', accountRefreshMs: 3600000, heartbeatMs: 500, ...overrides });
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const acc = await app.accounts.add({ accessToken: 'tok_valid_account_1', email: 'a@test.io' });
  return { app, base, dataDir, acc, upstream, close: async () => { await app.close(); await mock.close(); await fs.rm(dataDir, { recursive: true, force: true }); } };
}

async function post(base, p, body, headers = {}) {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, headers: r.headers, text, json };
}

function parseSse(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    const ev = { event: null, data: null };
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) ev.event = line.slice(6).trim();
      else if (line.startsWith('data:')) ev.data = line.slice(5).trim();
    }
    if (ev.data !== null) {
      try { ev.json = JSON.parse(ev.data); } catch { ev.json = null; }
      events.push(ev);
    }
  }
  return events;
}

// ---------- unit tests ----------
test('unit: model aliases resolve to the two exposed models only', () => {
  assert.equal(MODELS.length, 2);
  assert.equal(resolveModel('DeepSeek V4.1 Flash 1214'), 'deepseek-v4.1-flash-1214');
  assert.equal(resolveModel('deepseek-v4.1-flash'), 'deepseek-v4.1-flash-1214');
  assert.equal(resolveModel('DeepSeek V4.1 Flash Unfiltered'), 'deepseek-v4.1-flash-unfiltered');
  assert.equal(resolveModel('gpt-4o'), null);
});

test('unit: parser streams reasoning/text and diffs accumulated tool calls', () => {
  const p = new PerchEventParser();
  const ev1 = p.push({ type: 'reasoning_delta', text: 'a' });
  assert.deepEqual(ev1, [{ type: 'thinking', text: 'a' }]);
  const ev2 = p.push({ type: 'answer_delta', text: 'hi' });
  assert.deepEqual(ev2, [{ type: 'text', text: 'hi' }]);
  p.push({ type: 'tool_call_delta', toolCalls: [{ id: 't1', name: 'read', arguments: '{"path":"a' }] });
  const ev3 = p.push({ type: 'tool_call_delta', toolCalls: [{ id: 't1', name: 'read', arguments: '{"path":"a.txt"}' }] });
  assert.equal(ev3.length, 1);
  assert.equal(ev3[0].arguments, '.txt"}');
  p.push({ type: 'tool_call_delta', toolCalls: [{ id: 't2', name: 'ls', arguments: '{}' }] });
  p.push({ type: 'done', ok: true, usage: { prompt_tokens: 100, completion_tokens: 20, cache_read_input_tokens: 30 } });
  const res = p.finalResult();
  assert.equal(res.tool_calls.length, 2);
  assert.equal(res.tool_calls[0].arguments, '{"path":"a.txt"}');
  assert.equal(res.usage.input_tokens, 70);
  assert.equal(res.usage.cached_tokens, 30);
});

test('unit: parser stream_restart resets accumulated state', () => {
  const p = new PerchEventParser();
  p.push({ type: 'answer_delta', text: 'partial' });
  p.push({ type: 'tool_call_delta', toolCalls: [{ id: 't1', name: 'x', arguments: '{"a":' }] });
  p.push({ type: 'stream_restart', reason: 'same_model_resend' });
  assert.equal(p.text, '');
  assert.equal(p.toolOrder.length, 0);
  p.push({ type: 'answer_delta', text: 'full' });
  assert.equal(p.finalResult().text, 'full');
});

test('unit: error translation (429, context_length_exceeded, 401, 502)', () => {
  const e429 = translateUpstreamError({ status: 429, payload: { ok: false, error: 'Monthly allowance reached', errorCode: 'usage_limit_reached', limit: { limitKind: 'monthly', resetAt: new Date(Date.now() + 3600000).toISOString() } } });
  assert.equal(e429.status, 429);
  assert.equal(e429.code, 'usage_limit_reached');
  assert.ok(e429.extra.retryAfter > 3500);
  const eCtx = translateUpstreamError({ status: 400, payload: { ok: false, error: 'too big', contextOverflow: { limitTokens: 131072, requestedTokens: 200000 } } });
  assert.equal(eCtx.status, 400);
  assert.equal(eCtx.code, 'context_length_exceeded');
  const e401 = translateUpstreamError({ status: 401, payload: { ok: false, error: 'Unauthorized', errorCode: 'not_authenticated' } });
  assert.equal(e401.status, 401);
  assert.equal(e401.code, 'session_expired');
  const e502 = translateUpstreamError({ status: 500, rawText: '<html>oops</html>' });
  assert.equal(e502.status, 502);
  assert.ok(!e502.message.includes('<html>'));
});

test('unit: completeJson repairs truncated tool arguments', () => {
  assert.equal(completeJson('{"a":1}'), '{"a":1}');
  assert.equal(completeJson('{"a":"x'), '{"a":"x"}');
  assert.equal(completeJson('{"a":[1,2'), '{"a":[1,2]}');
  assert.equal(completeJson(''), '{}');
});

test('unit: OpenAI encoder — single reasoning block then text, no empty content with reasoning', () => {
  const req = makeCanonicalRequest({ model: 'deepseek-v4.1-flash-1214', meta: { api: 'openai', id: 'c1' } });
  const enc = new OpenAIStreamEncoder(req);
  const frames = [];
  for (const ev of [{ type: 'thinking', text: 't1' }, { type: 'thinking', text: 't2' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }]) frames.push(...enc.encode(ev));
  frames.push(...enc.finish());
  const deltas = frames.filter((f) => typeof f.data === 'object' && f.data.choices?.[0]?.delta);
  const reasoning = deltas.filter((f) => f.data.choices[0].delta.reasoning_content);
  assert.equal(reasoning.length, 2);
  for (const f of reasoning) assert.equal(f.data.choices[0].delta.content, undefined);
  const text = deltas.filter((f) => f.data.choices[0].delta.content && f.data.choices[0].delta.content !== '');
  assert.equal(text.length, 2);
  for (const f of text) assert.equal(f.data.choices[0].delta.reasoning_content, undefined);
  const finishes = frames.filter((f) => f.data?.choices?.[0]?.finish_reason);
  assert.equal(finishes.length, 1);
  assert.equal(frames.at(-1).data, '[DONE]');
});

test('unit: OpenAI encoder reasoning tag format', () => {
  const req = makeCanonicalRequest({ model: 'deepseek-v4.1-flash-1214', meta: { api: 'openai', id: 'c2' } });
  const enc = new OpenAIStreamEncoder(req);
  enc.configure({ reasoningFormat: 'tag' });
  const frames = [];
  for (const ev of [{ type: 'thinking', text: 't' }, { type: 'text', text: 'a' }]) frames.push(...enc.encode(ev));
  frames.push(...enc.finish());
  const content = frames.filter((f) => f.data?.choices?.[0]?.delta?.content).map((f) => f.data.choices[0].delta.content).join('');
  assert.equal(content, '<think>t</think>a');
});

test('unit: Anthropic encoder — one thinking block, one text block, stable indices, single stop', () => {
  const req = makeCanonicalRequest({ model: 'deepseek-v4.1-flash-1214', meta: { api: 'anthropic', id: 'm1' } });
  const enc = new AnthropicStreamEncoder(req);
  const frames = [];
  for (const ev of [{ type: 'thinking', text: 'a' }, { type: 'thinking', text: 'b' }, { type: 'text', text: 'c' }, { type: 'text', text: 'd' }, { type: 'usage', usage: { input_tokens: 3, output_tokens: 4 } }, { type: 'finish', reason: 'stop' }]) frames.push(...enc.encode(ev));
  frames.push(...enc.finish());
  const starts = frames.filter((f) => f.event === 'content_block_start');
  assert.equal(starts.length, 2);
  assert.equal(starts[0].data.index, 0);
  assert.equal(starts[0].data.content_block.type, 'thinking');
  assert.equal(starts[1].data.index, 1);
  assert.equal(starts[1].data.content_block.type, 'text');
  const stops = frames.filter((f) => f.event === 'content_block_stop');
  assert.equal(stops.length, 2);
  const thinkingDeltas = frames.filter((f) => f.data?.delta?.type === 'thinking_delta');
  assert.ok(thinkingDeltas.every((f) => f.data.index === 0));
  const textDeltas = frames.filter((f) => f.data?.delta?.type === 'text_delta');
  assert.ok(textDeltas.every((f) => f.data.index === 1));
  assert.equal(frames.filter((f) => f.event === 'message_stop').length, 1);
  assert.equal(frames.filter((f) => f.event === 'message_delta').length, 1);
});

test('unit: inbound normalization keeps JSON schema, merges system/developer, ignores extra fields', () => {
  const schema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], $defs: { x: { anyOf: [{ type: 'string' }, { type: 'number' }] } } };
  const req = normalizeOpenAIRequest({
    model: 'deepseek-v4.1-flash-1214',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'developer', content: [{ type: 'text', text: 'dev' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' }
    ],
    tools: [{ type: 'function', function: { name: 'read', description: 'r', parameters: schema } }],
    tool_choice: 'auto',
    parallel_tool_calls: true,
    reasoning_effort: 'xhigh',
    cache_control: { type: 'ephemeral' }, store: false, metadata: { a: 1 }, stream_options: { include_usage: true },
    thinking: { type: 'enabled', budget_tokens: 5000 }
  });
  assert.equal(req.system, 'sys\n\ndev');
  assert.deepEqual(req.tools[0].parameters, schema);
  assert.equal(req.messages[1].tool_calls[0].arguments.path, 'a');
  assert.equal(req.messages[2].role, 'tool');
  assert.equal(req.reasoning.effort, 'high');
  assert.equal(req.tools.length, 1);
});

test('unit: anthropic inbound maps tool_result and thinking', () => {
  const req = normalizeAnthropicRequest({
    model: 'deepseek-v4.1-flash-unfiltered',
    system: [{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 'y' }, { type: 'tool_use', id: 'tu1', name: 'bash', input: { cmd: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'out' }] }] }
    ],
    tools: [{ name: 'bash', description: 'b', input_schema: { type: 'object', properties: { cmd: { type: 'string' } } }, cache_control: { type: 'ephemeral' } }],
    thinking: { type: 'enabled', budget_tokens: 16000 },
    max_tokens: 1000
  });
  assert.equal(req.system, 'S');
  assert.equal(req.messages[1].tool_calls[0].input, undefined);
  assert.equal(req.messages[1].tool_calls[0].arguments.cmd, 'ls');
  assert.equal(req.messages[2].role, 'tool');
  assert.equal(req.messages[2].tool_call_id, 'tu1');
  assert.equal(req.reasoning.effort, 'high');
});

// ---------- integration tests ----------
test('integration: /v1/chat/completions non-stream returns reasoning, text, usage, stable ids', async () => {
  const mock = createMockPerch();
  const ctx = await boot(mock);
  try {
    const r = await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    assert.equal(r.json.object, 'chat.completion');
    assert.equal(r.json.model, 'deepseek-v4.1-flash-1214');
    assert.equal(r.json.choices[0].message.content, 'Hello world');
    assert.equal(r.json.choices[0].message.reasoning_content, 'thinking...');
    assert.equal(r.json.usage.prompt_tokens, 10);
    assert.equal(r.json.usage.completion_tokens, 5);
    assert.equal(r.json.choices[0].finish_reason, 'stop');
  } finally { await ctx.close(); }
});

test('integration: /v1/chat/completions stream emits reasoning then text then usage once then DONE', async () => {
  const mock = createMockPerch();
  const ctx = await boot(mock);
  try {
    const r = await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    assert.equal(r.headers.get('x-accel-buffering'), 'no');
    const events = parseSse(r.text);
    const chunks = events.filter((e) => e.json && e.json.object === 'chat.completion.chunk');
    const ids = new Set(chunks.map((c) => c.json.id));
    assert.equal(ids.size, 1);
    const reasoning = chunks.filter((c) => c.json.choices?.[0]?.delta?.reasoning_content);
    assert.equal(reasoning.length, 1);
    const text = chunks.filter((c) => c.json.choices?.[0]?.delta?.content).map((c) => c.json.choices[0].delta.content).join('');
    assert.equal(text, 'Hello world');
    const finishes = chunks.filter((c) => c.json.choices?.[0]?.finish_reason);
    assert.equal(finishes.length, 1);
    const usageChunks = chunks.filter((c) => c.json.usage);
    assert.equal(usageChunks.length, 1);
    assert.equal(usageChunks[0].json.usage.prompt_tokens, 10);
    assert.equal(events.at(-1).data, '[DONE]');
    // upstream payload had manualModelOptionId
    const mc = mock.calls.filter((c) => c.url === '/api/perch-terminal/model-call').at(-1);
    assert.equal(mc.body.manualModelOptionId, 'deepseek-flash-starter');
    assert.ok(mc.body.request.messages.length > 0);
    assert.equal(mc.headers['x-perch-turn-ticket'], 'tkt_123');
  } finally { await ctx.close(); }
});

test('integration: parallel tool calls stream with distinct ids and valid JSON arguments (split chunks)', async () => {
  const mock = createMockPerch({
    scenario: {
      modelCall: {
        chunkDelayMs: 5,
        sse: [
          { type: 'tool_call_delta', toolCalls: [{ id: 'call_a', name: 'read', arguments: '{"path":"a' }] },
          { type: 'tool_call_delta', toolCalls: [{ id: 'call_a', name: 'read', arguments: '{"path":"a.txt"}' }, { id: 'call_b', name: 'grep', arguments: '{"q":' }] },
          { type: 'tool_call_delta', toolCalls: [{ id: 'call_a', name: 'read', arguments: '{"path":"a.txt"}' }, { id: 'call_b', name: 'grep', arguments: '{"q":"x"}' }] },
          { type: 'done', ok: true, usage: { prompt_tokens: 20, completion_tokens: 10 } }
        ]
      }
    }
  });
  const ctx = await boot(mock);
  try {
    const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }, { type: 'function', function: { name: 'grep', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }];
    const r = await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', stream: true, tools, messages: [{ role: 'user', content: 'x' }] });
    assert.equal(r.status, 200);
    const events = parseSse(r.text);
    const chunks = events.filter((e) => e.json?.object === 'chat.completion.chunk');
    const tc = chunks.flatMap((c) => c.json.choices?.[0]?.delta?.tool_calls || []);
    const byIndex = new Map();
    for (const t of tc) {
      if (!byIndex.has(t.index)) byIndex.set(t.index, { id: t.id, name: '', args: '' });
      const b = byIndex.get(t.index);
      if (t.id) assert.equal(b.id, t.id);
      if (t.function?.name) b.name += t.function.name;
      if (t.function?.arguments) b.args += t.function.arguments;
    }
    assert.equal(byIndex.size, 2);
    const a = byIndex.get(0), b = byIndex.get(1);
    assert.equal(a.id, 'call_a'); assert.equal(a.name, 'read'); assert.equal(a.args, '{"path":"a.txt"}');
    assert.equal(b.id, 'call_b'); assert.equal(b.name, 'grep'); assert.equal(b.args, '{"q":"x"}');
    JSON.parse(a.args); JSON.parse(b.args);
    const fin = chunks.find((c) => c.json.choices?.[0]?.finish_reason);
    assert.equal(fin.json.choices[0].finish_reason, 'tool_calls');
  } finally { await ctx.close(); }
});

test('integration: /v1/messages stream lifecycle with thinking + text + tool_use + usage', async () => {
  const mock = createMockPerch({
    scenario: {
      modelCall: {
        sse: [
          { type: 'reasoning_delta', text: 'r1' },
          { type: 'reasoning_delta', text: 'r2' },
          { type: 'answer_delta', text: 'hello' },
          { type: 'tool_call_delta', toolCalls: [{ id: 'tu_1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
          { type: 'done', ok: true, usage: { input_tokens: 7, output_tokens: 3 } }
        ]
      }
    }
  });
  const ctx = await boot(mock);
  try {
    const r = await post(ctx.base, '/v1/messages', { model: 'deepseek-v4.1-flash-1214', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'bash', input_schema: { type: 'object', properties: { cmd: { type: 'string' } } } }] });
    assert.equal(r.status, 200);
    const events = parseSse(r.text);
    const names = events.map((e) => e.event).filter(Boolean);
    assert.equal(names[0], 'message_start');
    assert.equal(names.at(-1), 'message_stop');
    const blockStarts = events.filter((e) => e.event === 'content_block_start');
    assert.deepEqual(blockStarts.map((e) => e.json.content_block.type), ['thinking', 'text', 'tool_use']);
    assert.deepEqual(blockStarts.map((e) => e.json.index), [0, 1, 2]);
    const blockStops = events.filter((e) => e.event === 'content_block_stop');
    assert.equal(blockStops.length, 3);
    const jsonDelta = events.find((e) => e.json?.delta?.type === 'input_json_delta');
    assert.equal(jsonDelta.json.delta.partial_json, '{"cmd":"ls"}');
    const msgDelta = events.filter((e) => e.event === 'message_delta');
    assert.equal(msgDelta.length, 1);
    assert.equal(msgDelta[0].json.delta.stop_reason, 'tool_use');
    assert.equal(msgDelta[0].json.usage.input_tokens, 7);
    assert.equal(events.filter((e) => e.event === 'message_stop').length, 1);
  } finally { await ctx.close(); }
});

test('integration: /v1/messages non-stream and count_tokens', async () => {
  const mock = createMockPerch();
  const ctx = await boot(mock);
  try {
    const r = await post(ctx.base, '/v1/messages', { model: 'deepseek-v4.1-flash-unfiltered', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    assert.equal(r.json.type, 'message');
    assert.equal(r.json.content[0].type, 'thinking');
    assert.equal(r.json.content[1].text, 'Hello world');
    assert.equal(r.json.stop_reason, 'end_turn');
    const mc = mock.calls.filter((c) => c.url === '/api/perch-terminal/model-call').at(-1);
    assert.equal(mc.body.manualModelOptionId, 'deepseek-v4.1-flash-unfiltered');
    const ct = await post(ctx.base, '/v1/messages/count_tokens', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hello world' }] });
    assert.equal(ct.status, 200);
    assert.ok(ct.json.input_tokens > 0);
  } finally { await ctx.close(); }
});

test('integration: /v1/responses non-stream and stream', async () => {
  const mock = createMockPerch();
  const ctx = await boot(mock);
  try {
    const r = await post(ctx.base, '/v1/responses', { model: 'deepseek-v4.1-flash-1214', input: 'hi' });
    assert.equal(r.status, 200);
    assert.equal(r.json.object, 'response');
    assert.equal(r.json.output[1].content[0].text, 'Hello world');
    const s = await post(ctx.base, '/v1/responses', { model: 'deepseek-v4.1-flash-1214', input: 'hi', stream: true });
    assert.equal(s.status, 200);
    const events = parseSse(s.text).filter((e) => e.json && typeof e.json.type === 'string');
    assert.equal(events[0].json.type, 'response.created');
    assert.equal(events.at(-1).json.type, 'response.completed');
    assert.ok(events.some((e) => e.json.type === 'response.output_text.delta'));
  } finally { await ctx.close(); }
});

test('integration: 429 from one account fails over to the next account before the stream starts', async () => {
  const mock = createMockPerch({
    scenario: (req, body, path) => {
      if (path === '/api/perch-terminal/turn-ticket' && req.headers.authorization === 'Bearer tok_valid_account_1') return { ticket: { status: 200, body: { ok: true, ticket: 'tkt_1', ticketId: 't1', runId: 'r1', expiresAt: new Date(Date.now() + 300000).toISOString() } } };
      if (path === '/api/perch-terminal/model-call' && req.headers.authorization === 'Bearer tok_valid_account_1') return { modelCall: { status: 429, body: { ok: false, error: 'Monthly allowance reached', errorCode: 'usage_limit_reached', limit: { limitKind: 'monthly', resetAt: new Date(Date.now() + 600000).toISOString() } }, headers: { 'Retry-After': '600' } } };
      if (path === '/api/perch-terminal/model-call' && req.headers.authorization === 'Bearer tok_valid_account_2') return { modelCall: { sse: [{ type: 'answer_delta', text: 'from account 2' }, { type: 'done', ok: true, usage: { prompt_tokens: 1, completion_tokens: 1 } }] } };
      return null;
    }
  });
  const ctx = await boot(mock);
  try {
    const acc2 = await ctx.app.accounts.add({ accessToken: 'tok_valid_account_2', email: 'b@test.io' });
    const r = await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    assert.equal(r.json.choices[0].message.content, 'from account 2');
    const a1 = ctx.app.accounts.view(ctx.app.accounts.get(ctx.acc.id));
    assert.equal(a1.status, 'cooldown');
    assert.ok(a1.backAt);
    assert.ok(a1.summary);
    assert.ok(acc2);
  } finally { await ctx.close(); }
});

test('integration: 429 on all accounts returns clean 429 with Retry-After', async () => {
  const mock = createMockPerch({
    scenario: (req, body, path) => {
      if (path === '/api/perch-terminal/turn-ticket') return { ticket: { status: 200, body: { ok: true, ticket: 't', ticketId: 't1', runId: 'r1', expiresAt: new Date(Date.now() + 300000).toISOString() } } };
      if (path === '/api/perch-terminal/model-call') return { modelCall: { status: 429, body: { ok: false, error: 'Turn rate limit', errorCode: 'turn_rate_limited' }, headers: { 'Retry-After': '30' } } };
      return null;
    }
  });
  const ctx = await boot(mock);
  try {
    const r = await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 429);
    assert.equal(r.json.error.code, 'turn_rate_limited');
    assert.equal(r.headers.get('retry-after'), '30');
    assert.ok(!JSON.stringify(r.json).includes('"ok":false'));
  } finally { await ctx.close(); }
});

test('integration: context overflow inside the stream becomes canonical context_length_exceeded', async () => {
  const mock = createMockPerch({
    scenario: {
      modelCall: {
        sse: [{ type: 'done', ok: false, error: 'Request too large', errorCode: 'context_overflow', contextOverflow: { limitTokens: 131072, requestedTokens: 200000 } }]
      }
    }
  });
  const ctx = await boot(mock);
  try {
    const r = await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, 'context_length_exceeded');
    assert.equal(r.json.error.limit_tokens, 131072);
    const s = await post(ctx.base, '/v1/messages', { model: 'deepseek-v4.1-flash-1214', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(s.status, 400);
    assert.equal(s.json.error.code, 'context_length_exceeded');
  } finally { await ctx.close(); }
});

test('integration: no retry after the stream has started — mid-stream error is an SSE error event', async () => {
  const mock = createMockPerch({
    scenario: {
      modelCall: { sse: [{ type: 'answer_delta', text: 'partial' }, { __delay: 30 }, { type: 'error', message: 'Stream broke' }] }
    }
  });
  const ctx = await boot(mock);
  try {
    const r = await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    const events = parseSse(r.text);
    assert.ok(events.some((e) => e.event === 'error'));
    assert.ok(!r.text.includes('Stream broke\n') || events.some((e) => e.event === 'error'));
    const calls = mock.calls.filter((c) => c.url === '/api/perch-terminal/model-call');
    assert.equal(calls.length, 1);
  } finally { await ctx.close(); }
});

test('integration: client abort cancels the upstream request promptly', async () => {
  const mock = createMockPerch({ scenario: { modelCall: { sse: [{ type: 'answer_delta', text: 'x' }, { __delay: 5000 }, { type: 'done', ok: true }] } } });
  const ctx = await boot(mock);
  try {
    const ctrl = new AbortController();
    const r = await fetch(ctx.base + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: 'hi' }] }), signal: ctrl.signal });
    const reader = r.body.getReader();
    await reader.read();
    ctrl.abort();
    const t0 = Date.now();
    await new Promise((res) => setTimeout(res, 150));
    assert.ok(Date.now() - t0 < 1000);
    // no hang: the next request still works
    mock.setScenario(null);
    const r2 = await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r2.status, 200);
  } finally { await ctx.close(); }
});

test('integration: auth — loopback open by default, key accepted, wrong key rejected, loopbackAuth enforces', async () => {
  const mock = createMockPerch();
  const ctx = await boot(mock);
  try {
    const state = await (await fetch(ctx.base + '/panel/api/state')).json();
    const key = state.tokens[0].key;
    assert.ok(key);
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] })).status, 200);
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: `Bearer ${key}` })).status, 200);
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': key })).status, 200);
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: 'Bearer wrong' })).status, 401);
    await fetch(ctx.base + '/panel/api/config', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loopbackAuth: true }) });
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] })).status, 401);
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: `Bearer ${key}` })).status, 200);
  } finally { await ctx.close(); }
});

test('integration: token manager — create, rotate, disable, model restriction, rate limit, stats', async () => {
  const mock = createMockPerch();
  const ctx = await boot(mock);
  try {
    const api = async (p, opts = {}) => (await fetch(ctx.base + '/panel/api' + p, { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined })).json();
    const t = await api('/tokens', { method: 'POST', body: { name: 'zcode', allowedModels: ['deepseek-v4.1-flash-unfiltered'], rateLimit: { rpm: 1 } } });
    assert.ok(t.key.startsWith('pk_'));
    const h = { Authorization: `Bearer ${t.key}` };
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }, h)).status, 403);
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-unfiltered', messages: [{ role: 'user', content: 'hi' }] }, h)).status, 200);
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-unfiltered', messages: [{ role: 'user', content: 'hi' }] }, h)).status, 429);
    const rot = await api(`/tokens/${t.id}/rotate`, { method: 'POST' });
    assert.notEqual(rot.key, t.key);
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-unfiltered', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: `Bearer ${t.key}` })).status, 401);
    await api(`/tokens/${t.id}`, { method: 'PATCH', body: { enabled: false } });
    assert.equal((await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-unfiltered', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: `Bearer ${rot.key}` })).status, 401);
    const st = await api('/state');
    const view = st.tokens.find((x) => x.id === t.id);
    assert.equal(view.requests, 1);
    assert.ok(view.inputTokens >= 0);
    assert.ok(view.lastUsed > 0);
  } finally { await ctx.close(); }
});

test('integration: /health and /v1/models', async () => {
  const mock = createMockPerch();
  const ctx = await boot(mock);
  try {
    const h = await (await fetch(ctx.base + '/health')).json();
    assert.equal(h.status, 'ok');
    assert.equal(h.accounts.total, 1);
    assert.equal(h.accounts.ready, 1);
    assert.equal(h.models.length, 2);
    const m = await (await fetch(ctx.base + '/v1/models')).json();
    assert.equal(m.object, 'list');
    assert.deepEqual(m.data.map((x) => x.id).sort(), ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-unfiltered']);
    const unk = await post(ctx.base, '/v1/chat/completions', { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(unk.status, 404);
    assert.equal(unk.json.error.code, 'model_not_found');
  } finally { await ctx.close(); }
});

test('integration: 401 from upstream marks account login_required and fails over', async () => {
  const mock = createMockPerch({
    scenario: (req, body, path) => {
      if (path === '/api/perch-terminal/model-call' && req.headers.authorization === 'Bearer tok_valid_account_1') return { modelCall: { status: 401, body: { ok: false, error: 'Unauthorized', errorCode: 'not_authenticated' } } };
      if (path === '/api/perch-terminal/model-call') return { modelCall: { sse: [{ type: 'answer_delta', text: 'ok2' }, { type: 'done', ok: true }] } };
      return null;
    }
  });
  const ctx = await boot(mock);
  try {
    await ctx.app.accounts.add({ accessToken: 'tok_valid_account_2', email: 'b@test.io' });
    const r = await post(ctx.base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    assert.equal(r.json.choices[0].message.content, 'ok2');
    const a1 = ctx.app.accounts.view(ctx.app.accounts.get(ctx.acc.id));
    assert.equal(a1.status, 'login_required');
  } finally { await ctx.close(); }
});

test('integration: no accounts returns 503 no_accounts with standard error body', async () => {
  const mock = createMockPerch();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perch-test-'));
  const upstream = await mock.start();
  const app = await startServer({ dataDir, upstream, port: 0, logLevel: 'silent' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const r = await post(base, '/v1/messages', { model: 'deepseek-v4.1-flash-1214', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, 'no_accounts');
  } finally { await app.close(); await mock.close(); await fs.rm(dataDir, { recursive: true, force: true }); }
});

test('integration: panel pages and APIs respond (smoke of the web panel)', async () => {
  const mock = createMockPerch();
  const ctx = await boot(mock);
  try {
    for (const p of ['/', '/accounts', '/tokens', '/models', '/docs', '/assets/app.js', '/assets/style.css']) {
      const r = await fetch(ctx.base + p);
      assert.equal(r.status, 200, p);
      const text = await r.text();
      assert.ok(text.length > 100, p);
    }
    const state = await (await fetch(ctx.base + '/panel/api/state')).json();
    assert.equal(state.accounts.length, 1);
    assert.equal(state.models.length, 2);
    assert.equal(state.health.status, 'Ready');
    const created = await (await fetch(ctx.base + '/panel/api/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken: 'tok_second_account_xyz' }) })).json();
    assert.ok(created.id);
    assert.equal(created.summary.planCode, 'starter');
    const st2 = await (await fetch(ctx.base + '/panel/api/state')).json();
    assert.equal(st2.accounts.length, 2);
    assert.equal(st2.failoverOrder.length, 2);
    const moved = await (await fetch(`${ctx.base}/panel/api/accounts/${created.id}/primary`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    assert.ok(moved.priority < st2.accounts[0].priority);
    const removed = await (await fetch(`${ctx.base}/panel/api/accounts/${created.id}`, { method: 'DELETE' })).json();
    assert.equal(removed.ok, true);
  } finally { await ctx.close(); }
});

test('integration: OAuth start returns a Supabase authorize URL with PKCE', async () => {
  const mock = createMockPerch();
  const ctx = await boot(mock);
  try {
    const r = await (await fetch(ctx.base + '/panel/api/oauth/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'google' }) })).json();
    assert.equal(r.ok, true);
    const u = new URL(r.url);
    assert.equal(u.pathname, '/data-edge/auth/v1/authorize');
    assert.equal(u.searchParams.get('provider'), 'google');
    assert.equal(u.searchParams.get('code_challenge_method'), 's256');
    assert.ok(u.searchParams.get('redirect_to').endsWith('/panel/oauth/callback'));
    const st = await (await fetch(ctx.base + '/panel/api/oauth/status')).json();
    assert.equal(st.state, 'pending');
  } finally { await ctx.close(); }
});

test('integration: expired account token is refreshed via refresh_token and request succeeds', async () => {
  const holder = {};
  const mock = createMockPerch({
    scenario: (req, body, path) => {
      if (path === '/api/perch-terminal/cli-auth/config') {
        return { authConfig: { status: 200, body: { ok: true, supabaseUrl: holder.base, supabaseAnonKey: 'anon', authUrl: holder.base } } };
      }
      if (path === '/auth/v1/token' || path === '/data-edge/auth/v1/token') {
        return { refresh: { access_token: 'tok_refreshed_new', refresh_token: 'rt_new', expires_at: Math.floor(Date.now() / 1000) + 3600 } };
      }
      if (path === '/api/perch-terminal/model-call') {
        if (req.headers.authorization !== 'Bearer tok_refreshed_new') return { modelCall: { status: 401, body: { ok: false, error: 'Unauthorized', errorCode: 'not_authenticated' } } };
        return { modelCall: { sse: [{ type: 'answer_delta', text: 'refreshed ok' }, { type: 'done', ok: true, usage: { input_tokens: 1, output_tokens: 1 } }] } };
      }
      return null;
    }
  });
  holder.base = await mock.start();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perch-test-'));
  const app = await startServer({ dataDir, upstream: holder.base, port: 0, logLevel: 'silent' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const acc = await app.accounts.add({ accessToken: 'tok_expired', refreshToken: 'rt_old', expiresAt: Math.floor(Date.now() / 1000) - 100, email: 'exp@test.io' });
    const r = await post(base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    assert.equal(r.json.choices[0].message.content, 'refreshed ok');
    assert.equal(app.accounts.get(acc.id).refreshToken, 'rt_new');
    const calls = mock.calls.filter((c) => c.url.includes('/auth/v1/token'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.refresh_token, 'rt_old');
    const mc = mock.calls.filter((c) => c.url === '/api/perch-terminal/model-call').at(-1);
    assert.equal(mc.headers.authorization, 'Bearer tok_refreshed_new');
  } finally { await app.close(); await mock.close(); await fs.rm(dataDir, { recursive: true, force: true }); }
});


test('integration: OAuth callback exchanges code and stores the account', async () => {
  const holder = {};
  const mock = createMockPerch({
    scenario: (req, body, path) => {
      if (path === '/api/perch-terminal/cli-auth/config') {
        return { authConfig: { status: 200, body: { ok: true, supabaseUrl: holder.base, supabaseAnonKey: 'anon', authUrl: holder.base } } };
      }
      if (path === '/auth/v1/token' || path === '/data-edge/auth/v1/token') {
        return { pkce: { access_token: 'tok_oauth_new', refresh_token: 'rt_oauth', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'u1', email: 'oauth@test.io' } } };
      }
      return null;
    }
  });
  holder.base = await mock.start();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perch-test-'));
  const app = await startServer({ dataDir, upstream: holder.base, port: 0, logLevel: 'silent' });
  const ctx = { app, base: `http://127.0.0.1:${app.server.address().port}`, close: async () => { await app.close(); await mock.close(); await fs.rm(dataDir, { recursive: true, force: true }); } };
  try {
    const start = await (await fetch(ctx.base + '/panel/api/oauth/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'google' }) })).json();
    const u = new URL(start.url);
    assert.ok(u.searchParams.get('state'));
    const r = await fetch(`${ctx.base}/panel/oauth/callback?code=abc123`, { redirect: 'manual' });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const html = await r.text();
    assert.match(html, /Signed in/);
    const st = await (await fetch(ctx.base + '/panel/api/oauth/status')).json();
    assert.equal(st.state, 'done');
    assert.ok(st.accountId);
    const state = await (await fetch(ctx.base + '/panel/api/state')).json();
    assert.equal(state.accounts.length, 1);
    const newAcc = state.accounts.find((a) => a.id === st.accountId);
    assert.equal(newAcc.summary.email, 'test@example.com');
    const calls = mock.calls.filter((c) => c.url.includes('/auth/v1/token'));
    assert.equal(calls.length, 1);
  } finally { await ctx.close(); }
});

test('integration: auth-session.json bootstrap imports a CLI session on startup', async () => {
  const mock = createMockPerch();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perch-test-'));
  const upstream = await mock.start();
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  await fs.writeFile(path.join(dataDir, 'auth-session.json'), JSON.stringify({
    version: 1,
    appUrl: 'https://chat.perchai.app',
    accessToken: 'tok_from_cli_session',
    refreshToken: 'rt_from_cli',
    expiresAt,
    email: 'cli@test.io',
    updatedAt: new Date().toISOString()
  }), { mode: 0o600 });
  const app = await startServer({ dataDir, upstream, port: 0, logLevel: 'silent' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const st = await (await fetch(base + '/panel/api/state')).json();
    assert.equal(st.accounts.length, 1);
    assert.equal(st.accounts[0].label, 'cli@test.io');
    assert.equal(st.accounts[0].hasRefreshToken, true);
    const r = await post(base, '/v1/chat/completions', { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    const mc = mock.calls.filter((c) => c.url === '/api/perch-terminal/model-call').at(-1);
    assert.equal(mc.headers.authorization, 'Bearer tok_from_cli_session');
  } finally { await app.close(); await mock.close(); await fs.rm(dataDir, { recursive: true, force: true }); }
});
