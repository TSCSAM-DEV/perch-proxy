export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code || 'error');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const errors = {
  badRequest: (msg = 'Bad request', code = 'invalid_request_error') => new ApiError(400, code, msg),
  unauthorized: (msg = 'Invalid API key', code = 'invalid_api_key') => new ApiError(401, code, msg),
  forbidden: (msg = 'Forbidden', code = 'forbidden') => new ApiError(403, code, msg),
  modelNotAllowed: (msg = 'Model not allowed for this token') => new ApiError(403, 'model_not_allowed', msg),
  rateLimit: (msg = 'Rate limit exceeded', code = 'rate_limit_exceeded', retryAfter = null) => new ApiError(429, code, msg, retryAfter ? { retryAfter } : {}),
  contextLength: (msg = 'Context length exceeded', extra = {}) => new ApiError(400, 'context_length_exceeded', msg, extra),
  notFound: (msg = 'Not found') => new ApiError(404, 'not_found', msg),
  conflict: (msg = 'Conflict') => new ApiError(409, 'conflict', msg),
  upstream: (msg = 'Upstream error', status = 502) => new ApiError(status, 'upstream_error', msg),
  internal: (msg = 'Internal error') => new ApiError(500, 'internal_error', msg)
};

export function errorBody(err) {
  const e = err instanceof ApiError ? err : errors.internal(err?.message || String(err));
  const type = e.status === 401 ? 'authentication_error'
    : e.status === 403 ? 'permission_error'
    : e.status === 429 ? 'rate_limit_error'
    : e.status >= 500 ? 'api_error'
    : 'invalid_request_error';
  const body = {
    error: {
      message: e.message,
      type,
      code: e.code,
      ...e.extra
    }
  };
  return { status: e.status, body };
}
