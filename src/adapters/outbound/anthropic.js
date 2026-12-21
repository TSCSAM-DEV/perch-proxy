import { uid } from '../../core/util.js';

function emptyUsage() {
  return { input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 };
}

/**
 * Anthropic Messages encoder — stream and non-stream.
 * Block state machine:
 *  - blocks open lazily on the first delta of a kind (thinking / text / tool_use)
 *  - all consecutive tokens of the same kind stream on one stable index
 *  - a block closes only when the kind changes or the message ends
 *  - message_start -> content_block_start/delta/stop -> message_delta -> message_stop, each once
 */
export class AnthropicStreamEncoder {
  constructor(req) {
    this.req = req;
    this.id = req.meta.id;
    this.model = req.model;
    this.started = false;
    this.finished = false;
    this.block = null; // { kind, index, toolIndex? }
    this.nextIndex = 0;
    this.openToolBlocks = new Map(); // toolIndex -> block index
    this.usage = emptyUsage();
    this.finishReason = null;
    this.thinkingChars = 0;
  }

  _startMessage() {
    if (this.started) return [];
    this.started = true;
    return [{ event: 'message_start', data: { type: 'message_start', message: { id: this.id, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } } }];
  }

  _closeBlock() {
    if (!this.block) return [];
    const frames = [{ event: 'content_block_stop', data: { type: 'content_block_stop', index: this.block.index } }];
    this.block = null;
    return frames;
  }

  _openBlock(kind, contentBlock, toolIndex = null) {
    const frames = [];
    frames.push(...this._closeBlock());
    const index = this.nextIndex++;
    this.block = { kind, index, toolIndex };
    frames.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: contentBlock } });
    return frames;
  }

  encode(ev) {
    const frames = [];
    if (ev.type === 'start') return frames;
    if (ev.type === 'thinking') {
      const text = ev.text || '';
      if (!text) return frames;
      this.thinkingChars += text.length;
      frames.push(...this._startMessage());
      if (!this.block || this.block.kind !== 'thinking') {
        frames.push(...this._openBlock('thinking', { type: 'thinking', thinking: '', signature: '' }));
      }
      frames.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: this.block.index, delta: { type: 'thinking_delta', thinking: text } } });
      return frames;
    }
    if (ev.type === 'text') {
      const text = ev.text || '';
      if (!text) return frames;
      frames.push(...this._startMessage());
      if (!this.block || this.block.kind !== 'text') {
        frames.push(...this._openBlock('text', { type: 'text', text: '' }));
      }
      frames.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: this.block.index, delta: { type: 'text_delta', text } } });
      return frames;
    }
    if (ev.type === 'tool_call') {
      frames.push(...this._startMessage());
      const toolIdx = Number.isInteger(ev.index) ? ev.index : 0;
      let blockIndex = this.openToolBlocks.get(toolIdx);
      if (blockIndex === undefined) {
        // open a new tool_use block (closes the current block if any)
        frames.push(...this._openBlock('tool_use', { type: 'tool_use', id: ev.id || uid('toolu_'), name: ev.name || '', input: {} }, toolIdx));
        blockIndex = this.block.index;
        this.openToolBlocks.set(toolIdx, blockIndex);
      } else {
        // return to an already-open tool block: close current and reopen is not allowed in Anthropic,
        // so this case should not occur with sequential tool streams; stream into the same index only if it is current.
        if (!this.block || this.block.index !== blockIndex) {
          return frames;
        }
      }
      const args = typeof ev.arguments === 'string' ? ev.arguments : JSON.stringify(ev.arguments ?? {});
      if (args) {
        frames.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: blockIndex, delta: { type: 'input_json_delta', partial_json: args } } });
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
      return [{ event: 'error', data: { type: 'error', error: { type: 'api_error', message: ev.error?.message || 'Upstream error' } } }];
    }
    return frames;
  }

  _stopReason() {
    const hasTools = this.openToolBlocks.size > 0;
    if (this.finishReason === 'length') return 'max_tokens';
    if (hasTools) return 'tool_use';
    return 'end_turn';
  }

  finish() {
    if (this.finished) return [];
    this.finished = true;
    const frames = [];
    frames.push(...this._startMessage());
    frames.push(...this._closeBlock());
    const usage = this.usage || emptyUsage();
    frames.push({
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: this._stopReason(), stop_sequence: null },
        usage: { input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0, cache_read_input_tokens: usage.cached_tokens || 0 }
      }
    });
    frames.push({ event: 'message_stop', data: { type: 'message_stop' } });
    return frames;
  }

  static nonStream(req, result) {
    const usage = result.usage || emptyUsage();
    const content = [];
    if (result.reasoning) content.push({ type: 'thinking', thinking: result.reasoning, signature: '' });
    if (result.text || (!result.tool_calls?.length && !result.reasoning)) content.push({ type: 'text', text: result.text || '' });
    for (const tc of result.tool_calls || []) {
      let input = tc.arguments;
      if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch { input = {}; }
      }
      content.push({ type: 'tool_use', id: tc.id || uid('toolu_'), name: tc.name, input: input && typeof input === 'object' ? input : {} });
    }
    const stopReason = result.finish_reason === 'length' ? 'max_tokens' : (result.tool_calls?.length ? 'tool_use' : 'end_turn');
    return {
      id: req.meta.id,
      type: 'message',
      role: 'assistant',
      model: req.model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: {
        input_tokens: usage.input_tokens || 0,
        output_tokens: usage.output_tokens || 0,
        cache_read_input_tokens: usage.cached_tokens || 0
      }
    };
  }
}
