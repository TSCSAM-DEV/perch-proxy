import { makeCanonicalRequest, mapEffort } from '../../core/canonical.js';
import { ApiError } from '../../core/errors.js';
import { uid } from '../../core/util.js';

/** Convert OpenAI-style content (string | array of parts) to { text, images }. */
export function parseOpenAIContent(content) {
  if (content == null) return { text: '', images: [] };
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: String(content), images: [] };
  const texts = [];
  const images = [];
  for (const part of content) {
    if (typeof part === 'string') { texts.push(part); continue; }
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' || part.type === 'input_text') texts.push(String(part.text ?? ''));
    else if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const img = parseImageUrl(url);
      if (img) images.push(img);
      else if (url) texts.push(`[image: ${url}]`);
    } else if (part.type === 'image') {
      const src = part.source || {};
      if (src.type === 'base64' && src.data) images.push({ mediaType: src.media_type || 'image/png', data: src.data });
      else if (src.type === 'url' && src.url) images.push({ mediaType: null, url: src.url });
    } else if (part.type === 'input_image') {
      const url = part.image_url;
      const img = typeof url === 'string' ? parseImageUrl(url) : null;
      if (img) images.push(img);
    }
  }
  return { text: texts.join('\n'), images };
}

function parseImageUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  const m = /^data:([^;,]+);base64,(.+)$/i.exec(url);
  if (m) return { mediaType: m[1], data: m[2] };
  if (/^https?:\/\//i.test(url)) return { mediaType: null, url };
  return null;
}

function parseArguments(args) {
  if (args == null) return {};
  if (typeof args === 'object') return args;
  try { return JSON.parse(args); } catch { return { _raw: String(args) }; }
}

export function normalizeTools(tools, functions) {
  const out = [];
  const list = Array.isArray(tools) ? tools : [];
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    if (t.type && t.type !== 'function') continue; // skip built-in tools we cannot emulate
    const fn = t.function || t;
    if (!fn.name) continue;
    out.push({
      name: fn.name,
      description: fn.description || '',
      parameters: fn.parameters || { type: 'object', properties: {} },
      strict: !!fn.strict
    });
  }
  if (Array.isArray(functions)) {
    for (const fn of functions) {
      if (fn?.name) out.push({ name: fn.name, description: fn.description || '', parameters: fn.parameters || { type: 'object', properties: {} } });
    }
  }
  return out;
}

function normalizeToolChoice(tc, hasTools) {
  if (tc == null) return hasTools ? 'auto' : null;
  if (tc === 'auto' || tc === 'none' || tc === 'required') return tc;
  if (typeof tc === 'object') {
    if (tc.type === 'function' && tc.function?.name) return { name: tc.function.name };
    if (tc.type === 'function' && tc.name) return { name: tc.name };
    if (tc.name) return { name: tc.name };
    if (tc.type === 'auto') return 'auto';
    if (tc.type === 'none') return 'none';
    if (tc.type === 'required' || tc.type === 'any') return 'required';
  }
  return hasTools ? 'auto' : null;
}

function normalizeResponseFormat(rf) {
  if (!rf) return null;
  if (rf.type === 'json_object') return { type: 'json_object' };
  if (rf.type === 'json_schema') {
    const js = rf.json_schema || {};
    return { type: 'json_schema', name: js.name || 'response', schema: js.schema || js, strict: !!js.strict };
  }
  if (rf.type === 'text') return { type: 'text' };
  return null;
}

function normalizeStop(stop) {
  if (stop == null) return [];
  if (typeof stop === 'string') return [stop];
  return Array.isArray(stop) ? stop.filter((s) => typeof s === 'string' && s) : [];
}

/**
 * Normalize an OpenAI Chat Completions request body into a CanonicalRequest.
 * Unknown/extra fields (cache_control, store, metadata, parallel_tool_calls, reasoning_effort,
 * thinking, stream_options, ...) are ignored safely — never a 400.
 */
export function normalizeOpenAIRequest(body) {
  if (!body || typeof body !== 'object') throw new ApiError(400, 'invalid_request_error', 'Request body must be a JSON object');
  const systemParts = [];
  const messages = [];

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || 'user').toLowerCase();
    if (role === 'system' || role === 'developer') {
      const { text } = parseOpenAIContent(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const { text } = parseOpenAIContent(msg.content);
      messages.push({ role: 'tool', content: text, tool_call_id: msg.tool_call_id || msg.name || null, name: msg.name || null });
      continue;
    }
    if (role === 'assistant') {
      const { text, images } = parseOpenAIContent(msg.content);
      const toolCalls = [];
      for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
        const fn = tc.function || tc;
        if (!fn?.name) continue;
        toolCalls.push({ id: tc.id || uid('call_'), name: fn.name, arguments: parseArguments(fn.arguments) });
      }
      messages.push({ role: 'assistant', content: text, tool_calls: toolCalls, images, reasoning: msg.reasoning_content || msg.reasoning || null });
      continue;
    }
    const { text, images } = parseOpenAIContent(msg.content);
    messages.push({ role: 'user', content: text, images });
  }

  const tools = normalizeTools(body.tools, body.functions);
  const reasoning = { enabled: null, effort: null };
  if (body.reasoning_effort) reasoning.effort = mapEffort(body.reasoning_effort);
  if (body.reasoning && typeof body.reasoning === 'object') {
    if (body.reasoning.effort) reasoning.effort = mapEffort(body.reasoning.effort);
    if (body.reasoning.enabled === false) reasoning.enabled = false;
  }
  if (body.thinking && typeof body.thinking === 'object') {
    if (body.thinking.type === 'disabled' || body.thinking.enabled === false) reasoning.enabled = false;
    else if (body.thinking.type === 'enabled' || body.thinking.enabled === true) reasoning.enabled = true;
    if (body.thinking.effort) reasoning.effort = mapEffort(body.thinking.effort);
  }
  if (body.enable_thinking === false) reasoning.enabled = false;

  const maxTokens = body.max_completion_tokens ?? body.max_tokens ?? null;

  return makeCanonicalRequest({
    model: body.model,
    system: systemParts.length ? systemParts.join('\n\n') : null,
    messages,
    tools,
    tool_choice: normalizeToolChoice(body.tool_choice, tools.length > 0),
    parallel_tool_calls: body.parallel_tool_calls !== false,
    max_tokens: Number.isFinite(Number(maxTokens)) ? Number(maxTokens) : null,
    temperature: Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : null,
    top_p: Number.isFinite(Number(body.top_p)) ? Number(body.top_p) : null,
    stop: normalizeStop(body.stop),
    response_format: normalizeResponseFormat(body.response_format),
    reasoning,
    stream: !!body.stream,
    include_usage: body.stream_options?.include_usage !== false,
    meta: { api: 'openai', id: uid('chatcmpl_'), client_tools_present: tools.length > 0 }
  });
}
