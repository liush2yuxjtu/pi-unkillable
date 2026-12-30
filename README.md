<img src="assets/icon.svg" width="64" height="64" alt="pi-unkillable icon">

# pi-unkillable

**Unkillable SSE silent-hang watchdog for [Pi Coding Agent](https://pi.dev) + standalone network-fix CLI (`pi-unkillable` / `pi-revive`) engineered so even a small local LLM can self-serve restoring a broken LLM connection.**

Zero runtime npm dependencies. Pure Node.js built-ins. Built for Pi 1.12.0.

## Why This Exists

LLM streaming sessions routinely freeze indefinitely on `Working...` without throwing an error:
- **HTTP 200 + keep-alive pings with no `message_start`** (`earendil-works/pi#10019`): response headers arrive, TCP stays alive, and `event: ping` resets idle socket timers while producing zero tokens.
- **Hung Codex/OpenAI SSE streams or unclosed 429/503 error bodies** (`earendil-works/pi#4945`).
- **Mid-stream TCP half-open silent hangs with no timeout** (`anthropics/claude-code#33949`).
- **Dead local proxy ports or broken `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` env vars** that silently kill both cloud APIs and loopback Ollama/LM Studio endpoints.

`pi-unkillable` solves both halves:
1. **Inside Pi (`./src/extension.ts`)**: catches silent SSE stalls automatically, aborts the hung stream cleanly via `ctx.abort()`, prunes empty aborted stubs, runs bounded jittered retry recovery, and exposes `/unkillable` + `network_diagnose`.
2. **Outside Pi (`pi-unkillable` / `pi-revive` CLI)**: works even when the LLM connection is completely dead, with a flat `STEP 1 -> STEP 2 -> IF EXIT_CODE==N` playbook right inside `pi-unkillable -h` and mandatory active read-back verification (`reset --verify`, `fallback`).

## Install

```bash
# Install into Pi Coding Agent
pi install npm:pi-unkillable

# Or try once without modifying settings
pi -e npm:pi-unkillable

# Install standalone CLI globally (exposes `pi-unkillable` and `pi-revive`)
npm install -g pi-unkillable
```

## Pi Extension Features

- **Silent-hang detection**: hooks `before_provider_request`, `after_provider_response`, `provider_stream_event`, `message_update`, `message_end`, `tool_execution_start`, `turn_end`, `agent_settled`, and `session_shutdown`.
- **Ping-immune progress tracking**: keep-alive `ping`, comment frames, `response.in_progress`, and empty OpenAI `delta: {}` chunks are counted as non-progress events and **never** reset the stall timer.
- **Tool-safe**: disarms immediately on `message_end` (assistant) and `tool_execution_start` so long-running `bash` or build tools are never falsely aborted.
- **Respects manual cancels**: only aborts initiated by the watchdog trigger bounded jittered retries; pressing `Escape` stops cleanly without auto-retry.
- **Silent in RPC / headless modes**: footer heartbeat (`ctx.ui.setStatus`) and background notifications run **only** when `ctx.hasUI && ctx.mode === "tui"`. Zero unsolicited `extension_ui_request` frames in `--mode rpc`, `-p`, or `--mode json`.
- **Slash command `/unkillable`**:
  - `/unkillable status` — watchdog config, stall/rescue counters, and last probe receipt
  - `/unkillable timeout <sec>` — update & persist stall timeout (default `45s`)
  - `/unkillable doctor [url]` — layered proxy, DNS, TCP/TLS, and HTTP check
  - `/unkillable reset [url]` — reset local watchdog/proxy state + active read-back verification
  - `/unkillable fallback [url]` — reset + verify primary and fallback endpoints (cloud + local Ollama/LM Studio)
  - `/unkillable on | off` — toggle watchdog
- **Custom tool `network_diagnose`**: lets Pi itself diagnose proxy/DNS/TLS/SSE issues and run verified local recovery (`doctor`, `probe`, `proxy`, `reset_verify`, `fallback`, `status`).

### Configuration

Precedence (lowest -> highest): defaults (`45s` timeout, `3` retries) -> persisted state (`$PI_CODING_AGENT_DIR/pi-unkillable-state.json`) -> env vars -> CLI flags / `/unkillable timeout`.

| Env Var / Flag | Default | Purpose |
|---|---|---|
| `PI_UNKILLABLE_TIMEOUT_SEC` / `--unkillable-timeout` | `45` | Stall threshold in seconds (also `PI_UNKILLABLE_TIMEOUT_MS`) |
| `PI_UNKILLABLE_MAX_RETRIES` / `--unkillable-max-retries` | `3` | Max automatic jittered retries per stall streak |
| `PI_UNKILLABLE_RETRY_BASE_MS` | `1200` | Base exponential backoff delay in ms |
| `PI_UNKILLABLE_RETRY_MAX_MS` | `12000` | Max backoff cap in ms |
| `PI_UNKILLABLE_ENABLED` | `true` | Set `false`/`0` to disable watchdog |

## Standalone CLI (`pi-unkillable` / `pi-revive`)

Run `pi-unkillable -h` (or `pi-revive -h`) to view the complete decision tree engineered for small local LLMs. Every subcommand supports `--json`.

### Stable Exit Codes

| Code | Name | Meaning |
|---:|---|---|
| `0` | `HEALTHY` | DNS, proxy, TLS/HTTP, and SSE probe verified OK |
| `1` | `DNS_OR_OFFLINE` | DNS lookup failed or network unreachable |
| `2` | `PROXY_OR_DEAD_PORT` | `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` error or dead proxy port |
| `3` | `TLS_OR_FIREWALL` | TLS handshake, cert error, TCP reset, or connection timeout |
| `4` | `AUTH_401_403` | Endpoint reachable, but HTTP 401/403 authentication rejected |
| `5` | `UPSTREAM_SSE_HANG` | HTTP 5xx/429 or HTTP 200 SSE silent hang (pings/silence, 0 deltas) |
| `6` | `RESET_STILL_FAILING` | Local reset completed, but active verification probe still failed |

### Quick Examples

```bash
# 1. Full layered audit
pi-unkillable doctor --json

# 2. Detect HTTP 200 ping-only SSE silent hang
pi-unkillable probe --url https://api.anthropic.com/v1/messages --sse --json

# 3. Reset stale state + bypass dead proxy + actively verify endpoint
pi-unkillable reset --verify --json

# 4. Apply printed proxy env fix in current shell (if dead proxy detected)
eval "$(pi-unkillable env-fix)"

# 5. Find a verified working fallback endpoint (cloud or local Ollama / LM Studio)
pi-unkillable fallback --json
```

## Pi 1.12.0 Prototype Findings

Before finalizing the watchdog, we prototyped abort and continuation behavior directly against Pi 1.12.0 (`pi --mode rpc --no-session -e ...`) using a mock Anthropic SSE server reproducing `earendil-works/pi#10019`:
1. **`ctx.abort()` tears down hung streams immediately**: when the watchdog fired at 600ms into a 200 + ping-only stream, the server observed HTTP response socket close at 598ms.
2. **Anthropic `event: ping` is filtered inside `@earendil-works/pi-ai`**: `iterateAnthropicEvents()` skips non-message SSE events before `provider_stream_event`, so `after_provider_response(200)` fires followed by complete silence. Arming on both `before_provider_request` and `after_provider_response` catches both filtered pings and passed-through empty deltas.
3. **`turn_end` vs `agent_settled` continuation**: Pi treats `outcome === "aborted"` in `turn_end` as a hard exit (ignoring `continue: true`), while still committing `context_edit` drafts. Pruning empty aborted stubs in `turn_end` and triggering bounded jittered retries via `pi.sendMessage(..., { triggerTurn: true })` from `agent_settled` recovers cleanly on Request 2.

## License

MIT
