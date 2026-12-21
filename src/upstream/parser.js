import { uid, estimateTokens } from '../core/util.js';

/**
 * Perch SSE event parser: raw upstream events -> canonical events.
 *
 * Raw vocabulary (observed in the official web client):
 *   reasoning_delta { text }            -> thinking
 *   answer_delta    { text }            -> text
 *   tool_call_delta { toolCalls:[...] } -> tool_call (full accumulated objects, diffed by id)
 *   tool_use_end    { toolCalls:[...] } -> tool_call (sealed) — only used if no delta was seen
 *   done            { ok, text, toolCalls, usage, error, errorCode, limit, contextOverflow, model, provider, ... }
 *   error           { message }
 *   stream_restart  { reason }          -> reset accumulated state (resend)
 *   status / citations / artifact / retrying / model_call_failed / continuation_seam -> ignored for now
 */
export class PerchEventParser {
  constructor({ tools = [] } = {}) {
    this.tools = tools;
    this.toolStates = new Map(); // key(id) -> { id, name, sentArgs, index }
    this.toolOrder = [];
    this.text = '';
    this.reasoning = '';
    this.usage = null;
    this.done = null;
    this.failed = null;
    this.restarts = 0;
    this.sawToolDelta = false;
    this.emittedToolCalls = false;
    this.toolIndexByKey = new Map();
    this.nextToolIndex = 0;
  }

  resetForRestart() {
    this.toolStates = new Map();
    this.toolOrder = [];
    this.text = '';
    this.reasoning = '';
    this.usage = null;
    this.done = null;
    this.sawToolDelta = false;
    this.emittedToolCalls = false;
    this.toolIndexByKey = new Map();
    this.nextToolIndex = 0;
    this.restarts++;
  }

  /** Feed one raw SSE JSON object; returns array of canonical events. */
  push(raw) {
    const out = [];
    if (!raw || typeof raw !== 'object') return out;
    const type = raw.type;
    if (type === 'reasoning_delta' && typeof raw.text === 'string' && raw.text) {
      this.reasoning += raw.text;
      out.push({ type: 'thinking', text: raw.text });
      return out;
    }
    if (type === 'answer_delta' && typeof raw.text === 'string' && raw.text) {
      this.text += raw.text;
      out.push({ type: 'text', text: raw.text });
      return out;
    }
    if ((type === 'tool_call_delta' || type === 'tool_use_end') && Array.isArray(raw.toolCalls)) {
      if (type === 'tool_call_delta') this.sawToolDelta = true;
      if (type === 'tool_use_end' && this.sawToolDelta) {
        // deltas already streamed; only emit calls that never appeared in deltas
        for (const tc of raw.toolCalls) {
          const key = tc.id || tc.name;
          if (!this.toolStates.has(key)) out.push(...this._toolUpdate(tc));
        }
        return out;
      }
      for (const tc of raw.toolCalls) out.push(...this._toolUpdate(tc));
      return out;
    }
    if (type === 'done') {
      this.done = raw;
      if (raw.ok === false) {
        this.failed = { error: raw.error || 'Model call failed', errorCode: raw.errorCode, limit: raw.limit, contextOverflow: raw.contextOverflow };
      } else {
        const u = normalizeUsage(raw);
        if (u) {
          this.usage = u;
          out.push({ type: 'usage', usage: u });
        }
        if (Array.isArray(raw.toolCalls) && raw.toolCalls.length && !this.toolOrder.length) {
          for (const tc of raw.toolCalls) out.push(...this._toolUpdate(tc));
        }
      }
      return out;
    }
    if (type === 'stream_restart') {
      this.resetForRestart();
      return out;
    }
    if (type === 'error') {
      this.failed = { error: raw.message || 'Stream error', errorCode: raw.errorCode || 'stream_error' };
      return out;
    }
    return out;
  }

  _toolUpdate(tc) {
    const out = [];
    if (!tc || typeof tc !== 'object') return out;
    const name = tc.name || tc.function?.name;
    const rawArgs = tc.arguments ?? tc.function?.arguments ?? tc.input ?? {};
    const argsStr = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
    const key = tc.id || tc.name || `tool_${this.toolOrder.length}`;
    let st = this.toolStates.get(key);
    if (!st) {
      const index = this.nextToolIndex++;
      st = { id: tc.id || uid('call_'), name: name || '', sentArgs: '', index, sentName: false };
      this.toolStates.set(key, st);
      this.toolOrder.push(key);
      out.push({ type: 'tool_call', index, id: st.id, name: st.name, arguments: '' });
      st.sentName = true;
    } else if (name && !st.name) {
      st.name = name;
      out.push({ type: 'tool_call', index: st.index, id: st.id, name: st.name, arguments: '' });
    }
    // stream only the new suffix of the (accumulated) argument string
    if (argsStr.length > st.sentArgs.length && argsStr.startsWith(st.sentArgs)) {
      const delta = argsStr.slice(st.sentArgs.length);
      st.sentArgs = argsStr;
      out.push({ type: 'tool_call', index: st.index, id: st.id, name: st.name, arguments: delta });
      this.emittedToolCalls = true;
    }
    return out;
  }

  /** Assemble the final non-stream result from everything accumulated. */
  finalResult() {
    const toolCalls = [];
    for (const key of this.toolOrder) {
      const st = this.toolStates.get(key);
      if (!st || !st.name) continue;
      toolCalls.push({ id: st.id, name: st.name, arguments: st.sentArgs });
    }
    const usage = this.usage || estimateUsageFallback(this);
    return {
      id: uid('chatcmpl_'),
      text: this.text,
      reasoning: this.reasoning,
      tool_calls: toolCalls,
      usage,
      finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
      raw: this.done || null
    };
  }
}

export function normalizeUsage(raw) {
  const u = raw?.usage;
  if (!u || typeof u !== 'object') return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  const prompt = num(u.prompt_tokens) ?? num(u.input_tokens) ?? num(u.inputTokens);
  const completion = num(u.completion_tokens) ?? num(u.output_tokens) ?? num(u.outputTokens);
  const cacheRead = num(u.cache_read_input_tokens) ?? num(u.cacheReadInputTokens) ?? num(u.prompt_tokens_details?.cached_tokens);
  const cacheCreate = num(u.cache_creation_input_tokens) ?? num(u.cacheCreationInputTokens) ?? num(u.prompt_tokens_details?.cache_write_tokens);
  const reasoning = num(u.completion_tokens_details?.reasoning_tokens);
  const total = num(u.total_tokens) ?? num(u.totalTokens);
  if (prompt == null && completion == null && total == null) return null;
  const input = prompt != null ? Math.max(0, prompt - (cacheRead || 0) - (cacheCreate || 0)) : (num(u.input_tokens) ?? num(u.inputTokens) ?? 0);
  const output = completion ?? 0;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: total ?? (input + output),
    cached_tokens: cacheRead || 0,
    cache_creation_tokens: cacheCreate || 0,
    reasoning_tokens: reasoning || 0
  };
}

export function estimateUsageFallback(parser) {
  const outputText = (parser.reasoning || '') + (parser.text || '');
  let argsChars = 0;
  for (const st of parser.toolStates.values()) argsChars += st.sentArgs.length;
  const output = estimateTokens(outputText) + (argsChars ? Math.ceil(argsChars / 4) : 0);
  return { input_tokens: 0, output_tokens: output, total_tokens: output, cached_tokens: 0, reasoning_tokens: parser.reasoning ? estimateTokens(parser.reasoning) : 0, estimated: true };
}
