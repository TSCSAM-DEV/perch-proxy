const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let state = null;
let route = 'overview';
let chosenModel = '';
let chosenToken = '';
let docsTab = 'zcode';
let modelFilter = 'all';
let modelQuery = '';
let showKey = {};
let timer = null;

const ROUTES = { '/': 'overview', '/accounts': 'accounts', '/tokens': 'tokens', '/models': 'models', '/docs': 'docs' };

function parseRoute() {
  const p = location.pathname.replace(/\/+$/, '') || '/';
  return ROUTES[p] || 'overview';
}

async function api(path, opts = {}) {
  const r = await fetch(`/panel/api${path}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
}

function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('#toast-root').appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied'); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('Copied'); } catch { toast('Copy failed'); }
    ta.remove();
  }
}

function modal(title, html) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-mask"><div class="modal"><div class="row spread"><h3>${esc(title)}</h3><button class="ghost sm" data-close>Close</button></div>${html}</div></div>`;
  $('[data-close]', root).onclick = () => { root.innerHTML = ''; };
  root.querySelector('.modal-mask').onclick = (e) => { if (e.target === e.currentTarget) root.innerHTML = ''; };
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const now = Date.now();
  const diff = Math.round((d.getTime() - now) / 1000);
  if (Math.abs(diff) < 60) return diff > 0 ? `in ${diff}s` : `${-diff}s ago`;
  if (Math.abs(diff) < 3600) return diff > 0 ? `in ${Math.round(diff / 60)}m` : `${Math.round(-diff / 60)}m ago`;
  return d.toLocaleString();
}

function statusPill(acc) {
  const now = Date.now();
  if (!acc.enabled) return '<span class="pill muted">Disabled</span>';
  if (acc.status === 'login_required') return '<span class="pill bad" title="' + esc(acc.statusDetail || '') + '">Login required</span>';
  if (acc.cooldownUntil > now) return `<span class="pill warn" title="${esc(acc.statusDetail || '')}">Rate limited · ${esc(fmtTime(acc.cooldownUntil))}</span>`;
  if (Object.keys(acc.cooldownModels || {}).length) return `<span class="pill warn" title="Some models are limited on this account">Partial · ${esc(fmtTime(Math.max(...Object.values(acc.cooldownModels))))}</span>`;
  if (acc.status === 'degraded') return `<span class="pill warn" title="${esc(acc.statusDetail || '')}">Degraded</span>`;
  return '<span class="pill">Ready</span>';
}

function usagePercent(acc) {
  const m = acc.summary?.usageMeter || {};
  const row = m.monthly || m.manual_monthly || Object.values(m).find((v) => v && typeof v === 'object' && typeof v.limitPt === 'number');
  if (!row) return null;
  const used = Number(row.usedPt ?? 0), limit = Number(row.limitPt ?? 0);
  if (!limit) return null;
  return { used, limit, pct: Math.max(0, Math.min(100, Math.round((used / limit) * 100))) };
}

function usageBar(acc) {
  const u = usagePercent(acc);
  if (!u) return '<span class="muted small">unknown</span>';
  const left = Math.max(0, u.limit - u.used);
  return `<div class="small">${left.toLocaleString()} / ${u.limit.toLocaleString()} PT left</div><div class="bar"><i style="width:${u.pct}%"></i></div>`;
}

function modelLimits(acc) {
  const now = Date.now();
  const out = [];
  for (const [m, until] of Object.entries(acc.cooldownModels || {})) {
    if (until > now) out.push(`${m} · back ${fmtTime(until)}`);
  }
  return out.length ? out.map((x) => `<span class="tag o">${esc(x)}</span>`).join('') : '<span class="muted small">all available</span>';
}

async function refresh(silent = false) {
  try {
    state = await api('/state');
    const ids = state.models.map((m) => m.id);
    if (!chosenModel || !ids.includes(chosenModel)) chosenModel = ids[0];
    if (!chosenToken || !state.tokens.some((t) => t.id === chosenToken)) chosenToken = state.tokens[0]?.id || '';
    render();
  } catch (err) {
    if (!silent) toast(`Error: ${err.message}`);
  }
}

function render() {
  if (!state) return;
  $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === route));
  const main = $('#main');
  if (route === 'overview') main.innerHTML = overview();
  else if (route === 'accounts') main.innerHTML = accountsPage();
  else if (route === 'tokens') main.innerHTML = tokensPage();
  else if (route === 'models') main.innerHTML = modelsPage();
  else if (route === 'docs') main.innerHTML = docsPage();
  bind();
}

function baseUrl() { return `${location.protocol}//${location.host}`; }

function activeToken() { return state.tokens.find((t) => t.id === chosenToken) || state.tokens.find((t) => t.enabled) || state.tokens[0]; }

// ---------------- Overview ----------------
function overview() {
  const s = state;
  const ready = s.health.ready;
  const total = s.health.total;
  const key = activeToken();
  const u = s.accounts.map(usagePercent).filter(Boolean);
  const totalUsed = u.reduce((n, x) => n + x.used, 0);
  const totalLimit = u.reduce((n, x) => n + x.limit, 0);
  const pct = totalLimit ? Math.round((totalUsed / totalLimit) * 100) : 0;
  const base = baseUrl();
  const statusCls = s.health.status === 'Ready' ? '' : 'warn';
  return `<h1>Overview</h1><p class="sub">Local Perch proxy status and quick connection</p>
  <div class="grid g4">
    <div class="card kpi"><div class="label">Proxy</div><div class="value"><span class="pill ${statusCls}">${esc(s.health.status)}</span></div><div class="hint">v${esc(s.version)} · uptime ${Math.floor(s.uptime / 60)} min</div></div>
    <div class="card kpi"><div class="label">Accounts</div><div class="value">${ready}/${total}</div><div class="hint">ready / total</div></div>
    <div class="card kpi"><div class="label">Capacity</div><div class="value">${totalLimit ? `${pct}%` : '—'}</div><div class="hint">${totalLimit ? `${(totalLimit - totalUsed).toLocaleString()} PT left of ${totalLimit.toLocaleString()}` : 'usage meter unavailable'}</div><div class="bar"><i style="width:${pct}%"></i></div></div>
    <div class="card kpi"><div class="label">Models</div><div class="value">${s.models.length}</div><div class="hint">${s.stats.requests} requests · ${(s.stats.inputTokens + s.stats.outputTokens).toLocaleString()} tokens</div></div>
  </div>
  <div class="grid g2" style="margin-top:14px">
    <div class="card"><h2 style="margin-top:0">Quick Connect</h2>
      <label>OpenAI Base URL</label><div class="row"><code class="grow">${esc(base + '/v1')}</code><button class="sm ghost" data-copy="${esc(base + '/v1')}">Copy</button></div>
      <label>Anthropic Base URL</label><div class="row"><code class="grow">${esc(base)}</code><button class="sm ghost" data-copy="${esc(base)}">Copy</button></div>
      <label>Active API key</label>
      <div class="row"><code class="grow" id="active-key">${key ? esc(showKey[key.id] ? (key.key || key.masked) : key.masked) : 'no token yet'}</code>
      ${key ? `<button class="sm ghost" data-toggle-key="${key.id}">${showKey[key.id] ? 'Hide' : 'Show'}</button><button class="sm ghost" data-copy="${esc(key.key || '')}">Copy</button>` : ''}</div>
      <div class="row" style="margin-top:12px">
        <select id="test-model" style="max-width:230px">${s.models.map((m) => `<option value="${esc(m.id)}" ${m.id === chosenModel ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
        <button id="test-live">Test Live</button><span id="test-result" class="small muted"></span>
      </div>
      <div class="small muted" style="margin-top:8px">${s.config.loopbackAuth ? 'API key is required even on localhost.' : 'Localhost requests work without a key; remote requests always need a key.'}</div>
    </div>
    <div class="card"><h2 style="margin-top:0">Failover order</h2>
      ${s.failoverOrder.length ? `<div class="order-line">${s.failoverOrder.map((a, i) => `${i ? '<span class="arrow">→</span>' : ''}<span class="pill ${a.status === 'ready' ? '' : a.status === 'disabled' ? 'muted' : 'warn'}">${esc(a.label)}</span>`).join('')}</div>` : '<div class="muted">No enabled accounts. Add one in Accounts.</div>'}
      <h3 style="margin-top:18px">Recent activity</h3>
      <div class="kv">
        <dt>Requests</dt><dd>${s.stats.requests}</dd>
        <dt>Input tokens</dt><dd>${s.stats.inputTokens.toLocaleString()}</dd>
        <dt>Output tokens</dt><dd>${s.stats.outputTokens.toLocaleString()}</dd>
        ${Object.entries(s.stats.byModel || {}).map(([m, v]) => `<dt>${esc(m)}</dt><dd>${v.requests} req · ${(v.inputTokens + v.outputTokens).toLocaleString()} tok</dd>`).join('')}
      </div>
    </div>
  </div>`;
}

// ---------------- Accounts ----------------
function accountsPage() {
  const s = state;
  const sorted = [...s.accounts].sort((a, b) => a.priority - b.priority);
  const u = s.accounts.map(usagePercent).filter(Boolean);
  const totalUsed = u.reduce((n, x) => n + x.used, 0);
  const totalLimit = u.reduce((n, x) => n + x.limit, 0);
  const pct = totalLimit ? Math.round((totalUsed / totalLimit) * 100) : 0;
  return `<div class="row spread"><div><h1>Accounts</h1><p class="sub">Perch accounts used for failover and capacity</p></div><button id="add-account">+ Add Account</button></div>
  <div class="card" style="margin-bottom:14px"><div class="row spread"><div><div class="small muted">Total capacity</div><div style="font-weight:700;font-size:18px">${totalLimit ? `${(totalLimit - totalUsed).toLocaleString()} PT left` : '—'} <span class="small muted">of ${totalLimit.toLocaleString()}</span></div></div><div class="grow" style="max-width:360px"><div class="bar"><i style="width:${pct}%"></i></div></div><button class="ghost sm" id="refresh-all">Refresh all</button></div></div>
  <div class="card table-wrap"><table>
    <thead><tr><th>Priority</th><th>Account</th><th>Status</th><th>Capacity</th><th>Models</th><th>Token age</th><th>Requests</th><th>Actions</th></tr></thead>
    <tbody>${sorted.length ? sorted.map((a, i) => `<tr>
      <td>${i === 0 ? '<span class="pill">Primary</span>' : `#${i + 1}`}</td>
      <td><div style="font-weight:650">${esc(a.label)}</div><div class="small muted">${esc(a.summary?.planName || a.summary?.planCode || '—')}${a.summary?.unlimitedPass?.active ? ' · Unlimited pass' : ''}</div></td>
      <td>${statusPill(a)}${a.lastError ? `<div class="small muted" title="${esc(JSON.stringify(a.lastError))}">${esc(a.lastError.message || '')}</div>` : ''}</td>
      <td style="min-width:150px">${usageBar(a)}</td>
      <td>${modelLimits(a)}</td>
      <td class="small">${a.tokenIssuedAt ? `${a.summary?.tokenAgeDays ?? 0}d${a.expiresAtMs ? ` · exp ${fmtTime(a.expiresAtMs)}` : ''}` : '—'}</td>
      <td>${a.requests}</td>
      <td><div class="actions">
        ${i === 0 ? '' : `<button class="sm ghost" data-acc="primary" data-id="${a.id}">Make Primary</button>`}
        <button class="sm ghost" data-acc="up" data-id="${a.id}">↑</button><button class="sm ghost" data-acc="down" data-id="${a.id}">↓</button>
        <button class="sm ghost" data-acc="reset" data-id="${a.id}">Reset</button>
        <button class="sm ghost" data-acc="refresh" data-id="${a.id}">Refresh</button>
        <button class="sm ghost" data-acc="toggle" data-id="${a.id}">${a.enabled ? 'Disable' : 'Enable'}</button>
        <button class="sm danger" data-acc="remove" data-id="${a.id}">Remove</button>
      </div></td></tr>`).join('') : '<tr><td colspan="8" class="muted" style="text-align:center;padding:24px">No accounts yet. Click “+ Add Account”.</td></tr>'}</tbody>
  </table></div>`;
}

function addAccountModal() {
  modal('Add Perch account', `
    <p class="small muted">Sign in to <code>${esc(state.config.upstream)}</code> with Google or GitHub (the same as the Perch CLI). After you sign in, paste the session token below, or paste the contents of the CLI session file.</p>
    <div class="row"><button id="oauth-start" data-provider="google">Sign in with Google</button><button class="ghost" id="oauth-start-gh" data-provider="github">Sign in with GitHub</button></div>
    <div id="oauth-status" class="small muted" style="margin-top:8px"></div>
    <label>Access token (JWT) — or CLI session JSON</label>
    <textarea id="acc-token" placeholder="Paste access_token or the full cli-auth-session.json"></textarea>
    <label>Label (optional)</label><input id="acc-label" placeholder="e.g. main account">
    <label>Refresh token (optional)</label><input id="acc-refresh" placeholder="refresh_token (lets the proxy renew the session)">
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button id="acc-save">Save account</button></div>`);
  const status = $('#oauth-status');
  $$('#oauth-start, #oauth-start-gh').forEach((b) => b.onclick = async () => {
    status.textContent = 'Opening sign-in…';
    try {
      const res = await api('/oauth/start', { method: 'POST', body: { provider: b.dataset.provider } });
      if (!res.ok) { status.textContent = res.error || 'Could not start sign-in'; return; }
      window.open(res.url, '_blank', 'noopener');
      status.textContent = 'Complete sign-in in the new tab. This page will pick up the session automatically…';
      pollOAuth();
    } catch (err) { status.textContent = err.message; }
  });
  // Support the CLI-style auth file pasted into the token box.
  $('#acc-save').onclick = async () => {
    let token = $('#acc-token').value.trim();
    let refresh = $('#acc-refresh').value.trim() || null;
    let expiresAt = null, email = null;
    if (token.startsWith('{')) {
      try { const j = JSON.parse(token); token = j.accessToken || j.access_token || ''; refresh = refresh || j.refreshToken || j.refresh_token || null; expiresAt = j.expiresAt || j.expires_at || null; email = j.email || null; } catch { /* keep raw */ }
    }
    if (!token) { toast('Token is required'); return; }
    try {
      await api('/accounts', { method: 'POST', body: { accessToken: token, refreshToken: refresh, expiresAt, email, label: $('#acc-label').value.trim() || null } });
      $('#modal-root').innerHTML = '';
      toast('Account added');
      await refresh();
    } catch (err) { toast(`Error: ${err.message}`); }
  };
}

async function pollOAuth() {
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const st = await api('/oauth/status');
      if (st.state === 'done') { toast('Signed in'); $('#modal-root').innerHTML = ''; await refresh(); return; }
      if (st.state === 'error') { const s = $('#oauth-status'); if (s) s.textContent = st.error || 'Sign-in failed'; return; }
      if (st.state === 'idle') return;
    } catch { /* keep polling */ }
  }
}

// ---------------- Tokens ----------------
function tokensPage() {
  const s = state;
  return `<div class="row spread"><div><h1>API Tokens</h1><p class="sub">Outbound keys that clients use to call this proxy</p></div><button id="new-token">+ New Token</button></div>
  <div class="card" style="margin-bottom:14px"><div class="row spread"><div><div style="font-weight:650">Local access policy</div><div class="small muted">When on, every request (even from this computer) must send a valid key. When off, localhost requests work without a key; remote requests always need one.</div></div><button class="ghost" id="toggle-loopback">${s.config.loopbackAuth ? 'Required on localhost' : 'Open on localhost'}</button></div></div>
  <div class="card table-wrap"><table>
    <thead><tr><th>Name</th><th>Key</th><th>Status</th><th>Requests</th><th>Tokens (in / out)</th><th>Last used</th><th>Limits</th><th>Actions</th></tr></thead>
    <tbody>${s.tokens.length ? s.tokens.map((t) => `<tr>
      <td style="font-weight:650">${esc(t.name)}</td>
      <td><code>${esc(showKey[t.id] ? (t.key || t.masked) : t.masked)}</code></td>
      <td>${t.enabled ? '<span class="pill">Enabled</span>' : '<span class="pill muted">Disabled</span>'}</td>
      <td>${t.requests}</td>
      <td class="small">${t.inputTokens.toLocaleString()} / ${t.outputTokens.toLocaleString()}</td>
      <td class="small">${t.lastUsed ? fmtTime(t.lastUsed) : 'never'}</td>
      <td class="small">${t.rateLimit?.rpm ? `${t.rateLimit.rpm} rpm` : ''}${t.allowedModels?.length ? `<div>${t.allowedModels.map((m) => `<span class="tag">${esc(m)}</span>`).join('')}</div>` : ''}${!t.rateLimit?.rpm && !t.allowedModels?.length ? '<span class="muted">unrestricted</span>' : ''}</td>
      <td><div class="actions">
        <button class="sm ghost" data-tok="toggle" data-id="${t.id}">${showKey[t.id] ? 'Hide' : 'Show'}</button>
        <button class="sm ghost" data-tok="copy" data-id="${t.id}">Copy</button>
        <button class="sm ghost" data-tok="edit" data-id="${t.id}">Edit</button>
        <button class="sm ghost" data-tok="rotate" data-id="${t.id}">Rotate</button>
        <button class="sm ghost" data-tok="enable" data-id="${t.id}">${t.enabled ? 'Disable' : 'Enable'}</button>
        <button class="sm danger" data-tok="remove" data-id="${t.id}">Delete</button>
      </div></td></tr>`).join('') : '<tr><td colspan="8" class="muted" style="text-align:center;padding:24px">No tokens. Click “+ New Token”.</td></tr>'}</tbody>
  </table></div>`;
}

function newTokenModal() {
  modal('New API token', `
    <label>Name</label><input id="tok-name" placeholder="e.g. zcode-laptop">
    <label>Allowed models (comma separated, empty = all)</label><input id="tok-models" placeholder="${state.models.map((m) => m.id).join(', ')}">
    <label>Rate limit (requests per minute, empty = unlimited)</label><input id="tok-rpm" type="number" min="1" placeholder="e.g. 60">
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button id="tok-create">Create token</button></div>`);
  $('#tok-create').onclick = async () => {
    const name = $('#tok-name').value.trim() || 'token';
    const models = $('#tok-models').value.split(',').map((s) => s.trim()).filter(Boolean);
    const rpm = Number($('#tok-rpm').value);
    try {
      const t = await api('/tokens', { method: 'POST', body: { name, allowedModels: models.length ? models : null, rateLimit: Number.isFinite(rpm) && rpm > 0 ? { rpm } : null } });
      $('#modal-root').innerHTML = '';
      showKey[t.id] = true;
      toast('Token created');
      await refresh();
      modal('Token created', `<p class="small muted">Copy this key now. It is shown until you hide it.</p><div class="row"><code class="grow">${esc(t.key)}</code><button class="sm" data-copy="${esc(t.key)}">Copy</button></div>`);
      bindModalCopy();
    } catch (err) { toast(`Error: ${err.message}`); }
  };
}

function editTokenModal(t) {
  modal(`Edit token · ${t.name}`, `
    <label>Name</label><input id="tok-name" value="${esc(t.name)}">
    <label>Allowed models (comma separated, empty = all)</label><input id="tok-models" value="${esc((t.allowedModels || []).join(', '))}">
    <label>Rate limit (requests per minute, empty = unlimited)</label><input id="tok-rpm" type="number" min="1" value="${t.rateLimit?.rpm ?? ''}">
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button id="tok-save">Save</button></div>`);
  $('#tok-save').onclick = async () => {
    const models = $('#tok-models').value.split(',').map((s) => s.trim()).filter(Boolean);
    const rpm = Number($('#tok-rpm').value);
    try {
      await api(`/tokens/${t.id}`, { method: 'PATCH', body: { name: $('#tok-name').value.trim() || t.name, allowedModels: models.length ? models : null, rateLimit: Number.isFinite(rpm) && rpm > 0 ? { rpm } : null } });
      $('#modal-root').innerHTML = '';
      toast('Saved');
      await refresh();
    } catch (err) { toast(`Error: ${err.message}`); }
  };
}

// ---------------- Models ----------------
function modelsPage() {
  const s = state;
  const q = modelQuery.toLowerCase();
  const list = s.models.filter((m) => {
    if (q && !`${m.id} ${m.name}`.toLowerCase().includes(q)) return false;
    if (modelFilter === 'available') return true;
    if (modelFilter === 'thinking') return m.thinking;
    if (modelFilter === 'tools') return m.tools;
    if (modelFilter === 'free') return m.free;
    return true;
  });
  const accs = s.accounts.filter((a) => a.enabled);
  const modelStatus = (m) => {
    if (!accs.length) return '<span class="muted small">no accounts</span>';
    const now = Date.now();
    const ok = accs.filter((a) => !(a.cooldownModels || {})[m.id] || a.cooldownModels[m.id] <= now);
    const limited = accs.filter((a) => (a.cooldownModels || {})[m.id] > now);
    if (!limited.length) return `<span class="pill">${ok.length}/${accs.length}</span>`;
    const next = Math.min(...limited.map((a) => a.cooldownModels[m.id]));
    return `<span class="pill warn">${ok.length}/${accs.length}</span> <span class="small muted">back ${fmtTime(next)}</span>`;
  };
  return `<div class="row spread"><div><h1>Models</h1><p class="sub">Live models exposed by this proxy (from your Perch account)</p></div><div class="row"><input class="search" id="model-search" placeholder="Search models…" value="${esc(modelQuery)}"><button class="ghost" id="models-refresh">Refresh</button></div></div>
  <div class="row" style="margin-bottom:12px"><div class="seg">${[['all', 'All'], ['available', 'Available'], ['thinking', 'Thinking'], ['tools', 'Tools'], ['free', 'Free']].map(([k, l]) => `<button data-filter="${k}" class="${modelFilter === k ? 'active' : ''}">${l}</button>`).join('')}</div></div>
  <div class="grid g2">${list.map((m) => `<div class="card">
    <div class="row spread"><div><div style="font-weight:700;font-size:15px">${esc(m.name)}</div><div class="row" style="margin-top:4px"><code>${esc(m.id)}</code><button class="sm ghost" data-copy="${esc(m.id)}">Copy</button></div></div><button class="sm ghost" data-raw="${esc(m.id)}">Raw JSON</button></div>
    <div class="row" style="margin-top:12px">
      <span class="tag">Context ${Math.round(m.context_window / 1024)}K</span><span class="tag">Max out ${Math.round(m.max_output_tokens / 1024)}K</span>
      ${m.thinking ? '<span class="tag g">Thinking</span>' : ''}${m.tools ? '<span class="tag g">Tools</span>' : ''}${m.vision ? '<span class="tag g">Vision</span>' : ''}${m.free ? '<span class="tag o">Free</span>' : ''}
    </div>
    <div class="row spread" style="margin-top:12px"><span class="small muted">Capacity</span>${modelStatus(m)}</div>
  </div>`).join('') || '<div class="card muted">No models match.</div>'}</div>`;
}

// ---------------- Connect ----------------
function codeBlock(text) { return `<pre>${esc(text)}</pre>`; }

function docsSnippets(base, model, key) {
  const token = key || 'YOUR_PROXY_KEY';
  return {
    zcode: `# ZCode / OpenAI-compatible providers (settings → Providers → Custom OpenAI)
Base URL:   ${base}/v1
API Key:    ${token}
Model:      ${model}

# Or via environment variables
OPENAI_BASE_URL=${base}/v1
OPENAI_API_KEY=${token}`,
    claude: `# Claude Code (Anthropic-compatible endpoint)
export ANTHROPIC_BASE_URL=${base}
export ANTHROPIC_AUTH_TOKEN=${token}
export ANTHROPIC_MODEL=${model}
export ANTHROPIC_SMALL_FAST_MODEL=${model}

claude`,
    cursor: `# Cursor / Cline / Roo Code — choose "OpenAI Compatible"
Base URL:   ${base}/v1
API Key:    ${token}
Model:      ${model}
Context:    1048576 tokens (or 128000 to be safe)`,
    opencode: `# OpenCode / Aider (OpenAI-compatible)
# opencode.json
{
  "provider": {
    "perch": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Perch Proxy",
      "options": { "baseURL": "${base}/v1", "apiKey": "${token}" },
      "models": { "${model}": { "name": "${model}" } }
    }
  }
}

# Aider
aider --openai-api-base ${base}/v1 --openai-api-key ${token} --model openai/${model}`,
    webui: `# Open WebUI (Settings → Connections → OpenAI API)
API Base URL:  ${base}/v1
API Key:       ${token}
Model:         ${model}

# Open WebUI container on the same machine:
API Base URL:  http://host.docker.internal:${location.port}/v1`,
    curl: `curl ${base}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${token}" \\
  -d '{"model":"${model}","stream":true,"messages":[{"role":"user","content":"Hello"}]}'

# Anthropic Messages
curl ${base}/v1/messages \\
  -H "Content-Type: application/json" \\
  -H "x-api-key: ${token}" \\
  -d '{"model":"${model}","max_tokens":256,"stream":true,"messages":[{"role":"user","content":"Hello"}]}'

# Environment
OPENAI_BASE_URL=${base}/v1
OPENAI_API_KEY=${token}
ANTHROPIC_BASE_URL=${base}
ANTHROPIC_API_KEY=${token}`
  };
}

const DOCS_TABS = [['zcode', 'ZCode'], ['claude', 'Claude Code'], ['cursor', 'Cursor / Cline / Roo Code'], ['opencode', 'OpenCode / Aider'], ['webui', 'Open WebUI'], ['curl', 'cURL / Env Vars']];

function docsPage() {
  const s = state;
  const base = baseUrl();
  const key = activeToken();
  const snippets = docsSnippets(base, chosenModel, key?.key || '');
  const code = snippets[docsTab];
  return `<h1>Connect</h1><p class="sub">Use the proxy from any harness. Pick a model and a token — the snippets below update automatically.</p>
  <div class="card"><div class="row">
    <div style="min-width:240px"><label style="margin-top:0">Model</label><select id="pick-model">${s.models.map((m) => `<option value="${esc(m.id)}" ${m.id === chosenModel ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></div>
    <div style="min-width:220px"><label style="margin-top:0">Proxy token</label><select id="pick-token">${s.tokens.map((t) => `<option value="${esc(t.id)}" ${t.id === chosenToken ? 'selected' : ''}>${esc(t.name)}${t.enabled ? '' : ' (disabled)'}</option>`).join('')}</select></div>
    <div style="min-width:220px"><label style="margin-top:0">Base URL</label><div class="row"><code class="grow">${esc(base)}</code><button class="sm ghost" data-copy="${esc(base)}">Copy</button></div></div>
  </div></div>
  <div class="card" style="margin-top:14px">
    <div class="tabs">${DOCS_TABS.map(([k, l]) => `<button data-tab="${k}" class="${docsTab === k ? 'active' : ''}">${l}</button>`).join('')}</div>
    <div class="row spread"><span class="small muted">${key?.key ? 'Key is ready' : 'Showing placeholder — create a token in API Tokens'}</span><button class="sm" data-copy-snippet>Copy</button></div>
    ${codeBlock(code)}
  </div>
  <div class="card" style="margin-top:14px"><h2 style="margin-top:0">Endpoints</h2><div class="table-wrap"><table>
    <thead><tr><th>Endpoint</th><th>Format</th><th>Notes</th></tr></thead>
    <tbody>
      <tr><td><code>POST /v1/chat/completions</code></td><td>OpenAI Chat</td><td>stream + non-stream, tools, reasoning, vision, usage</td></tr>
      <tr><td><code>POST /v1/messages</code></td><td>Anthropic Messages</td><td>full SSE lifecycle, thinking, tool_use, usage</td></tr>
      <tr><td><code>POST /v1/messages/count_tokens</code></td><td>Anthropic</td><td>estimated input token count</td></tr>
      <tr><td><code>POST /v1/responses</code></td><td>OpenAI Responses</td><td>stream + non-stream</td></tr>
      <tr><td><code>GET /v1/models</code></td><td>OpenAI</td><td>the two exposed models with metadata</td></tr>
      <tr><td><code>GET /health</code></td><td>JSON</td><td>status, version, accounts ready, uptime</td></tr>
    </tbody>
  </table></div></div>`;
}

function aboutModal() {
  const s = state;
  modal('About', `<dl class="kv">
    <dt>Version</dt><dd>${esc(s.version)}</dd>
    <dt>Data directory</dt><dd><code>${esc(s.config.dataDir)}</code></dd>
    <dt>Upstream</dt><dd><code>${esc(s.config.upstream)}</code></dd>
    <dt>Listen</dt><dd><code>${esc(s.config.host)}:${esc(s.config.port)}</code></dd>
    <dt>Reasoning format</dt><dd>${esc(s.config.reasoningFormat)}</dd>
    <dt>Local auth</dt><dd>${s.config.loopbackAuth ? 'required' : 'open on localhost'}</dd>
    <dt>Project</dt><dd>Local Perch proxy — OpenAI / Anthropic compatible bridge for chat.perchai.app</dd>
  </dl>`);
}

function bindModalCopy() {
  $$('#modal-root [data-copy]').forEach((b) => b.onclick = () => copy(b.dataset.copy));
}

function bind() {
  $$('[data-copy]').forEach((b) => b.onclick = () => copy(b.dataset.copy));
  $$('[data-toggle-key]').forEach((b) => b.onclick = () => { showKey[b.dataset.toggleKey] = !showKey[b.dataset.toggleKey]; render(); });
  const tl = $('#test-live');
  if (tl) tl.onclick = async () => {
    const out = $('#test-result');
    out.textContent = 'Testing…';
    try {
      const res = await api('/test', { method: 'POST', body: { model: $('#test-model').value, tokenId: chosenToken } });
      out.textContent = res.ok ? `OK · ${res.latencyMs} ms` : `Failed (${res.status}) · ${res.latencyMs} ms`;
      out.style.color = res.ok ? 'var(--ok)' : 'var(--bad)';
    } catch (err) { out.textContent = `Error: ${err.message}`; out.style.color = 'var(--bad)'; }
  };
  const add = $('#add-account');
  if (add) add.onclick = addAccountModal;
  const ra = $('#refresh-all');
  if (ra) ra.onclick = async () => { ra.disabled = true; try { await api('/accounts/refresh-all', { method: 'POST', body: {} }); toast('Refreshed'); await refresh(); } catch (e) { toast(e.message); } ra.disabled = false; };
  $$('[data-acc]').forEach((b) => b.onclick = async () => {
    const id = b.dataset.id, act = b.dataset.acc;
    try {
      if (act === 'primary') await api(`/accounts/${id}/primary`, { method: 'POST', body: {} });
      else if (act === 'up') await api(`/accounts/${id}/move`, { method: 'POST', body: { direction: 'up' } });
      else if (act === 'down') await api(`/accounts/${id}/move`, { method: 'POST', body: { direction: 'down' } });
      else if (act === 'reset') await api(`/accounts/${id}/reset`, { method: 'POST', body: {} });
      else if (act === 'refresh') { b.disabled = true; await api(`/accounts/${id}/refresh`, { method: 'POST', body: {} }); toast('Refreshed'); }
      else if (act === 'toggle') { const a = state.accounts.find((x) => x.id === id); await api(`/accounts/${id}`, { method: 'PATCH', body: { enabled: !a.enabled } }); }
      else if (act === 'remove') { if (!confirm('Remove this account?')) return; await api(`/accounts/${id}`, { method: 'DELETE' }); }
      await refresh();
    } catch (e) { toast(e.message); b.disabled = false; }
  });
  const nt = $('#new-token');
  if (nt) nt.onclick = newTokenModal;
  const tl2 = $('#toggle-loopback');
  if (tl2) tl2.onclick = async () => { await api('/config', { method: 'PATCH', body: { loopbackAuth: !state.config.loopbackAuth } }); await refresh(); };
  $$('[data-tok]').forEach((b) => b.onclick = async () => {
    const id = b.dataset.id, act = b.dataset.tok;
    const t = state.tokens.find((x) => x.id === id);
    try {
      if (act === 'toggle') { showKey[id] = !showKey[id]; render(); }
      else if (act === 'copy') { if (!t.key) toast('Key hidden after restart — rotate to get a new one'); else copy(t.key); }
      else if (act === 'edit') editTokenModal(t);
      else if (act === 'rotate') { if (!confirm('Rotate this key? The old key stops working immediately.')) return; const r = await api(`/tokens/${id}/rotate`, { method: 'POST', body: {} }); showKey[id] = true; await refresh(); modal('Key rotated', `<p class="small muted">Copy the new key now.</p><div class="row"><code class="grow">${esc(r.key)}</code><button class="sm" data-copy="${esc(r.key)}">Copy</button></div>`); bindModalCopy(); }
      else if (act === 'enable') { await api(`/tokens/${id}`, { method: 'PATCH', body: { enabled: !t.enabled } }); await refresh(); }
      else if (act === 'remove') { if (!confirm('Delete this token?')) return; await api(`/tokens/${id}`, { method: 'DELETE' }); await refresh(); }
    } catch (e) { toast(e.message); }
  });
  const ms = $('#model-search');
  if (ms) ms.oninput = () => { modelQuery = ms.value; render(); const el = $('#model-search'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); };
  $$('[data-filter]').forEach((b) => b.onclick = () => { modelFilter = b.dataset.filter; render(); });
  const mr = $('#models-refresh');
  if (mr) mr.onclick = () => refresh();
  $$('[data-raw]').forEach((b) => b.onclick = () => {
    const m = state.models.find((x) => x.id === b.dataset.raw);
    modal(`Raw JSON · ${m.id}`, codeBlock(JSON.stringify(m, null, 2)));
  });
  const pm = $('#pick-model');
  if (pm) pm.onchange = () => { chosenModel = pm.value; render(); };
  const pt = $('#pick-token');
  if (pt) pt.onchange = () => { chosenToken = pt.value; render(); };
  $$('[data-tab]').forEach((b) => b.onclick = () => { docsTab = b.dataset.tab; render(); });
  const cs = $('[data-copy-snippet]');
  if (cs) cs.onclick = () => copy(docsSnippets(baseUrl(), chosenModel, activeToken()?.key || '')[docsTab]);
}

// theme
const savedTheme = localStorage.getItem('perch-theme') || 'light';
document.documentElement.dataset.theme = savedTheme;
function syncThemeBtn() {
  const b = $('#theme-toggle');
  if (b) b.textContent = document.documentElement.dataset.theme === 'dark' ? 'Light mode' : 'Dark mode';
}

document.addEventListener('DOMContentLoaded', async () => {
  route = parseRoute();
  syncThemeBtn();
  $('#theme-toggle').onclick = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('perch-theme', next);
    syncThemeBtn();
  };
  $('#about-btn').onclick = () => state && aboutModal();
  await refresh();
  timer = setInterval(() => { if (!document.hidden && !document.querySelector('.modal-mask')) refresh(true); }, 5000);
});
