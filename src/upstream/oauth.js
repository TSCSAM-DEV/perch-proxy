import crypto from 'node:crypto';

/**
 * Panel-driven OAuth (PKCE) sign-in for Perch, mirroring the official CLI flow:
 *   GET  {appUrl}/api/perch-terminal/cli-auth/config   -> supabaseUrl, supabaseAnonKey, providers, authUrl, redirectHost
 *   POST {supabaseUrl}/auth/v1/token?grant_type=pkce   -> { access_token, refresh_token, expires_at, user }
 *   POST {supabaseUrl}/auth/v1/token?grant_type=refresh_token -> new session
 *
 * The redirect URI points at this proxy's own /panel/oauth/callback, so the browser
 * comes back here and the session is stored directly on the account.
 */
export class OAuthManager {
  constructor({ appUrl, proxyBase, logger, fetchImpl = fetch, accountManager, client = null }) {
    this.appUrl = String(appUrl).replace(/\/+$/, '');
    this.proxyBase = proxyBase;
    this.log = logger;
    this.fetchImpl = fetchImpl;
    this.accounts = accountManager;
    this.client = client;
    this.pending = new Map(); // state -> { verifier, createdAt }
    this.status = { state: 'idle', error: null, updatedAt: 0 };
  }

  _b64url(buf) {
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async _config() {
    if (this.client) {
      const r = await this.client.getJson(`${this.appUrl}/api/perch-terminal/cli-auth/config`);
      if (!r.ok || !r.json?.ok || !r.json.supabaseUrl || !r.json.supabaseAnonKey) throw new Error('Perch auth config unavailable');
      return r.json;
    }
    const res = await this.fetchImpl(`${this.appUrl}/api/perch-terminal/cli-auth/config`, { headers: { Accept: 'application/json' } });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.ok || !json.supabaseUrl || !json.supabaseAnonKey) throw new Error('Perch auth config unavailable');
    return json;
  }

  /**
   * The site's publishable key is registered on the edge gateway, not directly on
   * Supabase (a direct token exchange returns 401 "Unregistered API key"). The
   * official web client rewrites Supabase auth URLs to the app origin's /data-edge
   * prefix; do the same here for authorize and token exchange.
   */
  _authBase(cfg) {
    const configured = String(cfg.authUrl || cfg.supabaseUrl || '').replace(/\/+$/, '');
    try {
      const configuredUrl = new URL(configured);
      const appUrl = new URL(this.appUrl);
      if (configuredUrl.host === appUrl.host) return `${this.appUrl}/data-edge`;
      if (configuredUrl.pathname === '/data-edge') return configured;
    } catch { /* fall through */ }
    return `${this.appUrl}/data-edge`;
  }

  /** Start an OAuth flow; returns the URL to open in a browser. */
  async start(provider = 'google') {
    const cfg = await this._config();
    const verifier = this._b64url(crypto.randomBytes(32));
    const challenge = this._b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = this._b64url(crypto.randomBytes(16));
    const redirectTo = `${this.proxyBase}/panel/oauth/callback`;
    this.pending.set(state, { verifier, createdAt: Date.now() });
    // prune old pending flows
    for (const [k, v] of this.pending) if (Date.now() - v.createdAt > 10 * 60000) this.pending.delete(k);
    const authUrl = this._authBase(cfg);
    const params = new URLSearchParams({
      provider,
      redirect_to: redirectTo,
      code_challenge: challenge,
      code_challenge_method: 's256',
      state
    });
    if (provider === 'google') params.set('prompt', 'select_account');
    this.status = { state: 'pending', error: null, updatedAt: Date.now() };
    return { ok: true, url: `${authUrl}/auth/v1/authorize?${params.toString()}`, state };
  }

  /** Handle the browser callback with ?code=&state=. */
  async handleCallback(code, state) {
    let flowState = state;
    let entry = flowState ? this.pending.get(flowState) : null;
    // Supabase sometimes omits `state` in the redirect. With a single recent
    // pending flow, fall back to its verifier so sign-in still completes.
    if (!entry && !flowState) {
      const recent = [...this.pending.entries()].filter(([, v]) => Date.now() - v.createdAt < 10 * 60000).at(-1);
      if (recent) { flowState = recent[0]; entry = recent[1]; }
    }
    if (!entry) {
      this.status = { state: 'error', error: 'Invalid or expired sign-in state. Start again.', updatedAt: Date.now() };
      return { ok: false, error: this.status.error };
    }
    this.pending.delete(flowState);
    try {
      const cfg = await this._config();
      const authUrl = this._authBase(cfg);
      let res, json;
      if (this.client) {
        const r = await this.client.postJson(`${authUrl}/auth/v1/token?grant_type=pkce`, { auth_code: code, code_verifier: entry.verifier }, { apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${cfg.supabaseAnonKey}` });
        res = { ok: r.ok, status: r.status }; json = r.json;
      } else {
        res = await this.fetchImpl(`${authUrl}/auth/v1/token?grant_type=pkce`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${cfg.supabaseAnonKey}` },
          body: JSON.stringify({ auth_code: code, code_verifier: entry.verifier })
        });
        json = await res.json().catch(() => null);
      }
      if (!res.ok || !json?.access_token) {
        const detail = json?.error_description || json?.msg || json?.message || json?.error || '';
        throw new Error(`token exchange failed (${res.status})${detail ? `: ${detail}` : ''}`);
      }
      const session = {
        accessToken: json.access_token,
        refreshToken: json.refresh_token || null,
        expiresAt: json.expires_at || (json.expires_in ? Math.floor(Date.now() / 1000) + Number(json.expires_in) : null),
        email: json.user?.email || null,
        userId: json.user?.id || null
      };
      const acc = await this.accounts.add(session);
      try { await this.accounts.refreshAccount(acc); } catch { /* account is still saved */ }
      this.status = { state: 'done', error: null, accountId: acc.id, updatedAt: Date.now() };
      return { ok: true, accountId: acc.id };
    } catch (err) {
      this.status = { state: 'error', error: err.message, updatedAt: Date.now() };
      return { ok: false, error: err.message };
    }
  }

  getStatus() {
    return { state: this.status.state, error: this.status.error, accountId: this.status.accountId || null, updatedAt: this.status.updatedAt };
  }
}

/** Refresh a Supabase session using its refresh_token. Returns the new session or null. */
export async function refreshPerchSession(account, { appUrl, fetchImpl = fetch, logger } = {}) {
  if (!account.refreshToken) return null;
  try {
    const base = String(appUrl || 'https://chat.perchai.app').replace(/\/+$/, '');
    const get = async (u, init) => {
      const r = await fetchImpl(u, init);
      let json = null;
      try { json = await r.json(); } catch { json = null; }
      return { ok: r.ok, status: r.status, json };
    };
    const cfgR = await get(`${base}/api/perch-terminal/cli-auth/config`, { headers: { Accept: 'application/json' } });
    const cfg = cfgR.json;
    if (!cfgR.ok || !cfg || !cfg.supabaseUrl || !cfg.supabaseAnonKey) return null;
    const authUrl = `${base}/data-edge`;
    const tok = await get(`${authUrl}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${cfg.supabaseAnonKey}` },
      body: JSON.stringify({ refresh_token: account.refreshToken })
    });
    const json = tok.json;
    if (!tok.ok || !json || !json.access_token) {
      logger?.warn('token refresh failed', account.id, json?.error_description || json?.error || tok.status);
      return null;
    }
    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token || account.refreshToken,
      expiresAt: json.expires_at || (json.expires_in ? Math.floor(Date.now() / 1000) + Number(json.expires_in) : null)
    };
  } catch (err) {
    logger?.warn('token refresh error', account.id, err.message);
    return null;
  }
}
