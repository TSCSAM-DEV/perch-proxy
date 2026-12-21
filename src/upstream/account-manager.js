import path from 'node:path';
import { atomicWrite, readJson } from '../core/config.js';
import { uid } from '../core/util.js';
import { ApiError } from '../core/errors.js';
import { refreshPerchSession } from './oauth.js';

const DAY = 86400000;

/** Human-readable account state derived from real Perch account payloads. */
export function summarizeAccount(acc) {
  const now = Date.now();
  const a = acc.accountData || {};
  const session = a.session || {};
  const meter = a.usageMeter || {};
  const pass = a.unlimitedPass || a.pass || null;
  const unfiltered = a.unfiltered || null;
  return {
    planCode: session.planCode || null,
    planName: session.planName || null,
    email: acc.email || a.profile?.email || null,
    name: a.profile?.name || null,
    creditBalancePt: typeof a.creditBalancePt === 'number' ? a.creditBalancePt : null,
    usageMeter: meter,
    unlimitedPass: pass ? { active: pass.active === true, endsAt: pass.endsAt || null, kind: pass.kind || 'unlimited_deepseek' } : null,
    unfilteredStatus: unfiltered?.application?.status || null,
    tokenExpiresAt: acc.expiresAt ? acc.expiresAt * 1000 : null,
    tokenAgeDays: acc.tokenIssuedAt ? Math.floor((now - acc.tokenIssuedAt) / DAY) : null
  };
}

export class AccountManager {
  constructor(config, client, logger, bus) {
    this.config = config;
    this.client = client;
    this.log = logger;
    this.bus = bus;
    this.accounts = [];
    this.stats = { requests: 0, inputTokens: 0, outputTokens: 0, errors: 0, byModel: {} };
    this._saveTimer = null;
    this._dirty = false;
  }

  async init() {
    const saved = await readJson(this.config.accountsPath, null);
    if (saved && Array.isArray(saved.accounts)) this.accounts = saved.accounts;
    // Bootstrap from an official Perch CLI session file placed in the data dir.
    // This is the reliable fallback when the browser OAuth exchange is blocked.
    const bootstrap = await readJson(path.join(this.config.dataDir, 'auth-session.json'), null);
    if (bootstrap?.accessToken && !this.accounts.some((a) => a.accessToken === bootstrap.accessToken)) {
      const now = Date.now();
      this.accounts.push({
        id: uid('acc_'),
        label: bootstrap.email || 'imported CLI session',
        accessToken: bootstrap.accessToken,
        refreshToken: bootstrap.refreshToken || null,
        expiresAt: bootstrap.expiresAt || null,
        tokenIssuedAt: bootstrap.updatedAt ? Date.parse(bootstrap.updatedAt) || now : now,
        priority: this.accounts.length,
        enabled: true,
        cooldownUntil: 0,
        cooldownModels: {},
        requests: 0,
        errors: 0,
        lastUsed: 0,
        lastError: null,
        needsLogin: false,
        accountData: null,
        addedAt: now
      });
      await this.save();
      this.log?.info('imported Perch CLI session from auth-session.json');
    }
    this.stats = await readJson(this.config.statsPath, this.stats);
    for (const acc of this.accounts) {
      acc.cooldownUntil = acc.cooldownUntil || 0;
      acc.cooldownModels = acc.cooldownModels || {};
    }
  }

  async save() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    this._dirty = false;
    await atomicWrite(this.config.accountsPath, { accounts: this.accounts });
  }

  scheduleSave() {
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; if (this._dirty) this.save().catch(() => {}); }, 1500);
    this._saveTimer.unref?.();
  }

  async saveStats() { await atomicWrite(this.config.statsPath, this.stats); }

  /** Public view (never leaks access/refresh tokens). */
  view(acc) {
    const now = Date.now();
    const summary = summarizeAccount(acc);
    const cooling = acc.cooldownUntil > now;
    const modelsDown = Object.entries(acc.cooldownModels || {}).filter(([, until]) => until > now);
    return {
      id: acc.id,
      label: acc.label || summary.email || acc.id.slice(0, 10),
      priority: acc.priority,
      enabled: acc.enabled !== false,
      status: !acc.enabled ? 'disabled' : acc.needsLogin ? 'login_required' : cooling ? 'cooldown' : acc.lastError ? 'degraded' : 'ready',
      statusDetail: acc.lastError ? acc.lastError.message : cooling ? `Rate limited until ${new Date(acc.cooldownUntil).toISOString()}` : null,
      cooldownUntil: acc.cooldownUntil || 0,
      cooldownModels: Object.fromEntries(modelsDown),
      backAt: acc.cooldownUntil > now ? new Date(acc.cooldownUntil).toISOString() : (modelsDown.length ? new Date(Math.max(...modelsDown.map(([, u]) => u))).toISOString() : null),
      tokenIssuedAt: acc.tokenIssuedAt || 0,
      expiresAt: acc.expiresAt || null,
      expiresAtMs: acc.expiresAt ? acc.expiresAt * 1000 : null,
      hasRefreshToken: !!acc.refreshToken,
      requests: acc.requests || 0,
      errors: acc.errors || 0,
      lastUsed: acc.lastUsed || 0,
      lastError: acc.lastError || null,
      summary,
      addedAt: acc.addedAt || 0
    };
  }

  list() { return this.accounts.map((a) => this.view(a)); }

  get(id) { return this.accounts.find((a) => a.id === id); }

  async add({ accessToken, refreshToken = null, expiresAt = null, email = null, label = null, priority = null }) {
    if (!accessToken || typeof accessToken !== 'string' || accessToken.length < 10) {
      throw new ApiError(400, 'invalid_token', 'accessToken is required');
    }
    const dup = this.accounts.find((a) => a.accessToken === accessToken);
    if (dup) throw new ApiError(409, 'account_exists', 'This token is already registered');
    const maxPriority = this.accounts.length ? Math.max(...this.accounts.map((a) => a.priority)) : -1;
    const acc = {
      id: uid('acc_'),
      label: label || email || `account-${this.accounts.length + 1}`,
      accessToken,
      refreshToken,
      expiresAt: Number.isFinite(Number(expiresAt)) ? Number(expiresAt) : null,
      tokenIssuedAt: Date.now(),
      priority: Number.isFinite(Number(priority)) ? Number(priority) : maxPriority + 1,
      enabled: true,
      cooldownUntil: 0,
      cooldownModels: {},
      requests: 0,
      errors: 0,
      lastUsed: 0,
      lastError: null,
      needsLogin: false,
      accountData: null,
      addedAt: Date.now()
    };
    this.accounts.push(acc);
    await this.save();
    this.bus?.emit('accounts', this.list());
    return acc;
  }

  async remove(id) {
    this.accounts = this.accounts.filter((a) => a.id !== id);
    await this.save();
    this.bus?.emit('accounts', this.list());
  }

  async update(id, patch) {
    const a = this.get(id);
    if (!a) return null;
    for (const k of ['enabled', 'priority', 'label', 'accessToken', 'refreshToken', 'expiresAt']) {
      if (patch[k] !== undefined) a[k] = patch[k];
    }
    if (patch.accessToken) { a.tokenIssuedAt = Date.now(); a.needsLogin = false; a.cooldownUntil = 0; a.lastError = null; }
    await this.save();
    this.bus?.emit('accounts', this.list());
    return this.view(a);
  }

  async makePrimary(id) {
    const a = this.get(id);
    if (!a) return null;
    const min = Math.min(...this.accounts.map((x) => x.priority));
    a.priority = min - 1;
    await this.save();
    this.bus?.emit('accounts', this.list());
    return this.view(a);
  }

  async movePriority(id, direction) {
    const a = this.get(id);
    if (!a) return null;
    const sorted = [...this.accounts].sort((x, y) => x.priority - y.priority);
    const idx = sorted.findIndex((x) => x.id === id);
    const other = sorted[idx + (direction === 'up' ? -1 : 1)];
    if (other) { const p = a.priority; a.priority = other.priority; other.priority = p; }
    else a.priority += direction === 'up' ? -1 : 1;
    await this.save();
    this.bus?.emit('accounts', this.list());
    return this.view(a);
  }

  /**
   * Ensure the account's access token is fresh. When it is expired (or `force`), try the
   * Supabase refresh_token; keeps the account (and its refresh token) across renewals.
   */
  async ensureFreshToken(acc, { force = false } = {}) {
    if (!acc || !acc.refreshToken) return acc;
    const nowSec = Math.floor(Date.now() / 1000);
    const expired = acc.expiresAt && acc.expiresAt <= nowSec + 90;
    if (!expired && !force) return acc;
    const session = await refreshPerchSession(acc, { appUrl: this.config.upstream, fetchImpl: this.client.fetchImpl || fetch, logger: this.log });
    if (session) {
      acc.accessToken = session.accessToken;
      acc.refreshToken = session.refreshToken || acc.refreshToken;
      acc.expiresAt = session.expiresAt || acc.expiresAt;
      acc.needsLogin = false;
      acc.lastError = null;
      await this.save();
      this.bus?.emit('accounts', this.list());
    }
    return acc;
  }

  /** Reset cooldowns / clear errors (and optionally refresh from upstream). */
  async reset(id) {
    const a = this.get(id);
    if (!a) return null;
    a.cooldownUntil = 0;
    a.cooldownModels = {};
    a.lastError = null;
    await this.save();
    this.bus?.emit('accounts', this.list());
    return this.view(a);
  }

  /** Refresh account data (plan, usage, pass, unfiltered status) from Perch. */
  async refreshAccount(acc) {
    if (!acc) return null;
    try {
      const data = await this.client.getAccount(acc);
      acc.accountData = data;
      acc.accountUpdatedAt = Date.now();
      acc.email = data.profile?.email || acc.email || null;
      acc.lastError = null;
      acc.needsLogin = false;
      this.scheduleSave();
      this.bus?.emit('accounts', this.list());
      return data;
    } catch (err) {
      if (err.status === 401) {
        acc.needsLogin = true;
        acc.lastError = { status: 401, code: 'session_expired', message: 'Perch session expired. Sign in again.', at: Date.now() };
        await this.save();
        this.bus?.emit('accounts', this.list());
      }
      this.log?.warn('account refresh failed', acc.id, err.message);
      throw err;
    }
  }

  async refreshAll() {
    const results = [];
    for (const acc of this.accounts.filter((a) => a.enabled)) {
      try { await this.refreshAccount(acc); results.push({ id: acc.id, ok: true }); }
      catch (err) { results.push({ id: acc.id, ok: false, error: err.message }); }
    }
    return results;
  }

  /** Candidate accounts for a request, ordered by priority (failover strategy). */
  candidates(modelId = null) {
    const now = Date.now();
    return this.accounts
      .filter((a) => a.enabled !== false && !a.needsLogin)
      .filter((a) => !a.cooldownUntil || a.cooldownUntil <= now)
      .filter((a) => !modelId || !a.cooldownModels?.[modelId] || a.cooldownModels[modelId] <= now)
      .sort((a, b) => a.priority - b.priority);
  }

  /** Mark an account as rate-limited (account-wide for 401/429, or per model). */
  async markLimited(acc, { status, code, modelId = null, retryAfter = null }) {
    const now = Date.now();
    const cooldownMs = retryAfter ? Math.max(1000, retryAfter * 1000) : this.config.cooldownMs || 60000;
    acc.errors = (acc.errors || 0) + 1;
    acc.lastError = { status, code, message: code || `HTTP ${status}`, at: now };
    if (status === 401) {
      acc.needsLogin = true;
    } else if (status === 429 || code === 'usage_limit_reached' || code === 'turn_rate_limited') {
      if (modelId) acc.cooldownModels[modelId] = now + cooldownMs;
      else acc.cooldownUntil = now + cooldownMs;
    } else if (status === 403) {
      if (modelId) acc.cooldownModels[modelId] = now + Math.max(cooldownMs, 600000);
    }
    await this.save();
    this.bus?.emit('accounts', this.list());
  }

  async markOk(acc) {
    acc.lastError = null;
    acc.lastUsed = Date.now();
    acc.requests = (acc.requests || 0) + 1;
    this.scheduleSave();
  }

  recordUsage(account, modelId, usage) {
    if (account) {
      account.requests = (account.requests || 0) + 1;
      account.lastUsed = Date.now();
    }
    this.stats.requests++;
    this.stats.inputTokens += usage?.input_tokens || 0;
    this.stats.outputTokens += usage?.output_tokens || 0;
    if (modelId) {
      this.stats.byModel[modelId] = this.stats.byModel[modelId] || { requests: 0, inputTokens: 0, outputTokens: 0 };
      this.stats.byModel[modelId].requests++;
      this.stats.byModel[modelId].inputTokens += usage?.input_tokens || 0;
      this.stats.byModel[modelId].outputTokens += usage?.output_tokens || 0;
    }
    this.scheduleSave();
    this.bus?.emit('stats', this.stats);
  }
}
