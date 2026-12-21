import { makeCanonicalRequest, mapEffort } from '../../core/canonical.js';
import { ApiError } from '../../core/errors.js';
import { uid } from '../../core/util.js';

/** Convert Anthropic content blocks (string | array) to text + images (+ tool blocks). */
function parseAnthropicContent(content) {
  if (content == null) return { text: '', images: [] };
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: String(content), images: [] };
  const texts = [];
  const images = [];
  for (const block of content) {
    if (typeof block === 'string') { texts.push(block); continue; }
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') texts.push(String(block.text ?? ''));
    else if (block.type === 'thinking') { /* previous reasoning is not replayed */ }
    else if (block.type === 'image') {
      const src = block.source || {};
      if (src.type === 'base64' && src.data) images.push({ mediaType: src.media_type || 'image/png', data: src.data });
      else if (src.type === 'url' && src.url) images.push({ mediaType: null, url: src.url });
    } else if (block.type === 'document') {
      const src = block.source || {};
      if (src.type === 'base64' && src.data) {
        images.push({ mediaType: src.media_type || 'application/pdf', data: src.data, file: { filename: block.title || 'document.pdf' } });
      } else texts.push(`[document: ${block.title || 'document'}]`);
    }
  }
  return { text: texts.join('\n'), images };
}

function toolResultText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (typeof b === 'string') return b;
      if (b?.type === 'text') return String(b.text ?? '');
      if (b?.type === 'image') return '[image]';
      if (b?.type === 'tool_result') return toolResultText(b.content);
      return b?.type ? `[${b.type}]` : '';
    }).filter(Boolean).join('\n');
  }
  return JSON.stringify(content);
}

function normalizeTools(tools) {
  const out = [];
  for (const t of Array.isArray(tools) ? tools : []) {
    if (!t || typeof t !== 'object') continue;
    if (!t.name) continue;
    if (t.type && !['custom', 'function'].includes(t.type)) continue;
    out.push({
      name: t.name,
      description: t.description || '',
      parameters: t.input_schema || { type: 'object', properties: {} }
    });
  }
  return out;
}

function normalizeToolChoice(tc, hasTools) {
  if (!tc) return hasTools ? 'auto' : null;
  if (typeof tc === 'string') {
    if (tc === 'auto') return 'auto';
    if (tc === 'any') return 'required';
    if (tc === 'none') return 'none';
    return hasTools ? 'auto' : null;
  }
  if (typeof tc === 'object') {
    if (tc.type === 'tool' && tc.name) return { name: tc.name };
    if (tc.type === 'auto') return 'auto';
    if (tc.type === 'any') return 'required';
    if (tc.type === 'none') return 'none';
  }
  return hasTools ? 'auto' : null;
}

function normalizeSystem(system) {
  if (!system) return null;
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    const parts = system.map((b) => (typeof b === 'string' ? b : b?.type === 'text' ? b.text : '')).filter(Boolean);
    return parts.length ? parts.join('\n\n') : null;
  }
  return null;
}

/**
 * Normalize an Anthropic Messages request body into a CanonicalRequest.
 * Extra fields (cache_control, metadata, thinking budget_tokens, top_k, service_tier, ...) are ignored safely.
 */
export function normalizeAnthropicRequest(body) {
  if (!body || typeof body !== 'object') throw new ApiError(400, 'invalid_request_error', 'Request body must be a JSON object');
  const messages = [];

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const content = msg.content;
    if (role === 'assistant') {
      const { text, images } = parseAnthropicContent(content);
      const toolCalls = [];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool_use' && block.name) {
            toolCalls.push({ id: block.id || uid('toolu_'), name: block.name, arguments: block.input && typeof block.input === 'object' ? block.input : {} });
          }
        }
      }
      messages.push({ role: 'assistant', content: text, tool_calls: toolCalls, images });
      continue;
    }
    // user message: may contain text, image, document and tool_result blocks
    if (Array.isArray(content)) {
      const toolResults = content.filter((b) => b?.type === 'tool_result');
      if (toolResults.length) {
        // flush any leading text/images as a user message first
        const nonTool = content.filter((b) => b?.type !== 'tool_result');
        if (nonTool.length) {
          const { text, images } = parseAnthropicContent(nonTool);
          if (text || images.length) messages.push({ role: 'user', content: text, images });
        }
        for (const tr of toolResults) {
          messages.push({
            role: 'tool',
            content: toolResultText(tr.content),
            tool_call_id: tr.tool_use_id || null,
            is_error: !!tr.is_error
          });
        }
        continue;
      }
    }
    const { text, images } = parseAnthropicContent(content);
    messages.push({ role: 'user', content: text, images });
  }

  const tools = normalizeTools(body.tools);
  const reasoning = { enabled: null, effort: null };
  if (body.thinking && typeof body.thinking === 'object') {
    if (body.thinking.type === 'disabled') reasoning.enabled = false;
    else if (body.thinking.type === 'enabled' || body.thinking.type === 'adaptive') reasoning.enabled = true;
  }
  const effort = body.output_config?.effort || body.reasoning_effort || body.effort;
  if (effort) reasoning.effort = mapEffort(effort);
  else if (body.thinking?.budget_tokens && body.thinking.type === 'enabled') {
    const b = Number(body.thinking.budget_tokens);
    reasoning.effort = b >= 32000 ? 'max' : b >= 12000 ? 'high' : 'low';
  }

  const tc = body.tool_choice;
  const parallel = !(tc && typeof tc === 'object' && tc.disable_parallel_tool_use === true);

  return makeCanonicalRequest({
    model: body.model,
    system: normalizeSystem(body.system),
    messages,
    tools,
    tool_choice: normalizeToolChoice(tc, tools.length > 0),
    parallel_tool_calls: parallel,
    max_tokens: Number.isFinite(Number(body.max_tokens)) ? Number(body.max_tokens) : null,
    temperature: Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : null,
    top_p: Number.isFinite(Number(body.top_p)) ? Number(body.top_p) : null,
    stop: Array.isArray(body.stop_sequences) ? body.stop_sequences.filter((s) => typeof s === 'string') : [],
    response_format: null,
    reasoning,
    stream: !!body.stream,
    include_usage: true,
    meta: { api: 'anthropic', id: uid('msg_'), client_tools_present: tools.length > 0 }
  });
}
