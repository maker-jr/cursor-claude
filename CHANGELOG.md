# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.8.2] - 2026-12-04

### Changed

- **The collapsible thinking block (`CURSOR_CLAUDE_REASONING=details`) is labelled "Thought" instead of "Thinking".** Echoed blocks with either label are still stripped from history, so conversations from earlier versions keep working.

[1.8.2]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.8.2

## [1.8.1] - 2026-12-04

### Changed

- **`CURSOR_CLAUDE_REASONING=details` shows the thinking as a blockquote inside the collapsible block**, so expanded thinking looks different from the reply. 1.8.0 was tagged but not published to npm; this is the first npm release with the 1.8.0 changes.

[1.8.1]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.8.1

## [1.8.0] - 2026-12-04

### Added

- **Opt-in request capture for debugging (`CURSOR_CLAUDE_CAPTURE=1`).** Writes each raw client request (minus the `Authorization` header) and the shape of each response (block types, tool-call ids, signed thinking) to a JSONL file under `~/.config/cursor-claude/captures/`. Used to check how Cursor sends conversation history back, before adding thinking replay. Off by default; captures contain full prompts and code.

- **Thinking replay (`CURSOR_CLAUDE_THINKING_REPLAY`, on by default).** Claude 5 models expect their earlier signed thinking back on every request; Cursor never receives it, so through the proxy the model re-planned from scratch on each agent step (long thinking per tool call, unlike Cursor's built-in Claude). The proxy now keeps each response's original content in a 64 MB in-memory cache and restores it when Cursor echoes the turn back (matched by tool-call ids, or by text for turns without tool calls). Restored turns set `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` (beta `thinking-binding-controls-2026-08-01`) so a block that no longer fits is dropped instead of failing the request, and a request the API still rejects over thinking is retried without it. Restored content is byte-identical every turn, so it stays prompt-cached. The `response summary` log line gains `restoredTurns`, `thinkingSaved` and `thinkingDropped`.

- **`CURSOR_CLAUDE_REASONING=details`**: shows thinking as a collapsible `<details><summary>Thinking</summary>…</details>` block instead of a quote. Experimental: it depends on the client rendering HTML `<details>` in chat. Echoed blocks are stripped from history like the other inline formats.

### Fixed

- Cursor's prompt-cache breakpoint was lost when an echoed text block contained only the proxy's **Thinking** quote: the emptied block was removed together with its `cache_control`. The breakpoint now moves to the message's last remaining block.

[1.8.0]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.8.0

## [1.7.1] - 2026-12-04

### Fixed

- **Cursor agent turns stopped partway through on hard tasks.** The proxy capped every Opus request at `max_tokens: 32000`, and thinking counts against that cap. On demanding turns Opus 5.5 can think past 32K tokens, so the response ended with `stop_reason: "max_tokens"`, no text and no tool call, and the Cursor agent stopped. Streamed requests now get the model's full 128K output limit on the models that support it (Claude 5 family, Opus 4.6-4.8, Sonnet 4.6). Non-streamed requests keep the smaller caps, and Fable, Mythos and Haiku 5.5 now get a default too instead of failing with `max_tokens: Field required`.
- **Stop reasons are mapped to OpenAI finish reasons.** `max_tokens` was passed to Cursor unchanged instead of OpenAI's `length`, so a cut-off reply looked like a finished one. Now `max_tokens` / `model_context_window_exceeded` → `length`, `refusal` → `content_filter`, everything else → `stop` (`tool_use` stays `tool_calls`).

[1.7.1]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.7.1

## [1.7.0] - 2026-11-27

### Added

- **Refusal fallbacks and thinking-history protection from Cursor now work.** Cursor sends two Anthropic beta fields that the API only accepts alongside their `anthropic-beta` header; the proxy forwarded the fields without it, so requests failed with `400 ... Extra inputs are not permitted`. The proxy now adds the matching beta when the model accepts the field and strips the field otherwise:
  - **`fallbacks`** (`server-side-fallback-2026-07-01`): when Fable, Mythos, Opus 5.x or Sonnet 5.5 declines a request on safety grounds, the API re-runs it on a fallback model in the same call instead of ending the turn with a refusal. Stripped on Haiku 5.5, Sonnet 5 and 4.x models. Fallbacks are listed in the `response summary` log line.
  - **`thinking.block_binding`** (`thinking-binding-controls-2026-08-01`): lets Cursor choose what happens when a replayed thinking block no longer matches an edited conversation (e.g. drop the block instead of failing with a 400). Kept only with adaptive thinking.
- If the API still rejects either field, the proxy logs a warning and retries once without it rather than failing the request.

### Changed

- `fallbacks` is no longer stripped (1.6.1 removed it to stop the 400).
- A `-thinking` model-name suffix no longer discards client-sent adaptive thinking options (`display`, `block_binding`).

[1.7.0]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.7.0

## [1.6.1] - 2026-11-26

### Fixed

- **Requests from Cursor failed with `400 fallbacks: Extra inputs are not permitted`.** Cursor now sends a `fallbacks` field (its backup model list) on `/v1/chat/completions`, and the proxy forwarded it to Anthropic, which rejects unknown fields. The proxy now strips it along with the other OpenAI-only fields.

[1.6.1]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.6.1

## [1.6.0] - 2026-11-20

### Changed

- **Claude in Cursor shows its thinking and streams edits more like Cursor's built-in Claude.**
  - **Thoughts are visible, as a quote block.** On Claude 5 models (and Opus 4.7/4.8 with thinking on), the proxy requests `thinking.display: "summarized"` and shows the reasoning summaries, plus the short notes Opus 5.5, Sonnet 5.5 and Fable write between tool calls, as a Markdown quote headed **Thinking** at the top of the reply. Before, thinking was discarded and long agent turns looked silent. Cursor can't show a native collapsible thought block for a custom endpoint: we tested `reasoning_content`, `reasoning`, `thinking`, `reasoning_details` and `<think>` tags, and Cursor's servers map none of them (they drop `<think>` text entirely). The quote is stripped from earlier assistant messages before they are sent back, so old thoughts aren't replayed to the model.
  - **New `CURSOR_CLAUDE_REASONING` setting** chooses how thinking reaches OpenAI-style clients: `quote` (default), `reasoning_content` (DeepSeek-style field, for clients with a reasoning UI), `reasoning` (that plus OpenRouter-style `reasoning`), `think` (`<think>` tags), or `off`.
  - **Edits stream as they are written.** Streamed requests set `eager_input_streaming: true` on each custom tool, so file edits arrive in small pieces instead of after a long pause. Measured with Cursor: 14K-character edits arrived in 600+ pieces with no gap over ~270 ms. Whether Cursor then shows an edit progressively or applies it once complete is up to Cursor. The legacy `fine-grained-tool-streaming-2025-05-14` beta header is no longer sent.
  - `reasoning_content` / `reasoning` keys echoed back on assistant messages are stripped before forwarding.
- **Fast mode remembers when the account can't use it.** On a Claude subscription without usage credits, Anthropic answers fast requests with `429 "Usage credits are required for fast mode."`. The proxy now goes straight to standard speed for 10 minutes after that answer, instead of paying a failed round-trip on every request.
- A `response summary` log line per streamed response shows the amount of thinking, text and tool-argument data sent to the client.

### Fixed

- A client cancelling a request (stop button, or a new message while one is in flight) is logged as `client cancelled request` / `client cancelled stream` instead of an empty `proxy error {}` / `stream error {}`.

[1.6.0]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.6.0

## [1.5.0] - 2026-11-20

### Added

- **Fast mode support.** Cursor's Fast toggle had no effect on Claude models through the proxy: Cursor adds `-fast` to the model name (e.g. `claude-opus-5-5-high-fast`), and the proxy stripped it as an unknown suffix without ever setting Anthropic's `speed: "fast"`. The proxy now maps a `-fast` model-name suffix, OpenAI's `service_tier: "priority"`/`"fast"`, and a native `speed: "fast"` to Anthropic fast mode on the models that support it (`claude-opus-5-5`, `claude-fable-5-2`, `claude-mythos-5-2`, and with the `fast-mode-2026-02-01` beta `claude-opus-5` / `claude-opus-4-8`). On other models it runs at standard speed instead of returning a 400. If fast mode is rate limited (`429`/`529`) or not available to the account, the request is retried once at standard speed.

### Fixed

- The static fallback model catalog now includes `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2` and `claude-mythos-5-2`. Before, when models.dev was unavailable, `claude-opus-5-5-…` matched `claude-opus-5` by prefix and was sent to the wrong model.

[1.5.0]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.5.0

## [1.4.2] - 2026-09-16

### Fixed

- **Claude 5 family models work** (`claude-opus-5`, `claude-sonnet-5`, `claude-fable-5-1`, ...). Three independent 4xx sources fixed:
  - The model-name catalog didn't know the Claude 5 ids, so suffixed names like `claude-opus-5-thinking-high` were forwarded verbatim and Anthropic returned `404 not_found_error`. The static fallback catalog now includes the Claude 5 family (and `claude-opus-4-8`), and — so this never recurs on day one of a future model — an uncataloged `claude-*` name now gets its recognized metadata tokens (`thinking`, effort levels) stripped off the tail even when no catalog lists it.
  - Thinking suffixes on 4.7+ / Claude 5 models would have injected `thinking: {type: "enabled", budget_tokens: N}`, which those models reject with a 400 (`budget_tokens` was removed). The generation logic is inverted: only the 4.5-and-older generation gets `budget_tokens`; everything newer or unknown gets `thinking: {type: "adaptive"}`. `output_config.effort` is likewise no longer sent to the legacy generation, which rejects it.
  - `temperature`/`top_p`/`top_k` (Cursor sends `temperature` by default) are stripped for Opus 4.7+ and the Claude 5 family, where sampling params were removed and return a 400.
- The inverted word-order normalizer now recognizes the `fable` family name.

[1.4.2]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.4.2

## [1.4.1] - 2026-09-16

### Fixed

- **A client-side connection reset no longer kills the proxy.** When the tunnel edge or Cursor's backend drops its socket mid-request (e.g. a brief network blip), Node raises `Error: aborted` / `ECONNRESET` asynchronously with no request context to handle it on — an uncaught exception that took down the whole server, killing every other in-flight stream with it. The proxy now recognizes these disconnect errors (`ECONNRESET`, `EPIPE`, `ERR_STREAM_PREMATURE_CLOSE`, `aborted`), logs a one-line warning, and keeps serving; the dropped request itself is simply retried by the client. Any other uncaught error still crashes loudly as before.

[1.4.1]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.4.1

## [1.4.0] - 2026-09-16

### Changed

- **ngrok is now the default tunnel provider.** Bare `--tunnel` prefers ngrok when installed and falls back to cloudflared (missing binary *or* a failed ngrok start, e.g. no authtoken or the free-tier one-agent limit). Cloudflare quick tunnels (`*.trycloudflare.com`) are best-effort infrastructure with no SLA and were the main source of dropped long-lived streams; ngrok's edge holds streaming connections reliably. `--tunnel cloudflared` still forces cloudflared.

### Fixed

- **Streams no longer drop during long silent stretches.** Anthropic's SSE `ping` events are consumed by the OpenAI conversion, so during extended thinking or long tool-argument generation the client-facing stream went completely silent — and tunnels/Cursor's backend killed the "idle" connection. The proxy now emits an SSE comment heartbeat (`: keepalive`) after 15s without output (only at SSE frame boundaries, so passthrough streams can't be corrupted).
- **Streaming responses now send explicit anti-buffering headers** (`Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`), telling tunnels and reverse proxies not to buffer or compress the stream.
- **Keep-alive connection resets behind tunnels.** Node's HTTP server closes idle keep-alive connections after 5s by default; the tunnel agent pools and reuses connections, so every race lost to that timer surfaced as a reset — random slow or failed requests at the edge. `keepAliveTimeout` is now 120s (with `headersTimeout` at 125s).
- **Long streams no longer die at 5 minutes.** Node's default `requestTimeout` (300s) could tear down the socket mid-stream; it is now disabled for this single-user proxy.
- **Faster connections on Node 18 with broken IPv6.** Happy-eyeballs (`net.setDefaultAutoSelectFamily(true)`) is enabled when available, so dual-stack connections to `api.anthropic.com` race IPv6/IPv4 instead of stalling on a dead IPv6 path.

[1.4.0]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.4.0

## [1.3.0] - 2026-07-10

### Added

- **cloudflared tunnel support**: `--tunnel` now accepts a provider (`--tunnel cloudflared` / `--tunnel ngrok`). Bare `--tunnel` auto-selects cloudflared when installed (no account, no authtoken, no one-tunnel limit, no interstitial page) and falls back to ngrok. The cloudflared adapter waits for the tunnel's edge registration *and* for the `*.trycloudflare.com` hostname to actually resolve (checked via DNS-over-HTTPS) before reporting the URL — quick-tunnel DNS records take a few seconds to propagate and NXDOMAIN is negatively cached for 30 minutes, so a premature lookup used to break the tunnel for half an hour.

### Fixed

- **Chat requests no longer block on models.dev.** The model-catalog refresh is now stale-while-revalidate with single-flight and a 60s negative cache, and the fetch itself has a 3s timeout. Previously every cache expiry (5 min) and every cold start awaited an untimed fetch to models.dev on the request path — a slow or hung models.dev stalled chats for minutes.
- **Upstream deadlines and retries.** The Anthropic request now has a 30s response-headers timeout, streaming reads have a 90s idle watchdog, and transient failures (network errors, 408/429/5xx/529) are retried up to twice with backoff before any bytes reach the client.
- **Stale `content-length` no longer forwarded on non-streaming responses.** The proxy re-serializes a transformed body, so copying the upstream `content-length`/`transfer-encoding` headers could make clients hang waiting for bytes that never arrive.
- **Client disconnects propagate upstream.** Cancelling a request in the IDE now aborts the upstream Anthropic call instead of leaving it streaming into the void (burning rate limit and stacking connections on retries).
- **Single-flight OAuth refresh with a 30s pre-expiry buffer.** Concurrent requests at token expiry previously raced `refreshToken`; since Anthropic rotates refresh tokens, the losers could invalidate the stored credentials and force a manual re-login. Tokens are also cached in memory now, removing the credential-store round-trip (an HTTPS call on Upstash, a disk read locally) from every request.
- **Mid-stream failures are surfaced to the client** as an error SSE event plus `[DONE]` instead of a silent connection close that IDEs render as an endless spinner.

[1.3.0]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.3.0

## [1.2.2] - 2026-07-08

### Fixed

- Fixed silent content loss during streaming responses when a network read split a `data: {...}` SSE line mid-JSON (not on a newline boundary). This is common on longer responses and over tunneled connections (e.g. ngrok), and previously caused text or tool-call arguments to vanish from the response with no error surfaced anywhere — the stream would just appear to slow down and drop content. `processChunk` now buffers an incomplete trailing line across calls (`ConverterState.pendingLine`) instead of parsing partial JSON and silently discarding the parse failure. A new `flushPendingLine()` is invoked when the upstream stream ends to catch a final line that never received a trailing newline.

[1.2.2]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.2.2

## [1.2.1] - 2026-05-07

### Fixed

- Model names with dots as version separators (e.g. `claude-sonnet-4.6-medium`) are now normalised to hyphens before catalog matching so they resolve correctly.
- Model names with the version segment before the family name (e.g. `claude-4.6-sonnet-medium`, `claude-4-6-sonnet-medium`) are now reordered to canonical form (`claude-sonnet-4-6-medium`) before catalog matching. Classic single-digit names like `claude-3-opus` are left untouched.

[1.2.1]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.2.1

## [1.2.0] - 2026-05-06

### Added

- **Cursor model-name suffix support**: the proxy now recognises Cursor-style model name suffixes (`-thinking`, `-thinking-<effort>`, `-<effort>`) and maps them to the correct Anthropic API parameters before forwarding. Cursor 4.6+ blocks adding bare `claude-*` ids via a custom base URL; users register variant names (e.g. `claude-sonnet-4-6-thinking-xhigh`) and the proxy translates them transparently:
  - `thinking` suffix → `thinking: { type: 'adaptive' }` for 4.6/4.7 models; `thinking: { type: 'enabled', budget_tokens: N }` for older models.
  - Effort suffix (`low`, `medium`, `high`, `xhigh`, `max`) → `output_config.effort`.
  - Unknown suffix tokens are stripped with a warning log rather than causing a 400 error.
- `src/domain/proxy/model-name.ts` — pure `parseModelName` helper with longest-prefix match against the live model catalog (5-minute cache) and a committed static fallback list.
- `src/domain/proxy/extended-thinking.ts` — pure `applyThinkingAndEffort` helper encapsulating the 4.6/4.7-vs-older generation matrix.
- README FAQ section: "Cursor blocks `claude-*` names — use suffixes instead" with a quick-reference table.

### Fixed

- Requests from Cursor using thinking/effort model variants no longer receive a 400 error from Anthropic.

[1.2.0]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.2.0

## [1.1.0] - 2026-04-25

### Added

- New `cursor-claude models` command lists the Anthropic models you can plug into Cursor (or any OpenAI-compatible client). Three output modes:
  - default — human-readable table with model id, name, and release date
  - `--json` — OpenAI-shaped models payload, ideal for piping to `jq`
  - `--ids-only` — one model id per line, ideal for shell pipes
- The `start` banner now hints at the new command so users discover it without reading docs.

### Changed

- Extracted models.dev shaping into a pure domain helper (`src/domain/proxy/models.ts`) shared by the HTTP route and the new CLI command. No behavior change for existing `/v1/models` consumers.
- `CURSOR_CLAUDE_MODELS_URL` env var now overrides the upstream models.dev URL — used by the test suite to avoid touching the real network. End users normally never set it.

[1.1.0]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.1.0

## [1.0.1] - 2026-04-25

### Fixed

- `cursor-claude start --tunnel` now works on ngrok 3.x. The previous build passed `--web-addr`, `--log-format`, and `--log-level` as CLI flags; ngrok 3 only accepts `--web-addr` via the `NGROK_WEB_ADDR` env var (or its YAML config), and the `--log-format`/`--log-level` flags are silently ignored when `--log` is not set. The CLI now uses the env var only when port 4040 is busy, and otherwise stays out of ngrok's way.

[1.0.1]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.0.1

## [1.0.0] - 2026-04-24

### Added

- Initial npm-packaged release as `cursor-claude`: CLI (`login`, `start`, `status`, `logout`), local OpenAI-compatible proxy, OAuth to Anthropic, optional ngrok tunnel, file or Redis/Upstash credential storage.
- Vitest suite (unit, integration, CLI), GitHub Actions CI, and contributor documentation.

### Changed

- Project layout refactored toward hexagonal architecture (`src/domain`, `src/ports`, `src/adapters`, `src/http`) with Hono routes and injected dependencies.

### Credits

- Based on the earlier [Maol-1997/cursor-claude-connector](https://github.com/Maol-1997/cursor-claude-connector); not a GitHub fork. See README Credits.

[1.0.0]: https://github.com/maker-jr/cursor-claude/releases/tag/v1.0.0
