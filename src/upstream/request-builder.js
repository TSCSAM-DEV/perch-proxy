import { uid, estimateRequestTokens } from '../core/util.js';
import { getModel, mapEffort } from '../core/canonical.js';

/**
 * Translate a CanonicalRequest into the Perch model-call payload.
 *
 * Perch specifics:
 *  - messages use OpenAI chat shape; system content is a regular `system` message
 *  - reasoning is `{ enableThinking: boolean }`
 *  - the model is selected with `manualModelOptionId`
 *  - tools are OpenAI function tools (we keep the JSON schema untouched)
 */
export function buildPerchPayload(req) {
  const model = getModel(req.model) || getModel('deepseek-v4.1-flash-1214');
  const optionId = pickOptionId(model, req);

  const messages = [];
  if (req.system) messages.push({ role: 'system', content: req.system });

  for (const m of req.messages) {
    if (m.role === 'user') {
      const content = buildContent(m);
      messages.push({ role: 'user', content });
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (m.tool_calls?.length) {
        msg.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id || uid('call_'),
          type: 'function',
          function: { name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) }
        }));
      }
      messages.push(msg);
    } else if (m.role === 'tool') {
      messages.push({
        role: 'tool',
        tool_call_id: m.tool_call_id || undefined,
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
      });
    }
  }

  const reasoning = {};
  const effort = req.reasoning?.effort ? mapEffort(req.reasoning.effort) : null;
  if (req.reasoning?.enabled === false) reasoning.enableThinking = false;
  else if (req.reasoning?.enabled === true) reasoning.enableThinking = true;
  if (effort && reasoning.enableThinking !== false) reasoning.effort = effort;

  // Perch's model-call endpoint expects the inference payload under a `request` object.
  // Option ids, lane, runId and turn-ticket metadata live at the top level.
  const request = {
    messages,
    reasoning: Object.keys(reasoning).length ? reasoning : undefined
  };
  if (req.tools?.length) {
    request.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } }
    }));
    if (req.tool_choice && req.tool_choice !== 'auto') {
      request.toolChoice = req.tool_choice === 'required' ? 'required' : req.tool_choice === 'none' ? 'none' : req.tool_choice;
    }
  }
  if (req.max_tokens) request.maxOutputTokens = Math.min(req.max_tokens, model.max_output_tokens);
  if (req.temperature != null) request.temperature = req.temperature;
  if (req.response_format?.type === 'json_object') request.responseFormat = { type: 'json_object' };
  else if (req.response_format?.type === 'json_schema') request.responseFormat = { type: 'json_schema', json_schema: { name: req.response_format.name, schema: req.response_format.schema, strict: req.response_format.strict } };
  return { request, manualModelOptionId: optionId, extra: {} };
}

function buildContent(m) {
  const images = (m.images || []).filter((img) => img && (img.data || img.url));
  if (!images.length) return m.content || '';
  const parts = [];
  if (m.content) parts.push({ type: 'text', text: m.content });
  for (const img of images) {
    if (img.file) {
      parts.push({ type: 'file', file: { filename: img.file.filename || 'document.pdf', file_data: `data:${img.mediaType || 'application/pdf'};base64,${img.data}` } });
    } else if (img.data) {
      parts.push({ type: 'image_url', image_url: { url: `data:${img.mediaType || 'image/png'};base64,${img.data}` } });
    } else if (img.url) {
      parts.push({ type: 'image_url', image_url: { url: img.url } });
    }
  }
  if (!parts.length) return m.content || '';
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
  return parts;
}

function pickOptionId(model, req) {
  // explicit override via env is not supported; the option id is fixed per model
  const ids = model.upstreamOptionIds;
  if (model.id === 'deepseek-v4.1-flash-unfiltered') return ids[0];
  return ids[0];
}

/**
 * Estimate a prompt token count for /v1/messages/count_tokens.
 */
export function countTokens(req) {
  return estimateRequestTokens(req);
}
