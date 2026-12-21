import { ApiError } from '../core/errors.js';

const MAX_BUFFER = 64;

/**
 * Perch upstream HTTP client. This is the ONLY layer that knows about chat.perchai.app:
 * endpoints, auth headers, turn tickets, request shape and the raw SSE event vocabulary.
 */
export class PerchClient {
  constructor({ baseUrl = 'https://chat.perchai.app', fetchImpl = fetch, logger = null, requestTimeoutMs = 900000, streamIdleTimeoutMs = 180000 } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.log = logger;
    this.requestTimeoutMs = requestTimeoutMs;
    this.streamIdleTimeoutMs = streamIdleTimeoutMs;
  }

  _headers(account, { stream = true, json = true, extra = {} } = {}) {
    const h = {
      'Accept': stream ? 'text/event-stream' : 'application/json',
      'Origin': this.baseUrl,
      'Referer': `${this.baseUrl}/`,
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
    };
    if (json) h['Content-Type'] = 'application/json';
    if (account?.accessToken) h['Authorization'] = `Bearer ${account.accessToken}`;
    if (account?.ticket) h['x-perch-turn-ticket'] = account.ticket;
    if (account?.noOrigin) { delete h['Origin']; delete h['Referer']; }
    return { ...h, ...extra };
  }

  async _fetch(path, { method = 'GET', account, body, stream = false, signal, headers = {}, bare = false } = {}) {
    const fullUrl = /^https?:\/\//i.test(path) ? path : `${this.baseUrl}${path}`;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(signal?.reason || new Error('Aborted'));
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(new Error('Upstream request timeout')), this.requestTimeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchImpl(fullUrl, {
        method,
        headers: this._headers(bare ? { ...(account || {}), noOrigin: true } : account, { stream, json: body !== undefined, extra: headers }),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal
      });
      return { res, cleanup: () => { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); }, ctrl };
    } catch (err) {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      throw new ApiError(502, 'upstream_unreachable', `Could not reach Perch upstream: ${err.message}`);
    }
  }

  /** GET an absolute auth URL (Supabase config) through the same fetch path. */
  async getJson(fullUrl, { signal } = {}) {
    const { res, cleanup } = await this._fetch(fullUrl, { method: 'GET', account: null, signal, headers: { Accept: 'application/json' }, bare: true });
    try {
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
      return { ok: res.ok, status: res.status, json };
    } finally { cleanup(); }
  }

  /** POST JSON to an absolute URL (Supabase auth). */
  async postJson(fullUrl, body, headers = {}, { signal } = {}) {
    const { res, cleanup } = await this._fetch(fullUrl, { method: 'POST', account: null, body, signal, headers: { Accept: 'application/json', ...headers }, bare: true });
    try {
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
      return { ok: res.ok, status: res.status, json };
    } finally { cleanup(); }
  }

  /** GET /api/perchai/account — session, plan, entitlements, usageMeter, creditBalancePt. */
  async getAccount(account, signal) {
    const { res, cleanup } = await this._fetch('/api/perchai/account', { method: 'GET', account, signal });
    try {
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* ignore */ }
      if (!res.ok || !json?.ok) {
        const err = new ApiError(res.status === 401 ? 401 : 502, res.status === 401 ? 'session_expired' : 'account_fetch_failed', json?.error || `account fetch failed (${res.status})`);
        err.payload = json;
        throw err;
      }
      return json;
    } finally { cleanup(); }
  }

  /** POST /api/perch-terminal/turn-ticket — mint a turn ticket for a model call. */
  async getTurnTicket(account, { surface = 'web', profile = 'standard', runId, signal } = {}) {
    const body = { surface, profile, ticketClient: 2 };
    if (runId) body.runId = runId;
    const { res, cleanup } = await this._fetch('/api/perch-terminal/turn-ticket', { method: 'POST', account, body, signal });
    try {
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* ignore */ }
      if (res.status === 429) {
        const err = new ApiError(429, json?.errorCode || 'turn_rate_limited', json?.error || 'Turn rate limit reached');
        err.payload = json;
        err.retryAfter = 5;
        throw err;
      }
      if (!res.ok || !json?.ticket) {
        const err = new ApiError(res.status === 401 ? 401 : 502, res.status === 401 ? 'session_expired' : 'turn_ticket_unavailable', json?.error || `turn ticket failed (${res.status})`);
        err.payload = json;
        throw err;
      }
      return {
        ticket: json.ticket,
        ticketId: json.ticketId || null,
        runId: json.runId || runId || null,
        expiresAt: json.expiresAt ? Date.parse(json.expiresAt) : Date.now() + 300000,
        profile: json.profile || profile,
        enforced: json.enforced === true
      };
    } finally { cleanup(); }
  }

  /**
   * POST /api/perch-terminal/model-call — starts a streaming model call.
   * Returns { res, cleanup, ctrl } where res.body is an SSE stream.
   */
  async startModelCall(account, payload, signal) {
    const runId = account.runId || (account.runId = crypto.randomUUID());
    const body = {
      lane: 'chat',
      messages: payload.messages,
      runId,
      strictManual: false,
      preferredModelId: null,
      avoidModelIds: [],
      attribution: null,
      clientSurface: 'web',
      ...payload.extra
    };
    if (payload.tools?.length) body.tools = payload.tools;
    if (payload.manualModelOptionId) body.manualModelOptionId = payload.manualModelOptionId;
    if (payload.reasoning) body.reasoning = payload.reasoning;
    if (payload.maxOutputTokens) body.maxOutputTokens = payload.maxOutputTokens;
    if (payload.temperature != null) body.temperature = payload.temperature;
    if (payload.toolChoice) body.toolChoice = payload.toolChoice;
    if (payload.responseFormat) body.responseFormat = payload.responseFormat;
    return this._fetch('/api/perch-terminal/model-call', { method: 'POST', account, body, stream: true, signal });
  }

  /**
   * Read SSE `data:` events from a fetch Response body.
   * Yields parsed JSON event objects; stops on stream end. Throws on idle timeout / abort.
   */
  async *readSse(res, signal, idleMs = this.streamIdleTimeoutMs) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let idleTimer = null;
    try {
      for (;;) {
        if (signal?.aborted) break;
        const read = reader.read();
        const timeout = new Promise((_, reject) => {
          idleTimer = setTimeout(() => reject(Object.assign(new Error('Upstream stream idle timeout'), { code: 'idle_timeout' })), idleMs);
          idleTimer.unref?.();
        });
        let chunk;
        try {
          chunk = await Promise.race([read, timeout]);
        } catch (err) {
          if (err?.code === 'idle_timeout') {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw new ApiError(504, 'upstream_timeout', 'The upstream stream stalled (idle timeout).');
          }
          throw err;
        } finally { clearTimeout(idleTimer); idleTimer = null; }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const obj = JSON.parse(data);
            if (obj && typeof obj === 'object') yield obj;
          } catch { /* skip malformed line */ }
        }
      }
    } finally {
      clearTimeout(idleTimer);
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  /** DELETE /api/perchai/threads?threadId=... — optional cleanup of a thread. */
  async deleteThread(account, threadId, signal) {
    try {
      const { res, cleanup } = await this._fetch(`/api/perchai/threads?threadId=${encodeURIComponent(threadId)}`, { method: 'DELETE', account, signal });
      await res.text().catch(() => {});
      cleanup();
      return res.ok;
    } catch { return false; }
  }
}
