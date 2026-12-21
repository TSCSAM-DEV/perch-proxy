import { uid } from '../../core/util.js';

function emptyUsage() {
  return { input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 };
}

/**
 * OpenAI Responses API encoder — stream and non-stream.
 * Stream events follow the Responses event names: response.created, response.output_item.added,
 * response.reasoning_summary_text.delta, response.output_text.delta, response.function_call_arguments.delta,
 * response.output_item.done, response.completed.
 */
export class ResponsesStreamEncoder {
  constructor(req) {
    this.req = req;
    this.id = req.meta.id;
    this.model = req.model;
    this.created = Math.floor(Date.now() / 1000);
    this.started = false;
    this.finished = false;
    this.seq = 0;
    this.items = []; // output items
    this.current = null; // { kind: 'reasoning'|'message'|'function_call', index, outputIndex, id, text/args }
    this.usage = emptyUsage();
    this.finishReason = null;
    this.toolCounter = 0;
    this.toolItems = new Map();
  }

  _ev(type, payload) {
    return { event: type, data: { type, sequence_number: this.seq++, ...payload } };
  }

  _start() {
    if (this.started) return [];
    this.started = true;
    const response = { id: this.id, object: 'response', created_at: this.created, status: 'in_progress', model: this.model, output: [], error: null, incomplete_details: null, usage: null };
    this.response = response;
    return [this._ev('response.created', { response })];
  }

  _closeCurrent() {
    if (!this.current) return [];
    const frames = [];
    const cur = this.current;
    if (cur.kind === 'reasoning') {
      const item = { id: cur.id, type: 'reasoning', summary: [{ type: 'summary_text', text: cur.text }] };
      cur.item = item;
      frames.push(this._ev('response.reasoning_summary_text.done', { item_id: cur.id, output_index: cur.outputIndex, content_index: 0, text: cur.text }));
      frames.push(this._ev('response.output_item.done', { output_index: cur.outputIndex, item }));
    } else if (cur.kind === 'message') {
      const item = { id: cur.id, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: cur.text, annotations: [] }] };
      cur.item = item;
      frames.push(this._ev('response.output_text.done', { item_id: cur.id, output_index: cur.outputIndex, content_index: 0, text: cur.text }));
      frames.push(this._ev('response.content_part.done', { item_id: cur.id, output_index: cur.outputIndex, content_index: 0, part: { type: 'output_text', text: cur.text, annotations: [] } }));
      frames.push(this._ev('response.output_item.done', { output_index: cur.outputIndex, item }));
    } else if (cur.kind === 'function_call') {
      const item = { id: cur.id, type: 'function_call', status: 'completed', call_id: cur.callId, name: cur.name, arguments: cur.args };
      cur.item = item;
      frames.push(this._ev('response.function_call_arguments.done', { item_id: cur.id, output_index: cur.outputIndex, arguments: cur.args }));
      frames.push(this._ev('response.output_item.done', { output_index: cur.outputIndex, item }));
    }
    this.items.push(cur.item);
    this.current = null;
    return frames;
  }

  encode(ev) {
    const frames = [];
    if (ev.type === 'start') return frames;
    if (ev.type === 'thinking') {
      const text = ev.text || '';
      if (!text) return frames;
      frames.push(...this._start());
      if (!this.current || this.current.kind !== 'reasoning') {
        frames.push(...this._closeCurrent());
        const outputIndex = this.items.length;
        const id = uid('rs_');
        this.current = { kind: 'reasoning', outputIndex, id, text: '' };
        frames.push(this._ev('response.output_item.added', { output_index: outputIndex, item: { id, type: 'reasoning', summary: [] } }));
        frames.push(this._ev('response.reasoning_summary_part.added', { item_id: id, output_index: outputIndex, summary_index: 0, part: { type: 'summary_text', text: '' } }));
      }
      this.current.text += text;
      frames.push(this._ev('response.reasoning_summary_text.delta', { item_id: this.current.id, output_index: this.current.outputIndex, summary_index: 0, delta: text }));
      return frames;
    }
    if (ev.type === 'text') {
      const text = ev.text || '';
      if (!text) return frames;
      frames.push(...this._start());
      if (!this.current || this.current.kind !== 'message') {
        frames.push(...this._closeCurrent());
        const outputIndex = this.items.length;
        const id = uid('msg_');
        this.current = { kind: 'message', outputIndex, id, text: '' };
        frames.push(this._ev('response.output_item.added', { output_index: outputIndex, item: { id, type: 'message', status: 'in_progress', role: 'assistant', content: [] } }));
        frames.push(this._ev('response.content_part.added', { item_id: id, output_index: outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }));
      }
      this.current.text += text;
      frames.push(this._ev('response.output_text.delta', { item_id: this.current.id, output_index: this.current.outputIndex, content_index: 0, delta: text }));
      return frames;
    }
    if (ev.type === 'tool_call') {
      frames.push(...this._start());
      const toolIdx = Number.isInteger(ev.index) ? ev.index : 0;
      let cur = this.toolItems.get(toolIdx);
      const args = typeof ev.arguments === 'string' ? ev.arguments : JSON.stringify(ev.arguments ?? {});
      if (!cur) {
        frames.push(...this._closeCurrent());
        const outputIndex = this.items.length + this.toolItems.size;
        const id = uid('fc_');
        cur = { kind: 'function_call', outputIndex, id, callId: ev.id || uid('call_'), name: ev.name || '', args: '', opened: false };
        this.toolItems.set(toolIdx, cur);
        this.pendingTool = cur;
      }
      if (!cur.opened) {
        cur.opened = true;
        this.current = cur;
        frames.push(this._ev('response.output_item.added', { output_index: cur.outputIndex, item: { id: cur.id, type: 'function_call', status: 'in_progress', call_id: cur.callId, name: cur.name, arguments: '' } }));
      }
      if (args) {
        cur.args += args;
        frames.push(this._ev('response.function_call_arguments.delta', { item_id: cur.id, output_index: cur.outputIndex, delta: args }));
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
      return [this._ev('error', { message: ev.error?.message || 'Upstream error', code: ev.error?.code || 'upstream_error' })];
    }
    return frames;
  }

  finish() {
    if (this.finished) return [];
    this.finished = true;
    const frames = [];
    frames.push(...this._start());
    frames.push(...this._closeCurrent());
    const usage = this.usage || emptyUsage();
    const response = {
      ...this.response,
      status: 'completed',
      output: this.items,
      usage: {
        input_tokens: usage.input_tokens || 0,
        input_tokens_details: { cached_tokens: usage.cached_tokens || 0 },
        output_tokens: usage.output_tokens || 0,
        output_tokens_details: { reasoning_tokens: usage.reasoning_tokens || 0 },
        total_tokens: usage.total_tokens || (usage.input_tokens || 0) + (usage.output_tokens || 0)
      }
    };
    frames.push(this._ev('response.completed', { response }));
    return frames;
  }

  static nonStream(req, result) {
    const usage = result.usage || emptyUsage();
    const output = [];
    if (result.reasoning) output.push({ id: uid('rs_'), type: 'reasoning', summary: [{ type: 'summary_text', text: result.reasoning }] });
    if (result.text || (!result.tool_calls?.length && !result.reasoning)) output.push({ id: uid('msg_'), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: result.text || '', annotations: [] }] });
    for (const tc of result.tool_calls || []) {
      output.push({ id: uid('fc_'), type: 'function_call', status: 'completed', call_id: tc.id || uid('call_'), name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) });
    }
    return {
      id: req.meta.id,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status: 'completed',
      model: req.model,
      output,
      error: null,
      incomplete_details: result.finish_reason === 'length' ? { reason: 'max_output_tokens' } : null,
      usage: {
        input_tokens: usage.input_tokens || 0,
        input_tokens_details: { cached_tokens: usage.cached_tokens || 0 },
        output_tokens: usage.output_tokens || 0,
        output_tokens_details: { reasoning_tokens: usage.reasoning_tokens || 0 },
        total_tokens: usage.total_tokens || (usage.input_tokens || 0) + (usage.output_tokens || 0)
      }
    };
  }
}
