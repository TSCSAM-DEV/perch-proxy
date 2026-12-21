import { randomUUID, createHash } from 'node:crypto';

export const uid = (prefix = '') => prefix + randomUUID().replaceAll('-', '');

export const hashKey = (key) => createHash('sha256').update(String(key)).digest('hex');

export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  const t = setTimeout(() => {
    signal?.removeEventListener?.('abort', onAbort);
    resolve();
  }, ms);
  const onAbort = () => { clearTimeout(t); reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
});

export const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

export function estimateTokens(value) {
  if (value == null) return 0;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return 0;
  let chars = 0;
  let cjk = 0;
  for (const ch of text) {
    chars++;
    if (/[\u3040-\u30ff\u3400-\u9fff\ua000-\ud7ff]/.test(ch)) cjk++;
  }
  return Math.max(1, Math.ceil((chars - cjk) / 4 + cjk * 0.7));
}

export function countContentTokens(content) {
  if (typeof content === 'string') return estimateTokens(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') total += estimateTokens(block.text || '');
    else if (block.type === 'image' || block.type === 'image_url') total += 1024;
    else if (block.type === 'tool_use' || block.type === 'tool_call') total += estimateTokens(block.input ?? block.arguments ?? {});
    else if (block.type === 'tool_result' || block.type === 'tool') total += estimateTokens(block.content ?? '');
    else total += estimateTokens(JSON.stringify(block));
  }
  return total;
}

/** Rough prompt-token estimate for a canonical request (messages + system + tools). */
export function estimateRequestTokens(req) {
  let total = 0;
  if (req.system) total += estimateTokens(typeof req.system === 'string' ? req.system : JSON.stringify(req.system));
  for (const m of req.messages || []) {
    total += 4 + countContentTokens(m.content);
    for (const tc of m.tool_calls || []) {
      total += estimateTokens(tc.name || '') + estimateTokens(tc.arguments ?? {});
    }
    if (m.tool_call_id) total += 4 + estimateTokens(m.tool_call_id);
  }
  for (const t of req.tools || []) total += estimateTokens(t.description || '') + estimateTokens(t.parameters || {});
  return Math.max(1, total);
}

export function sseLine(event, data) {
  return event ? `event: ${event}\ndata: ${JSON.stringify(data)}\n\n` : `data: ${JSON.stringify(data)}\n\n`;
}

export const keepAlive = ': keep-alive\n\n';

export function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj?.[k] !== undefined) out[k] = obj[k];
  return out;
}

export function truncate(str, n = 500) {
  const s = String(str ?? '');
  return s.length > n ? s.slice(0, n) + '…' : s;
}

export function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.floor(n) : 0;
}
