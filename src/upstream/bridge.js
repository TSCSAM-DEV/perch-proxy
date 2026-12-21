import { ApiError } from '../core/errors.js';
import { uid, estimateTokens, sleep } from '../core/util.js';
import { buildPerchPayload } from './request-builder.js';
import { PerchEventParser } from './parser.js';
import { translateUpstreamError, parseErrorBody } from './errors.js';

/**
 * PerchBridge: runs one canonical request against Perch with multi-account failover.
 *
 * Guarantees:
 *  - Failover / retry happens ONLY before the first event is delivered to the caller.
 *  - Output events (thinking/text) are delivered live while the SSE stream is read.
 *  - Tool calls are buffered until the stream ends, then delivered as complete, valid-JSON
 *    argument strings (so a `stream_restart` or a partial JSON fragment can never leak).
 *  - `usage` and `finish` are delivered exactly once at the end.
 *  - Client abort aborts the upstream fetch immediately and frees all timers.
 *  - Usage is always reported (real from Perch or estimated).
 */
export class PerchBridge {
  constructor({ accounts, client, config, logger, bus }) {
    this.accounts = accounts;
    this.client = client;
    this.config = config;
    this.log = logger;
    this.bus = bus;
    this.startedAt = Date.now();
  }

  _buildPayload(req) { return buildPerchPayload(req); }

  /**
   * Stream run: onEvent(canonicalEvent) for each event.
   * Throws ApiError only when the failure happens before any event was delivered.
   */
  async stream(req, onEvent, signal) {
    return this._attemptLoop(req, signal, onEvent);
  }

  /** Non-stream run: collects everything into one result object. */
  async run(req, signal) {
    let result = null;
    const events = [];
    await this._attemptLoop(req, signal, (ev) => events.push(ev));
    result = assembleResult(req, events);
    return result;
  }

  async _attemptLoop(req, signal, onEvent) {
    const modelId = req.model;
    const candidates = this.accounts.candidates(modelId);
    if (!candidates.length) {
      const anyAccount = this.accounts.accounts.some((a) => a.enabled !== false && !a.needsLogin);
      if (!anyAccount) throw new ApiError(503, 'no_accounts', 'No Perch account is configured. Add one in the panel (Accounts).');
      throw new ApiError(429, 'all_accounts_limited', 'All Perch accounts are rate-limited or unavailable. Try again shortly.', { retryAfter: 30 });
    }

    let lastError = null;
    for (const account of candidates) {
      if (signal?.aborted) throw new ApiError(499, 'client_closed', 'Client closed request');
      await this.accounts.ensureFreshToken(account).catch(() => {});
      let emitted = false;
      const deliver = (ev) => { emitted = true; onEvent(ev); };
      try {
        const payload = this._buildPayload(req);

        // 1) mint a short-lived turn ticket (per call)
        try {
          const ticket = await this.client.getTurnTicket(account, { surface: 'web', profile: 'standard', signal });
          account.ticket = ticket.ticket;
          account.runId = ticket.runId || uid('run_');
        } catch (err) {
          if (err.status === 401) { await this.accounts.markLimited(account, { status: 401, code: 'session_expired' }); throw err; }
          if (err.status === 429) { await this.accounts.markLimited(account, { status: 429, code: err.code || 'turn_rate_limited', retryAfter: err.retryAfter || 5 }); throw err; }
          this.log?.debug('turn ticket unavailable, continuing without ticket', account.id, err.message);
        }

        // 2) open the model call
        const { res, cleanup } = await this.client.startModelCall(account, payload, signal);
        try {
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            const payloadErr = parseErrorBody(text);
            const apiErr = translateUpstreamError({ status: res.status, payload: payloadErr, rawText: text, model: modelId });
            const ra = res.headers.get('retry-after');
            if (ra && apiErr.extra && apiErr.extra.retryAfter == null && Number(ra) > 0) apiErr.extra.retryAfter = Number(ra);
            if ([401, 403, 429].includes(res.status)) {
              await this.accounts.markLimited(account, {
                status: res.status,
                code: apiErr.code,
                modelId: res.status === 403 ? modelId : null,
                retryAfter: apiErr.extra?.retryAfter || (ra ? Number(ra) : null)
              });
            }
            throw apiErr;
          }

          const parser = new PerchEventParser({ tools: req.tools });
          const startedAt = Date.now();
          for await (const raw of this.client.readSse(res, signal)) {
            if (signal?.aborted) break;
            const events = parser.push(raw);
            for (const ev of events) {
              if (ev.type === 'tool_call') continue; // buffered until the stream ends
              deliver(ev);
            }
            if (parser.failed) break;
          }
          if (signal?.aborted) return;

          if (parser.failed) {
            const f = parser.failed;
            const isContext = !!f.contextOverflow || f.errorCode === 'context_overflow';
            const apiErr = translateUpstreamError({
              status: isContext ? 400 : (f.errorCode === 'usage_limit_reached' ? 429 : 502),
              payload: { ok: false, error: f.error, errorCode: f.errorCode, limit: f.limit, contextOverflow: f.contextOverflow },
              model: modelId
            });
            if (apiErr.status === 429) await this.accounts.markLimited(account, { status: 429, code: apiErr.code, modelId });
            throw apiErr;
          }

          const sealed = parser.toolOrder.map((key) => parser.toolStates.get(key)).filter((st) => st && st.name);
          if (!parser.done && !parser.text && !parser.reasoning && !sealed.length) {
            throw new ApiError(502, 'upstream_empty', 'The upstream stream ended without any content.');
          }

          // seal tool calls with complete JSON arguments, emitted once
          for (const st of sealed) {
            const finalArgs = completeJson(st.sentArgs);
            st.sentArgs = finalArgs;
            deliver({ type: 'tool_call', index: st.index, id: st.id, name: st.name, arguments: finalArgs });
          }

          // usage (real from Perch or estimated)
          let usage = parser.usage;
          if (!usage) {
            const outText = (parser.reasoning || '') + (parser.text || '');
            const outTokens = estimateTokens(outText) + sealed.reduce((n, st) => n + Math.ceil(st.sentArgs.length / 4), 0);
            usage = { input_tokens: 0, output_tokens: outTokens, total_tokens: outTokens, cached_tokens: 0, reasoning_tokens: parser.reasoning ? estimateTokens(parser.reasoning) : 0, estimated: true };
          }
          deliver({ type: 'usage', usage });
          deliver({ type: 'finish', reason: sealed.length ? 'tool_calls' : 'stop' });

          await this.accounts.markOk(account);
          this.accounts.recordUsage(account, modelId, usage);
          return { text: parser.text, reasoning: parser.reasoning, tool_calls: sealed.map((st) => ({ id: st.id, name: st.name, arguments: st.sentArgs })), usage, finish_reason: sealed.length ? 'tool_calls' : 'stop', durationMs: Date.now() - startedAt, accountId: account.id };
        } finally {
          cleanup();
        }
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') return;
        lastError = err;
        const status = err instanceof ApiError ? err.status : 502;
        this.log?.warn(`account ${account.id} failed (${status}): ${err.message}`);
        if (emitted) {
          // The stream has already begun: never retry; surface a canonical error event.
          onEvent({ type: 'error', error: { status, code: err.code || 'upstream_error', message: err.message, type: 'api_error', retryAfter: err.extra?.retryAfter } });
          return;
        }
        continue; // pre-stream failure: try the next account
      }
    }
    throw lastError || new ApiError(502, 'upstream_error', 'All accounts failed');
  }
}

export function assembleResult(req, events) {
  let text = '';
  let reasoning = '';
  let usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 };
  let finish_reason = 'stop';
  const toolCalls = [];
  for (const ev of events) {
    if (ev.type === 'text') text += ev.text;
    else if (ev.type === 'thinking') reasoning += ev.text;
    else if (ev.type === 'tool_call') toolCalls.push({ id: ev.id, name: ev.name, arguments: ev.arguments });
    else if (ev.type === 'usage') usage = ev.usage;
    else if (ev.type === 'finish') finish_reason = ev.reason;
  }
  return { id: req.meta.id, model: req.model, text, reasoning, tool_calls: toolCalls, usage, finish_reason: toolCalls.length ? 'tool_calls' : finish_reason };
}

/** Make sure a JSON argument string is complete; if it was truncated, try to close it. */
export function completeJson(str) {
  const s = (str || '').trim();
  if (!s) return '{}';
  try { JSON.parse(s); return s; } catch { /* fallthrough */ }
  let inStr = false, esc = false;
  const stack = [];
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = s;
  if (inStr) out += '"';
  while (stack.length) out += stack.pop() === '{' ? '}' : ']';
  try { JSON.parse(out); return out; } catch { return '{}'; }
}
