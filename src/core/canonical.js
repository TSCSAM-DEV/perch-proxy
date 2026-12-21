/**
 * Canonical internal model shared by every inbound/outbound adapter and the upstream layer.
 *
 * CanonicalRequest:
 *   {
 *     model: string,                     // canonical model id ("deepseek-v4.1-flash-1214" | "deepseek-v4.1-flash-unfiltered")
 *     messages: [{ role: 'user'|'assistant'|'tool', content: string, tool_calls?: [...], tool_call_id?, name?, images?: [{ mediaType, data }] }],
 *     system: string | null,             // system/developer prompt merged into one text
 *     tools: [{ name, description, parameters }],
 *     tool_choice: 'auto'|'none'|'required'|{ name }|null,
 *     parallel_tool_calls: boolean,
 *     max_tokens: number|null,
 *     temperature: number|null,
 *     top_p: number|null,
 *     stop: string[],
 *     response_format: { type, json_schema? } | null,
 *     reasoning: { enabled: boolean|null, effort: 'low'|'high'|'max'|null },
 *     stream: boolean,
 *     include_usage: boolean,
 *     meta: { api: 'openai'|'anthropic'|'responses', id: string, client_tools_present: boolean }
 *   }
 *
 * CanonicalEvent (upstream -> outbound):
 *   { type: 'start', id, model }
 *   { type: 'thinking', text }
 *   { type: 'text', text }
 *   { type: 'tool_call', index, id, name, arguments }   // arguments = raw JSON string chunk (stream) or complete string (non-stream)
 *   { type: 'usage', usage: { input_tokens, output_tokens, total_tokens, cached_tokens?, reasoning_tokens? } }
 *   { type: 'finish', reason: 'stop'|'tool_calls'|'length'|'content_filter' }
 *   { type: 'error', error: { status, code, message, retryAfter?, extra? } }
 */

/** The only two models exposed by this proxy. `id` is what clients see. */
export const MODELS = [
  {
    id: 'deepseek-v4.1-flash-1214',
    aliases: ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1214', 'deepseek-flash-starter', 'deepseek-v4.1-flash-promo', 'deepseek-v4.1-flash-unlimited', 'deepseek-v4.1-flash-starter'],
    upstreamOptionIds: ['deepseek-flash-starter', 'deepseek-v4.1-flash-promo'],
    name: 'DeepSeek V4.1 Flash 1214',
    display: 'DeepSeek V4.1 Flash 1214',
    vendor: 'DeepSeek',
    context_window: 1048576,
    max_output_tokens: 131072,
    thinking: true,
    tools: true,
    vision: true,
    free: true,
    created: 1764288000,
    capabilities: ['reasoning', 'tools', 'vision', 'parallel_tools', 'code', 'agentic_coding'],
    default_reasoning_effort: 'high',
    reasoning_efforts: ['low', 'high', 'max']
  },
  {
    id: 'deepseek-v4.1-flash-unfiltered',
    aliases: ['deepseek-v4.1-flash-unfiltered', 'deepseek-v4.1-flash-unfiltered-1017', 'unfiltered-deepseek-v4-1-flash-1017'],
    upstreamOptionIds: ['deepseek-v4.1-flash-unfiltered', 'unfiltered-deepseek-v4-1-flash-1017'],
    name: 'DeepSeek V4.1 Flash Unfiltered',
    display: 'DeepSeek V4.1 Flash Unfiltered',
    vendor: 'DeepSeek',
    context_window: 1048576,
    max_output_tokens: 131072,
    thinking: true,
    tools: true,
    vision: true,
    free: true,
    created: 1764288000,
    capabilities: ['reasoning', 'tools', 'vision', 'parallel_tools', 'code', 'agentic_coding'],
    default_reasoning_effort: 'high',
    reasoning_efforts: ['low', 'high', 'max']
  }
];

const ALIAS_MAP = new Map();
for (const m of MODELS) {
  for (const a of m.aliases) ALIAS_MAP.set(a.toLowerCase(), m.id);
}

/** Resolve any client-supplied model string to a canonical model id, or null if unknown. */
export function resolveModel(name) {
  if (!name) return null;
  let key = String(name).trim().toLowerCase();
  if (ALIAS_MAP.has(key)) return ALIAS_MAP.get(key);
  // strip provider prefixes such as "perch/..." or "openai/..."
  if (key.includes('/')) key = key.slice(key.lastIndexOf('/') + 1);
  if (ALIAS_MAP.has(key)) return ALIAS_MAP.get(key);
  // loose contains match for vendor-prefixed names
  if (key.includes('unfiltered') && key.includes('deepseek')) return 'deepseek-v4.1-flash-unfiltered';
  if (key.includes('deepseek') && key.includes('flash')) return 'deepseek-v4.1-flash-1214';
  return null;
}

export function getModel(id) {
  const resolved = resolveModel(id) || id;
  return MODELS.find((m) => m.id === resolved) || null;
}

export function modelList() {
  return MODELS.map((m) => ({ ...m }));
}

export function makeCanonicalRequest(partial = {}) {
  return {
    model: partial.model,
    messages: partial.messages || [],
    system: partial.system ?? null,
    tools: partial.tools || [],
    tool_choice: partial.tool_choice ?? null,
    parallel_tool_calls: partial.parallel_tool_calls !== false,
    max_tokens: partial.max_tokens ?? null,
    temperature: partial.temperature ?? null,
    top_p: partial.top_p ?? null,
    stop: partial.stop || [],
    response_format: partial.response_format ?? null,
    reasoning: partial.reasoning || { enabled: null, effort: null },
    stream: !!partial.stream,
    include_usage: partial.include_usage !== false,
    meta: partial.meta || { api: 'openai', id: null, client_tools_present: false }
  };
}

/** Map a reasoning effort string to Perch's three-level effort scale. */
export function mapEffort(effort) {
  if (!effort) return null;
  const e = String(effort).toLowerCase();
  if (['none', 'minimal', 'off', 'disabled', 'low', 'medium'].includes(e)) return 'low';
  if (['high', 'xhigh', 'default'].includes(e)) return 'high';
  if (['max', 'ultra'].includes(e)) return 'max';
  return null;
}
