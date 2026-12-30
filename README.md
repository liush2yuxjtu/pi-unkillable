<p align="left">
  <img src="assets/icon.svg" width="56" height="56" alt="pi-unkillable icon">
</p>

# pi-unkillable

**Stop coding agents from freezing on `Working...` forever.**

An LLM SSE silent-hang watchdog for [Pi Coding Agent](https://pi.dev), paired with a zero-dependency standalone network-fix CLI (`pi-unkillable` / `pi-revive`) and a deterministic `-h` recovery playbook engineered so even a weak 7B–14B local LLM can diagnose and restore dead agent networks on its own.

`MIT License` · `0 Runtime Dependencies` · `Pi 1.12+ Extension + Standalone CLI` · `Binaries: pi-unkillable, pi-revive`

![pi-unkillable preview](./assets/preview.png)

---

## Install in 5 Seconds

### Option A — Inside Pi Coding Agent (SSE Watchdog + `/unkillable` + `network_diagnose` tool)

```bash
pi install npm:pi-unkillable
```

Try it for a single session without modifying your Pi settings:

```bash
pi -e npm:pi-unkillable
```

### Option B — Standalone CLI (Works with Pi, Claude Code, Codex CLI, Cline, Ollama, LM Studio)

No Pi installation required. Runs on pure Node.js built-ins:

```bash
# Print the flat, weak-LLM-friendly diagnostic & recovery decision tree
npx pi-unkillable -h

# Or install globally (provides both `pi-unkillable` and `pi-revive`)
npm i -g pi-unkillable
pi-revive -h
```

---

## If You've Ever Stared at `Working...` for 10 Minutes

Standard HTTP and TCP timeouts **do not catch modern LLM SSE hangs**.

When an upstream provider returns `HTTP 200 OK` and sends periodic SSE keep-alive `ping` frames — or leaves a TCP socket half-open behind a flaky VPN or stale proxy — the connection stays technically "alive". No error is thrown. Your coding agent spins on `Working...` forever until you notice and mash `Esc` by hand.

This is one of the highest-friction reliability failures across terminal coding agents, verified from open GitHub issue reports:

- **[`earendil-works/pi#4945`](https://github.com/earendil-works/pi/issues/4945)** (`+36` reactions, 88 comments) — *openai-codex Connection Reliability Issues*
  > *"openai-codex / gpt-5.5 sometimes leaves the interactive TUI stuck on `Working...` with no streamed text, no tool call, and no visible error. The only way to recover is pressing Escape, which records an aborted assistant turn."* — `@liushuaiiu`
- **[`earendil-works/pi#10019`](https://github.com/earendil-works/pi/issues/10019)** (`+7` reactions, 11 comments) — *Anthropic subscription requests hang at `:00/:30` UTC with `200 + pings` and no `message_start`*
  > *"headers arrive, then nothing the agent can see until Escape. I went through my sessions for Oct 11–21: **14 turns aborted by hand**."* — `@akurdunkar`
  > *"a 200 with pings but no `message_start` is effectively a hung stream, and treating it as a retryable error is the right call so the agent loop can recover."* — `@XinwangTao`
- **[`anthropics/claude-code#33949`](https://github.com/anthropics/claude-code/issues/33949)** (`+24` reactions, 40 comments) — *SSE streaming hangs indefinitely (no timeout) + ESC cannot fully cancel*
  > *"After yet another day of babysitting Claude Code and pressing ESC every few minutes to revive a hung agent..."* — `@kolkov`
  > *"Chat freezes with no error anywhere."* — `@wse02123`

Across all **16,181 `pi-package` packages** on npm (audited December 30, 2026), **0 existing packages** monitored LLM SSE silent hangs. Existing watchdog packages watch bash commands or sub-agents — none guard the LLM provider stream itself or ship a verified network-fix CLI.

---

## How `pi-unkillable` Compares

| Capability | `pi-unkillable` | `pi-hang-guard` *(1,044/mo)* | `pi-watchdog-supervisor` *(144/mo)* | Stock CLI *(Pi / Claude Code / Codex)* |
|---|:---:|:---:|:---:|:---:|
| Detects `HTTP 200` + SSE `ping`-only hangs (no `message_start` / delta) | **Yes** | No | No | No |
| Auto-aborts stalled LLM stream + bounded jittered retry | **Yes** | No | No | No (manual `Esc`) |
| Standalone network-fix CLI (`DNS` / `proxy` / `TLS` / `SSE`) | **Yes** | No | No | No |
| Verified post-reset probe (`reset --verify`) before reporting success | **Yes** | No | No | No |
| Weak 7B–14B local-LLM `-h` decision tree + `--json` + stable exit codes | **Yes** | No | No | No |
| Live TUI heartbeat & rescue counter (silent in `--mode rpc` / headless) | **Yes** | Partial | Partial | No |
| Watches hung bash commands | Pair with `pi-hang-guard` | **Yes** | No | Optional tool timeout |
| Supervises sub-agent loops | Pair with `pi-watchdog-supervisor` | No | **Yes** | No |
| Zero runtime npm dependencies | **Yes** | Varies | Varies | N/A |

> **Composable by design:** `pi-unkillable` guards your **LLM SSE stream and network layer**. Keep `pi-hang-guard` or `pi-simple-timeout` for runaway shell commands, and `pi-watchdog-supervisor` for sub-agent loops.

---

## Two Layers of Survival

### 1. Semantic LLM SSE Watchdog (Pi Extension)

When installed in Pi, `pi-unkillable` hooks the provider lifecycle (`before_provider_request`, `after_provider_response`, `provider_stream_event`, `turn_end`, `agent_settled`, `session_shutdown`):

- **Payload-aware stall timer:** Resets only on meaningful stream progress (text, thinking, or tool-call deltas) — **not** on empty `HTTP 200` headers or SSE `ping` keep-alive frames.
- **Clean abort + bounded jittered retry:** When a stream stalls past the threshold (default `45s`, configurable via `/unkillable timeout <sec>`), `pi-unkillable` fires `ctx.abort()` and retries with bounded jittered backoff instead of freezing forever.
- **Live footer telemetry (TUI-safe & RPC-silent):** Renders a lightweight heartbeat and stall-rescue counter via `ctx.ui.setStatus`. Automatically stays silent and non-blocking when `!ctx.hasUI` or running under `--mode rpc` / ACP hosts.
- **In-agent recovery tool:** Registers the `network_diagnose` custom tool and `/unkillable` slash command so both you and the agent can run verified diagnostics mid-session.

### 2. Standalone Network-Fix CLI + Verified Manual Fallback (`pi-unkillable` / `pi-revive`)

When the network itself breaks — dead VPN split-DNS, orphaned `HTTPS_PROXY=http://127.0.0.1:7890` pointing at a closed port, corporate TLS interception, or upstream SSE blackholes — run `pi-unkillable` (or its short alias `pi-revive`) directly from any terminal or coding agent:

- **Layered diagnosis:** Checks DNS resolution, proxy environment conflicts (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, dead local proxy ports), TLS/HTTPS reachability to LLM providers (OpenAI, Anthropic, Google, local Ollama/LM Studio, or custom `--url`), and stalled local watchdog state.
- **Verified manual fallback (`reset --verify` / `fallback`):** Performs a deterministic reset of local connection, proxy-override, environment, and watchdog state — then **runs an active read-back probe** against the target endpoint(s). `pi-unkillable` never claims recovery unless the post-reset probe actually succeeds; if it still fails, it exits `6` and names the exact failing layer.

---

## Engineered for Weak 7B–14B Local LLMs (`-h` Recovery Playbook)

When your frontier cloud model freezes because your proxy or DNS died, the only model still reachable may be a **small 7B–14B local model** (Ollama / LM Studio / llama.cpp).

Small models fail on prose manpages: they invent flags, guess whether a fix worked, and loop infinitely on `401` auth errors. `pi-unkillable -h` is written specifically as a **flat, zero-ambiguity execution playbook** right inside `-h`:

```text
STEP 1 — DIAGNOSE CURRENT NETWORK AND ENDPOINT:
  pi-unkillable doctor --json
  (target one endpoint: pi-unkillable doctor --url <URL> --json)
  (test SSE ping hang:  pi-unkillable probe --url <URL> --sse --json)

STEP 2 — READ EXIT CODE AND RUN EXACT MATCHING ACTION:
  IF EXIT_CODE == 0 -> NETWORK HEALTHY. STOP. Resume normal work.
  IF EXIT_CODE == 1 -> DNS OR OFFLINE -> RUN: pi-unkillable fallback --json
  IF EXIT_CODE == 2 -> DEAD PROXY PORT -> RUN: pi-unkillable reset --verify --json
                       (then run JSON "shell_fix" to unset dead proxy vars)
  IF EXIT_CODE == 3 -> TLS / FIREWALL  -> RUN: pi-unkillable reset --verify --json
  IF EXIT_CODE == 4 -> AUTH (401/403)  -> DO NOT RESET NETWORK. Ask human to run `pi /login`.
  IF EXIT_CODE == 5 -> SSE HANG / 5XX  -> RUN: pi-unkillable reset --verify --url <URL> --sse --json
  IF EXIT_CODE == 6 -> RESET FAILED    -> Read JSON "failing_layer" & run `pi-unkillable fallback --json`

STEP 3 — NEVER CLAIM RECOVERY WITHOUT EXIT_CODE == 0 AND "verified": true
```

### Deterministic Exit Code Table

Every CLI subcommand supports `--json` for machine-parseable output and maps failures to a fixed exit code:

| Exit Code | Exit Name | Meaning | Deterministic Action |
|---:|---|---|---|
| `0` | `HEALTHY` | DNS, proxy, TLS/HTTP, and SSE probe verified OK | Stop and resume normal agent turn |
| `1` | `DNS_OR_OFFLINE` | DNS lookup failed or network unreachable | Run `pi-unkillable fallback --json`; stop if still failing |
| `2` | `PROXY_OR_DEAD_PORT` | Proxy env mismatch or dead/refused local proxy port | Run `pi-unkillable reset --verify --json` + JSON `shell_fix` |
| `3` | `TLS_OR_FIREWALL` | TLS handshake, cert error, TCP reset, or timeout | Run `pi-unkillable reset --verify --json`, else `fallback --json` |
| `4` | `AUTH_401_403` | Endpoint reachable, but HTTP `401` / `403` auth error | Do NOT reset network; tell human to fix key or run `pi /login` |
| `5` | `UPSTREAM_SSE_HANG` | HTTP `5xx`/`429` or HTTP `200` SSE ping-only hang (0 deltas) | Run `pi-unkillable reset --verify --url <URL> --sse --json` |
| `6` | `RESET_STILL_FAILING` | Local reset ran, but active verification probe still failed | Read JSON `failing_layer` & run `pi-unkillable fallback --json` |

### Verified Manual Fallback Example

```bash
# 1. Inspect the flat recovery decision tree (safe for weak local LLMs)
pi-unkillable -h

# 2. Run layered diagnosis across proxy env, DNS, TLS, HTTP/SSE, and watchdog state
pi-unkillable doctor --json

# 3. Test an endpoint specifically for HTTP 200 ping-only SSE stalls
pi-unkillable probe --url https://api.anthropic.com/v1/messages --sse --json

# 4. Run deterministic network reset AND active read-back verification
pi-unkillable reset --verify --json

# 5. Reset + actively probe primary and fallback targets (cloud + Ollama / LM Studio)
pi-unkillable fallback --target all --json
```

---

## Commands & Tool Reference

### Inside Pi (`/unkillable`)

| Command | Action |
|---|---|
| `/unkillable status` | Show watchdog status, stall threshold, active heartbeat, last probe, and stall-rescue counters |
| `/unkillable timeout <sec>` | Update the SSE silent-stall threshold in seconds (default `45`) |
| `/unkillable doctor [url]` | Run full proxy / DNS / TLS / HTTP network diagnosis |
| `/unkillable reset` | Reset watchdog state, clear dead proxy overrides, and verify endpoint |
| `/unkillable fallback [url]` | Reset + actively verify primary and fallback LLM endpoints |
| `/unkillable on` / `/unkillable off` | Enable or pause the SSE silent-hang watchdog on demand |

### Pi Custom Tool

- **`network_diagnose`** — Exposed to the Pi agent with structured actions (`doctor`, `probe`, `proxy`, `reset_verify`, `fallback`, `status`) plus optional `url`, `target`, `sse`, `timeout_ms`, `sse_timeout_ms`, and `fallback_urls` so the model itself can run verified diagnostics and recovery.

### Standalone CLI (`pi-unkillable` / `pi-revive`)

All commands support `--json`, `--url <URL>`, `--target <openai|anthropic|google|ollama|lmstudio|all>`, `--sse`, `--timeout <MS>`, `--sse-timeout <MS>`, and `--bypass-proxy`.

| Command | Purpose |
|---|---|
| `pi-unkillable -h` | Print the weak-local-LLM flat recovery decision tree and exit-code table |
| `pi-unkillable doctor [--url <url>] [--json]` | Full layered audit: proxy env -> DNS -> TCP/TLS -> HTTP/SSE -> watchdog state |
| `pi-unkillable probe --url <url> [--sse] [--json]` | Active endpoint probe (`--sse` requires a real content/tool delta to catch ping-only hangs) |
| `pi-unkillable proxy [--json]` | Audit `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` and test proxy port liveness |
| `pi-unkillable reset --verify [--json]` | Clear stale watchdog state, bypass dead proxy, and prove recovery via active read-back probe |
| `pi-unkillable fallback [--fallback-url <url>] [--json]` | Reset + actively probe primary & fallback endpoints (cloud + Ollama / LM Studio) |
| `pi-unkillable status [--json]` | Show persisted watchdog config, stall rescue stats, and last probe result |
| `pi-unkillable env-fix [--json]` | Print safe POSIX shell commands to fix dead proxy / `NO_PROXY` env vars |
| `pi-revive ...` | Short binary alias identical to `pi-unkillable` |

---

## Frequently Asked Questions (FAQ)

### Why is Pi stuck on `Working...` with no streamed text or error?
This typically happens when the LLM provider returns HTTP response headers (`200 OK`) and either emits only SSE `ping` keep-alive frames without `message_start` (`earendil-works/pi#10019`), leaves an error body open after headers (`earendil-works/pi#4945`), or sits on a TCP half-open socket. Because bytes or headers arrived, generic socket timeouts never trip. Installing `pi-unkillable` monitors real content/tool deltas and automatically aborts and retries stalled turns.

### How do I fix Anthropic `HTTP 200` with SSE `pings` and no `message_start`?
Install `pi-unkillable` via `pi install npm:pi-unkillable`. Its SSE watchdog ignores keep-alive `ping` frames when evaluating stream liveness: if no `message_start` or content/tool delta arrives within the stall window (default `45s`), `pi-unkillable` calls `ctx.abort()` and retries with bounded jittered backoff—eliminating manual `Esc` rescues.

### Why does SSE streaming hang indefinitely with no timeout in coding agents?
As documented in `anthropics/claude-code#33949` and `earendil-works/pi#4945`, streaming LLM clients often wait indefinitely on an open `text/event-stream` response without a semantic per-delta watchdog. Even when you use Claude Code, Codex CLI, or Cline outside Pi, you can run `npx pi-unkillable -h` and `pi-unkillable reset --verify` to diagnose whether a dead proxy port, DNS drop, TLS firewall, or upstream SSE stall caused the freeze.

### What is a coding agent dead-network fallback CLI, and how does `reset --verify` work?
When an agent's cloud connection dies mid-task, blind retries burn time without fixing broken local proxy variables or stale state. `pi-unkillable reset --verify` resets local connection/proxy-override/watchdog state and immediately runs an active verification probe against the LLM endpoint(s). It only exits `0` when the live read-back probe passes; otherwise it exits `6` and identifies the exact failing layer (`DNS`, `proxy`, `TLS`, `auth`, or `upstream SSE`).

### Why is `pi-unkillable -h` built for weak 7B–14B local LLMs?
During a network outage, your fallback model is often a local 7B–14B model running on Ollama or LM Studio. By embedding a flat `STEP 1 -> STEP 2 -> IF EXIT_CODE==N` playbook directly in `-h`, pairing every command with `--json`, and guaranteeing fixed exit codes `0`–`6`, even small local models can self-diagnose and verify recovery without hallucinating flags or looping on `401`/`403` errors.

### Does `pi-unkillable` interfere with `--mode rpc`, headless runs, or ACP hosts?
No. `pi-unkillable` checks `ctx.hasUI` before rendering footer telemetry via `ctx.ui.setStatus`, remaining completely silent and non-blocking in `--mode rpc`, CI, and ACP host environments.

Read the full troubleshooting guide in **[`docs/faq.md`](./docs/faq.md)** or grab the machine-readable overview in **[`llms.txt`](./llms.txt)**.

---

## Package Hygiene

- **Zero runtime npm dependencies:** Uses only Node.js built-in modules for fast installs and minimal supply-chain risk.
- **Strict Pi 1.12+ peer dependency compliance:** Declares host-provided packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`, `typebox`) strictly under `peerDependencies: "*"` — never bundled in `dependencies`, eliminating Pi host-dependency warnings.

## License

MIT © [liush2yuxjtu](https://github.com/liush2yuxjtu/pi-unkillable)
