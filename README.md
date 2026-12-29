<div align="center">

[![Telegram](https://img.shields.io/badge/TELEGRAM-@TSCSAM-2CA5E0?style=for-the-badge&logo=telegram&logoColor=white)](https://t.me/TSCSAM)
[![YouTube](https://img.shields.io/badge/YOUTUBE-@TSCSAM-FF0000?style=for-the-badge&logo=youtube&logoColor=white)](https://www.youtube.com/@TSCSAM)
[![Instagram](https://img.shields.io/badge/INSTAGRAM-@TSCSAM.DEV-E4405F?style=for-the-badge&logo=instagram&logoColor=white)](https://www.instagram.com/tscsam.dev)
[![Website](https://img.shields.io/badge/WEBSITE-DIGITKEY.ONLINE-0B7285?style=for-the-badge&logo=googlechrome&logoColor=white)](https://digitkey.online)

⭐ اگر این پروژه به کارتان آمد، با یک ستاره در گیت‌هاب و انتشار آن در حد توانتان از ما حمایت کنید. برای آموزش، پشتیبانی فارسی و اطلاع از نسخه‌های تازه، ما را در تلگرام و یوتیوب دنبال کنید.

</div>

---

# Perch Proxy

A local, fast, dependency-free bridge that turns a Perch AI account into an OpenAI-compatible and Anthropic-compatible API. It exposes **only** the two free DeepSeek models available on [chat.perchai.app](https://chat.perchai.app/):

- `deepseek-v4.1-flash-1214` — **DeepSeek V4.1 Flash 1214**
- `deepseek-v4.1-flash-unfiltered` — **DeepSeek V4.1 Flash Unfiltered** (requires Perch approval + Unlimited DeepSeek pass on the account)

Any harness that speaks OpenAI or Anthropic can use it without knowing about Perch: ZCode, Claude Code, Cursor, Cline, Roo Code, OpenCode, Aider, Codex CLI, Open WebUI, and others.

## Requirements

- Node.js **20+** (Windows 10/11, Linux, macOS)
- No npm dependencies, no build step, no frontend toolchain

## Quick start

### Linux / macOS

```bash
node src/cli.js
```

### Windows

```bat
node src\cli.js
```

Then open the panel at [http://127.0.0.1:8789](http://127.0.0.1:8789).

Click **+ Add Account** in the Accounts page and sign in with Google or GitHub. The browser returns to the proxy panel with the session saved. You can also paste an access token or the contents of `~/.perch/cli-auth-session.json` from the official Perch CLI.

If you already have a Perch CLI session file, you can copy it into the proxy data directory as `auth-session.json` instead of signing in again — the panel loads it on startup.

### Options

```bash
node src/cli.js --port 8899 --host 127.0.0.1 --data-dir /path/to/data --loopback-auth
```

Environment variables: `PERCH_HOST`, `PERCH_PORT`, `PERCH_DATA_DIR`, `PERCH_UPSTREAM`, `PERCH_LOOPBACK_AUTH`, `REASONING_FORMAT`, `PERCH_BODY_LIMIT_MB`, `PERCH_LOG_LEVEL`.

## Connect a harness

OpenAI base URL:

```
http://127.0.0.1:8789/v1
```

Anthropic base URL:

```
http://127.0.0.1:8789
```

By default, requests from localhost work without a key. For remote clients use the API key from the panel (`Authorization: Bearer <key>` or `x-api-key: <key>`). Toggle **Required on localhost** in the Tokens page to require a key everywhere.

The **Connect** page in the panel generates ready snippets for ZCode, Claude Code, Cursor / Cline / Roo Code, OpenCode / Aider, Open WebUI and cURL.

## Endpoints

| Endpoint | Format | Features |
| --- | --- | --- |
| `POST /v1/chat/completions` | OpenAI Chat | stream + non-stream, tools, parallel tool calls, reasoning, vision, usage |
| `POST /v1/messages` | Anthropic Messages | full SSE lifecycle, thinking, text, tool_use, usage |
| `POST /v1/messages/count_tokens` | Anthropic | estimated input tokens |
| `POST /v1/responses` | OpenAI Responses | stream + non-stream |
| `GET /v1/models` | OpenAI | the two exposed models with metadata |
| `GET /health` | JSON | status, version, accounts ready, uptime |

Extra harness fields (`cache_control`, `store`, `metadata`, `parallel_tool_calls`, `reasoning_effort`, `thinking`, `stream_options`, `top_k`, `service_tier`, `prompt_cache_key`, ...) are ignored safely instead of causing a 400.

## Architecture

```
adapters/inbound/    OpenAI / Anthropic / Responses requests -> CanonicalRequest
upstream/            Perch client (auth, turn tickets, SSE), request builder,
                     event parser, multi-account failover, error translation,
                     OAuth sign-in + token refresh
adapters/outbound/   Canonical events -> OpenAI / Anthropic / Responses frames
core/                config, canonical model registry, errors, utilities
panel/               zero-build web admin panel (light theme default, dark toggle)
```

The `upstream/` layer is the only part that knows about `chat.perchai.app`.

### Key behaviors

- **Failover** happens only before the first streamed byte. A failing account is marked rate-limited (per model or globally) with a `Back at` time; after the stream starts, errors are surfaced as standard SSE error events, never plain text.
- **SSE state machine**: thinking/text/tool blocks open once, keep a stable index, and close only on block change or at the end. `reasoning_content` and `content` are never sent in the same chunk.
- **Tool calls**: Perch's streamed `tool_call_delta` objects are diffed by id so arguments are emitted once. Tool arguments are sealed to complete valid JSON before delivery — truncated tags/JSON never leak.
- **Abort**: client disconnect aborts the upstream fetch immediately and clears all timers.
- **Usage**: real Perch `usage` when present, otherwise estimated. Emitted in both stream and non-stream responses so harness context bars and auto-compact work.
- **Storage**: accounts/tokens/stats are written atomically (temp file + rename) with mode 0600. Access tokens are never shown in the panel; proxy key plaintext is kept only in memory for Show/Copy.
- **Auth**: refresh tokens are renewed automatically before expiry; 401s mark an account as `login required` and failover to the next account.

## Capability matrix (discovered from the real site)

| Feature | Native on Perch | Proxy behavior |
| --- | --- | --- |
| Reasoning / thinking | Native `reasoning_delta` | `reasoning_content` (OpenAI) / `thinking_delta` (Anthropic) / reasoning summary (Responses) |
| Text streaming | Native `answer_delta` | live SSE chunks |
| Tool calling | Native `tool_call_delta` / `tool_use_end`, JSON schemas preserved | OpenAI `tool_calls` / Anthropic `tool_use`, stable ids, parallel calls, sealed JSON arguments |
| System prompt | Native `system` role | merged `system` + `developer`, supports content arrays |
| Vision | Native image input | `image_url` and Anthropic `image` blocks mapped to Perch image parts |
| Usage | Native in `done` event | real counts plus cached/reasoning detail, estimated when missing |
| Threads | Perch web chat is thread-based; the model-call endpoint is stateless | every request is isolated — parallel sub-agents and `/compact` never share a thread |
| 429 / usage limits | Native `limit` + `resetAt` | standard 429 + `Retry-After`, per-model cooldown, automatic failover |
| Context overflow | Native `contextOverflow` object | standard 400 `context_length_exceeded` so harnesses can auto-compact |
| Unfiltered | Native model option (`unfiltered-deepseek-v4-1-flash-1017`) with per-request switch | exposed as a separate model; requires approval and pass on the account |
| Direct API access on Starter | **Not offered by Perch** | This proxy is a local bridge through the site's own session; it does not create a public Perch API key |

## Limitations

- Perch's own docs state the Unlimited DeepSeek pass does not include direct API access; this bridge uses the site's internal model-call endpoint with the user's own session.
- Unfiltered access requires Perch's application approval and an active Unlimited pass; the proxy cannot grant either.
- `count_tokens` is estimated locally (Perch does not expose a public token-count endpoint).
- Perch's upstream model-call payload is limited to about 10 MB by the official client; this proxy accepts up to 64 MB request bodies but very large payloads may still be rejected upstream.
- The site may change its internal protocol; this project pins the observed protocol from December 2026 and is versioned accordingly.

## Tests

```bash
npm test       # 29 unit + integration tests with a mock Perch upstream
npm run smoke  # 31-check end-to-end smoke test (all panel pages, all endpoints, auth, tokens)
```

## License

MIT — see [LICENSE](LICENSE).
