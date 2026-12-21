import { ApiError } from '../core/errors.js';
import { truncate } from '../core/util.js';

/**
 * Translate a raw Perch upstream failure into a clean, standard API error.
 * Raw site payloads ({"ok":false,"error":"..."}) are never leaked verbatim.
 *
 * Returns an ApiError with status + code + a readable message + optional retryAfter (seconds).
 */
export function translateUpstreamError({ status = 500, payload = null, rawText = '', model = null } = {}) {
  const p = payload && typeof payload === 'object' ? payload : null;
  const raw = rawText || (typeof payload === 'string' ? payload : '') || '';
  const rawError = p?.error;
  const rawMessage = typeof rawError === 'string' ? rawError : (rawError?.message || p?.message || raw).toString();
  const lower = rawMessage.toLowerCase();
  const errorCode = p?.errorCode || p?.error?.code || p?.code || null;

  // 1) Context overflow (Perch: contextOverflow object, or text patterns)
  const co = p?.contextOverflow || p?.error?.contextOverflow;
  if (co || errorCode === 'context_overflow' || /context[ _]?(length|overflow|window)|maximum context|too long|too many tokens|prompt is too long|exceeds? (the )?context/i.test(lower)) {
    const limit = co?.limitTokens ?? co?.limit ?? null;
    const msg = limit
      ? `Context length exceeded: this request does not fit the model context window (${limit} tokens).`
      : 'Context length exceeded: the request does not fit the model context window.';
    return new ApiError(400, 'context_length_exceeded', msg, {
      limit_tokens: limit || undefined,
      requested_tokens: co?.requestedTokens ?? undefined
    });
  }

  // 2) Auth / session expiry
  if (status === 401 || errorCode === 'not_authenticated' || /unauthori|not_authenticated|invalid token|session expired|jwt expired/i.test(lower)) {
    return new ApiError(401, 'session_expired', 'Perch session is invalid or expired. Re-add or refresh the account.');
  }

  // 3) Rate limit / usage limit / plan gating
  const limit = p?.limit && typeof p.limit === 'object' ? p.limit : null;
  const limitKind = limit?.limitKind || p?.limitKind || null;
  if (status === 429 || errorCode === 'usage_limit_reached' || errorCode === 'turn_rate_limited' || errorCode === 'rate_limited' || errorCode === 'monthly_allowance' || /rate.?limit|usage limit|too many requests|monthly allowance|pilot capacity|quota/i.test(lower)) {
    let retryAfter = null;
    if (limit?.resetAt) {
      const ms = Date.parse(limit.resetAt) - Date.now();
      if (Number.isFinite(ms) && ms > 0) retryAfter = Math.ceil(ms / 1000);
    }
    if (p?.retryAfter) retryAfter = Number(p.retryAfter) || retryAfter;
    const kindText = limitKind ? ` (${limitKind.replaceAll('_', ' ')})` : '';
    const resetText = limit?.resetAt ? ` Resets at ${new Date(limit.resetAt).toISOString()}.` : '';
    // keep Perch's specific limit codes (usage_limit_reached / turn_rate_limited / monthly_allowance);
    // any other upstream code becomes the standard rate_limit_exceeded
    const keep = ['usage_limit_reached', 'turn_rate_limited', 'monthly_allowance'].includes(errorCode);
    const code = keep ? errorCode : 'rate_limit_exceeded';
    return new ApiError(429, code, `Perch usage limit reached${kindText}.${resetText}`.trim(), retryAfter ? { retryAfter } : {});
  }

  // 4) Plan / model gating
  if (status === 403 || errorCode === 'starter_model_blocked' || errorCode === 'plan_model_blocked' || errorCode === 'unfiltered_blocked' || errorCode === 'unfiltered_unavailable' || /upgrade to|not (available|allowed) on your plan|unfiltered/i.test(lower)) {
    const msg = errorCode === 'unfiltered_blocked' || errorCode === 'unfiltered_unavailable'
      ? 'DeepSeek V4.1 Flash Unfiltered is not available on this account (requires approval + Unlimited DeepSeek pass).'
      : 'This model is not available on the account plan.';
    return new ApiError(403, errorCode || 'plan_model_blocked', msg);
  }

  // 5) Transient / upstream
  if (status === 504 || /timed? ?out/i.test(lower)) return new ApiError(504, 'upstream_timeout', 'The upstream service timed out. Try again.');
  if (status >= 500 || status === 0 || !status) return new ApiError(502, 'upstream_error', `The upstream service returned an error (${status || 'network'}).`);
  if (status === 400) return new ApiError(400, 'invalid_request_error', truncate(rawMessage || 'Invalid request', 300));
  return new ApiError(status, errorCode || 'upstream_error', truncate(rawMessage || `Upstream HTTP ${status}`, 300));
}

/** Parse a JSON error body safely. */
export function parseErrorBody(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}
