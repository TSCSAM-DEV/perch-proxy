import { makeCanonicalRequest, mapEffort } from '../../core/canonical.js';
import { ApiError } from '../../core/errors.js';
import { uid } from '../../core/util.js';
import { parseOpenAIContent, normalizeTools } from './openai.js';

function normalizeInput(input) {
  const systemParts = [];
  const messages = [];
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input, images: [] });
    return { systemParts, messages };
  }
  if (!Array.isArray(input)) return { systemParts, messages };
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' || (item.role && item.content !== undefined)) {
      const role = String(item.role || 'user').toLowerCase();
      const { text, images } = parseOpenAIContent(item.content);
      if (role === 'system' || role === 'developer') { if (text) systemParts.push(text); continue; }
      if (role === 'assistant') {
        const toolCalls = [];
        for (const tc of Array.isArray(item.tool_calls) ? item.tool_calls : []) {
          const fn = tc.function || tc;
          if (!fn?.name) continue;
          toolCalls.push({ id: tc.id || tc.call_id || uid('call_'), name: fn.name, arguments: typeof fn.arguments === 'string' ? safeJson(fn.arguments) : (fn.arguments || {}) });
        }
        messages.push({ role: 'assistant', content: text, tool_calls: toolCalls, images });
        continue;
      }
      if (role === 'tool') {
        messages.push({ role: 'tool', content: text, tool_call_id: item.tool_call_id || item.call_id || null });
        continue;
      }
      messages.push({ role: 'user', content: text, images });
    } else if (item.type === 'function_call') {
      messages.push({ role: 'assistant', content: '', tool_calls: [{ id: item.call_id || item.id || uid('call_'), name: item.name, arguments: typeof item.arguments === 'string' ? safeJson(item.arguments) : (item.arguments || {}) }], images: [] });
    } else if (item.type === 'function_call_output') {
      messages.push({ role: 'tool', content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''), tool_call_id: item.call_id || null });
    }
  }
  return { systemParts, messages };
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return { _raw: String(s) }; }
}

function normalizeToolsResponses(tools) {
  if (!Array.isArray(tools)) return [];
  const mapped = tools.map((t) => {
    if (t?.type === 'function' && t.name && !t.function) {
      return { type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} }, strict: t.strict } };
    }
    return t;
  });
  return normalizeTools(mapped);
}

/** Normalize an OpenAI Responses API request body into a CanonicalRequest. */
export function normalizeResponsesRequest(body) {
  if (!body || typeof body !== 'object') throw new ApiError(400, 'invalid_request_error', 'Request body must be a JSON object');
  const { systemParts, messages } = normalizeInput(body.input);
  if (body.instructions) systemParts.unshift(String(body.instructions));
  const tools = normalizeToolsResponses(body.tools);
  const reasoning = { enabled: null, effort: null };
  if (body.reasoning?.effort) reasoning.effort = mapEffort(body.reasoning.effort);
  let toolChoice = body.tool_choice ?? null;
  if (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function') toolChoice = { name: toolChoice.name };
  const rf = body.text?.format;
  let responseFormat = null;
  if (rf?.type === 'json_object') responseFormat = { type: 'json_object' };
  else if (rf?.type === 'json_schema') responseFormat = { type: 'json_schema', name: rf.name || 'response', schema: rf.schema || {}, strict: !!rf.strict };
  const maxTokens = body.max_output_tokens ?? null;
  return makeCanonicalRequest({
    model: body.model,
    system: systemParts.length ? systemParts.join('\n\n') : null,
    messages,
    tools,
    tool_choice: toolChoice == null ? (tools.length ? 'auto' : null) : (typeof toolChoice === 'string' ? toolChoice : toolChoice),
    parallel_tool_calls: body.parallel_tool_calls !== false,
    max_tokens: Number.isFinite(Number(maxTokens)) ? Number(maxTokens) : null,
    temperature: Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : null,
    top_p: Number.isFinite(Number(body.top_p)) ? Number(body.top_p) : null,
    stop: [],
    response_format: responseFormat,
    reasoning,
    stream: !!body.stream,
    include_usage: true,
    meta: { api: 'responses', id: uid('resp_'), client_tools_present: tools.length > 0 }
  });
}
