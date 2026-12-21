import { atomicWrite, readJson } from '../core/config.js';
import { uid, hashKey } from '../core/util.js';

/**
 * Outbound proxy API keys. Stored as SHA-256 hashes; the plaintext key is only returned
 * once at creation / rotation time and is kept in memory for the panel's Show/Hide.
 */
export class TokenManager {
  constructor(config, logger) {
    this.config = config;
    this.log = logger;
    this.tokens = [];
    this.plainCache = new Map(); // id -> plaintext key (session only, for panel reveal/copy)
    this.counters = new Map();
  }

  async init() {
    const saved = await readJson(this.config.tokensPath, null);
    if (saved && Array.isArray(saved.tokens)) {
      this.tokens = saved.tokens;
    } else {
      const key = this._newKey();
      const t = this._record('default', key, {});
      this.tokens = [t];
      this.plainCache.set(t.id, key);
      await this.save();
    }
    return this;
  }

  _newKey() { return `pk_${uid()}${uid()}`; }

  _record(name, key, extra = {}) {
    return {
      id: uid('tok_'),
      name: name || 'token',
      keyHash: hashKey(key),
      enabled: true,
      createdAt: Date.now(),
      lastUsed: 0,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      rateLimit: extra.rateLimit ?? null,
      allowedModels: extra.allowedModels ?? null
    };
  }

  async save() { await atomicWrite(this.config.tokensPath, { tokens: this.tokens }); }

  view(t) {
    const plain = this.plainCache.get(t.id) || null;
    return {
      id: t.id,
      name: t.name,
      enabled: t.enabled,
      createdAt: t.createdAt,
      lastUsed: t.lastUsed,
      requests: t.requests,
      inputTokens: t.inputTokens,
      outputTokens: t.outputTokens,
      rateLimit: t.rateLimit,
      allowedModels: t.allowedModels,
      key: plain,
      masked: plain ? `${plain.slice(0, 7)}••••••••${plain.slice(-4)}` : `${t.keyHash.slice(0, 8)}••••${t.keyHash.slice(-4)}`
    };
  }

  list() { return this.tokens.map((t) => this.view(t)); }

  /** Find a plaintext key for the panel (session cache only). */
  reveal(id) { return this.plainCache.get(id) || null; }

  getByKey(key) {
    if (!key) return null;
    const h = hashKey(key);
    return this.tokens.find((t) => t.enabled && t.keyHash === h) || null;
  }

  async create({ name, rateLimit, allowedModels }) {
    const key = this._newKey();
    const t = this._record(name || `token-${this.tokens.length + 1}`, key, { rateLimit, allowedModels });
    this.tokens.push(t);
    this.plainCache.set(t.id, key);
    await this.save();
    return this.view(t);
  }

  async rotate(id) {
    const t = this.tokens.find((x) => x.id === id);
    if (!t) return null;
    const key = this._newKey();
    t.keyHash = hashKey(key);
    this.plainCache.set(t.id, key);
    await this.save();
    return this.view(t);
  }

  async update(id, patch) {
    const t = this.tokens.find((x) => x.id === id);
    if (!t) return null;
    for (const k of ['name', 'enabled', 'rateLimit', 'allowedModels']) {
      if (patch[k] !== undefined) t[k] = patch[k];
    }
    await this.save();
    return this.view(t);
  }

  async remove(id) {
    this.tokens = this.tokens.filter((t) => t.id !== id);
    this.plainCache.delete(id);
    await this.save();
  }

  validate(token, model) {
    if (!token) return { ok: true };
    if (token.allowedModels?.length && model && !token.allowedModels.includes(model)) {
      return { ok: false, status: 403, code: 'model_not_allowed', message: `Model ${model} is not allowed for this token` };
    }
    if (token.rateLimit?.rpm) {
      const now = Date.now();
      const arr = this.counters.get(token.id) ?? [];
      while (arr.length && arr[0] < now - 60000) arr.shift();
      if (arr.length >= token.rateLimit.rpm) {
        return { ok: false, status: 429, code: 'rate_limit_exceeded', message: 'Token rate limit exceeded', retryAfter: 60 };
      }
      arr.push(now);
      this.counters.set(token.id, arr);
    }
    return { ok: true };
  }

  record(token, inputTokens, outputTokens) {
    if (!token) return;
    const real = this.tokens.find((t) => t.id === token.id);
    if (!real) return;
    real.requests++;
    real.lastUsed = Date.now();
    real.inputTokens += inputTokens || 0;
    real.outputTokens += outputTokens || 0;
    this.save().catch(() => {});
  }
}
