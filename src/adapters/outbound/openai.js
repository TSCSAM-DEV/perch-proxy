import { uid } from '../../core/util.js';

export const DEFAULT_REASONING_TAG = '<think>';

function emptyUsage() {
  return { input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 };
}

/**
 * OpenAI Chat Completions encoder — stream and non-stream.
 * Guarantees:
 *  - one role chunk first, then deltas with stable id/model/created
 *  - reasoning_content and content are never both sent in one delta
 *  - tool_calls carry stable index/id and streamed argument fragments exactly once
 *  - finish_reason and usage emitted exactly once at the end, then [DONE]
 */
export class OpenAIStreamEncoder {
  constructor(req) {
    this.req = req;
    this.id = req.meta.id;
    this.model = req.model;
    this.created = Math.floor(Date.now() / 1000);
    this.started = false;
    this.finished = false;
    this.reasoningOpen = false;
    this.toolCalls = new Map(); // index -> { id, name, started }
    this.usage = null;
    this.reasoningFormat = 'field';
    this.reasoningTag = DEFAULT_REASONING_TAG;
    this.reasoningBuf = '';
    this.contentBuf = '';
    this.roleEmitted = false;
    this.sawReasoning = false;
    this.sawContent = false;
    this.finishReason = null;
  }

  configure({ reasoningFormat, reasoningTag } = {}) {
    if (reasoningFormat) this.reasoningFormat = reasoningFormat;
    if (reasoningTag) this.reasoningTag = reasoningTag;
  }

  _chunk(delta, finishReason = null, usage = null) {
    const obj = {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: finishReason || usage ? [{ index: 0, delta, logprobs: null, finish_reason: finishReason }] : [{ index: 0, delta, logprobs: null, finish_reason: null }]
    };
    if (usage) obj.usage = usage;
    return obj;
  }

  _roleChunk() {
    if (this.roleEmitted) return [];
    this.roleEmitted = true;
    this.started = true;
    return [{ event: null, data: this._chunk({ role: 'assistant', content: '' }) }];
  }

  /** Map canonical events to OpenAI chunk frames. Returns array of { event, data } or null. */
  encode(ev) {
    const frames = [];
    if (ev.type === 'start') return frames;
    if (ev.type === 'thinking') {
      this.sawReasoning = true;
      const text = ev.text || '';
      if (!text) return frames;
      if (this.reasoningFormat === 'tag') {
        const piece = (this.reasoningBuf === '' ? this.reasoningTag : '') + text;
        this.reasoningBuf += text;
        frames.push(...this._roleChunk());
        frames.push({ event: null, data: this._chunk({ content: piece }) });
      } else {
        frames.push(...this._roleChunk());
        frames.push({ event: null, data: this._chunk({ reasoning_content: text }) });
      }
      return frames;
    }
    if (ev.type === 'text') {
      const text = ev.text || '';
      if (!text) return frames;
      this.sawContent = true;
      let piece = text;
      if (this.reasoningFormat === 'tag' && this.sawReasoning && !this._reasoningClosed) {
        this._reasoningClosed = true;
        piece = `</think>` + text;
      }
      frames.push(...this._roleChunk());
      frames.push({ event: null, data: this._chunk({ content: piece }) });
      return frames;
    }
    if (ev.type === 'tool_call') {
      this.sawContent = true;
      frames.push(...this._roleChunk());
      const idx = Number.isInteger(ev.index) ? ev.index : 0;
      let tc = this.toolCalls.get(idx);
      if (!tc) {
        tc = { id: ev.id || uid('call_'), name: ev.name || '', started: false };
        this.toolCalls.set(idx, tc);
      }
      if (ev.id) tc.id = ev.id;
      if (ev.name) tc.name = ev.name;
      const args = typeof ev.arguments === 'string' ? ev.arguments : JSON.stringify(ev.arguments ?? {});
      if (!tc.started) {
        tc.started = true;
        frames.push({ event: null, data: this._chunk({ tool_calls: [{ index: idx, id: tc.id, type: 'function', function: { name: tc.name, arguments: '' } }] }) });
      }
      if (args) {
        frames.push({ event: null, data: this._chunk({ tool_calls: [{ index: idx, id: tc.id, type: 'function', function: { arguments: args } }] }) });
      }
      return frames;
    }
    if (ev.type === 'usage') {
      this.usage = { ...emptyUsage(), ...(ev.usage || {}) };
      return frames;
    }
    if (ev.type === 'finish') {
      this.finishReason = ev.reason || 'stop';
      return frames;
    }
    if (ev.type === 'error') {
      return [{ event: 'error', data: { error: { message: ev.error?.message || 'Upstream error', type: ev.error?.type || 'api_error', code: ev.error?.code || 'upstream_error' } } }];
    }
    return frames;
  }

  /** Emit finish chunk + usage chunk + [DONE]. Call once. */
  finish() {
    if (this.finished) return [];
    this.finished = true;
    const frames = [];
    if (!this.roleEmitted) frames.push(...this._roleChunk());
    if (this.reasoningFormat === 'tag' && this.sawReasoning && !this._reasoningClosed) {
      this._reasoningClosed = true;
      frames.push({ event: null, data: this._chunk({ content: '</think>' }) });
    }
    const hasTools = this.toolCalls.size > 0;
    const finishReason = hasTools && (!this.finishReason || this.finishReason === 'stop') ? 'tool_calls' : (this.finishReason || 'stop');
    const usage = this.usage || emptyUsage();
    frames.push({ event: null, data: this._chunk({}, finishReason, null) });
    if (this.req.include_usage !== false) {
      const u = {
        prompt_tokens: usage.input_tokens || 0,
        completion_tokens: usage.output_tokens || 0,
        total_tokens: usage.total_tokens || (usage.input_tokens || 0) + (usage.output_tokens || 0),
        prompt_tokens_details: { cached_tokens: usage.cached_tokens || 0 },
        completion_tokens_details: { reasoning_tokens: usage.reasoning_tokens || 0 }
      };
      frames.push({ event: null, data: { id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [], usage: u } });
    }
    frames.push({ event: null, data: '[DONE]' });
    return frames;
  }

  /** Build a complete non-stream chat.completion object from a final result. */
  static nonStream(req, result) {
    const usage = result.usage || emptyUsage();
    const message = { role: 'assistant' };
    const reasoningFormat = result.reasoningFormat || 'field';
    if (result.reasoning && reasoningFormat === 'field') {
      message.reasoning_content = result.reasoning;
      if (result.text) message.content = result.text;
    } else if (result.reasoning && reasoningFormat === 'tag') {
      message.content = `${DEFAULT_REASONING_TAG}${result.reasoning}</think>${result.text || ''}`;
    } else {
      message.content = result.text || '';
    }
    if (result.tool_calls?.length) {
      message.tool_calls = result.tool_calls.map((tc, i) => ({
        id: tc.id || uid('call_'),
        type: 'function',
        function: { name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) },
        index: i
      }));
    }
    const finishReason = result.tool_calls?.length ? 'tool_calls' : (result.finish_reason || 'stop');
    const out = {
      id: req.meta.id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: req.model,
      choices: [{ index: 0, message, logprobs: null, finish_reason: finishReason }],
      usage: {
        prompt_tokens: usage.input_tokens || 0,
        completion_tokens: usage.output_tokens || 0,
        total_tokens: usage.total_tokens || (usage.input_tokens || 0) + (usage.output_tokens || 0),
        prompt_tokens_details: { cached_tokens: usage.cached_tokens || 0 },
        completion_tokens_details: { reasoning_tokens: usage.reasoning_tokens || 0 }
      }
    };
    return out;
  }
}
