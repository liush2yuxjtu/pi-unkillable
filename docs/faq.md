# pi-unkillable FAQ & Troubleshooting Playbook

Deep answers for exact error signatures, SSE silent-hang recovery, standalone dead-network fallback workflows, and weak-local-LLM (`7B–14B`) self-service recovery.

---

## 1. SSE Silent Hangs & `Working...` Freezes

### Q: Why is Pi stuck on `Working...` with no streamed text, no tool call, and no error?

This is a classic **semantic SSE stall** documented in [`earendil-works/pi#4945`](https://github.com/earendil-works/pi/issues/4945) (`+36`, 88 comments) and [`earendil-works/pi#10019`](https://github.com/earendil-works/pi/issues/10019) (`+7`, 11 comments).

Three upstream patterns cause it:
1. **`HTTP 200 OK` + SSE `ping` frames without `message_start`:** The HTTP connection succeeds and sends periodic keep-alive comments or `ping` events, so the OS TCP stack and Node `fetch` treat the stream as active—even though zero model output ever arrives.
2. **Headers delivered with a stalled body:** Response headers arrive (including `429`/`503` or `200`), and the body stream hangs open without closing or sending a payload.
3. **Half-open TCP socket behind a VPN, corporate proxy, or Wi-Fi handoff:** The remote end dropped the connection, but the local socket never received a `FIN`/`RST`.

**Fix:**
```bash
pi install npm:pi-unkillable
```
`pi-unkillable` hooks `before_provider_request`, `after_provider_response`, and `provider_stream_event` to measure time since the last **real content or tool-call delta**. If the stream stalls past the configured threshold (default `45s`), it calls `ctx.abort()` cleanly and runs a bounded jittered retry.

---

### Q: How do I fix Anthropic `HTTP 200` + `pings` with no `message_start` (especially at `:00/:30` UTC)?

In [`earendil-works/pi#10019`](https://github.com/earendil-works/pi/issues/10019), Pi users on Anthropic subscription OAuth reported sessions freezing right after response headers arrive—receiving `200 + pings` with no `message_start`—forcing them to hit `Esc` manually (`@akurdunkar`: *"14 turns aborted by hand"*).

`pi-unkillable` treats a `200` stream with keep-alive pings and zero semantic deltas past the stall timeout as a retryable silent hang:
1. The watchdog ignores ping-only heartbeats when resetting its progress timer.
2. Once the stall timeout expires (default `45s`), `pi-unkillable` triggers `ctx.abort()`.
3. It retries with bounded jittered backoff so transient `:00/:30` UTC congestion recovers without manual intervention.
4. In interactive TUI sessions, the footer status (`ctx.ui.setStatus`) increments the stall-rescue counter so you can see every automatic recovery.

---

### Q: Why does SSE streaming hang indefinitely with no timeout in Claude Code, Codex CLI, or Pi?

As analyzed in [`anthropics/claude-code#33949`](https://github.com/anthropics/claude-code/issues/33949) (`+24`, 40 comments), HTTP client defaults often guard initial connection establishment but omit a semantic idle timeout once an `event-stream` response starts.

- **If you use Pi Coding Agent:** Install the Pi extension (`pi install npm:pi-unkillable`) for automatic in-session SSE abort + jittered retry.
- **If you use Claude Code, Codex CLI, Cline, OpenCode, or another coding agent:** Use the standalone CLI (`npx pi-unkillable -h` or `npm i -g pi-unkillable`) to isolate whether your freeze is caused by DNS, a dead local proxy port, a TLS/firewall block, `401`/`403` auth expiry, or an upstream SSE hang—and run `pi-unkillable reset --verify` to clear broken local proxy/network state with live proof.

---

### Q: What if I use a slow reasoning model that thinks for more than 45 seconds before outputting text?

If your provider buffers long reasoning chains before emitting the first thinking/text delta, raise the stall timeout inside Pi with:

```text
/unkillable timeout 120
```

Check your active threshold and rescue count at any time with:

```text
/unkillable status
```

---

## 2. Standalone Network-Fix CLI & Verified Manual Fallback

### Q: What is a coding agent dead-network fallback CLI, and how does `pi-unkillable reset --verify` work?

When a coding agent loses LLM connectivity mid-session, running ad-hoc `curl` checks or blindly unsetting environment variables often leaves half-fixed state behind.

`pi-unkillable reset --verify` (and `pi-unkillable fallback`) enforces a **reset-then-prove** contract:
1. **Deterministic local reset:** Clears/resets local watchdog state, bypasses dead proxy variables, and emits safe POSIX shell cleanup commands (`shell_fix` / `pi-unkillable env-fix`).
2. **Active read-back verification probe:** Probes the configured LLM endpoint(s) (`--target openai|anthropic|google|ollama|lmstudio|all`, or custom `--url`) after the reset—with optional `--sse` to require at least one real content/tool delta.
3. **Fail-closed exit code:** Returns exit code `0` and JSON `"verified": true` **only** if the post-reset probe actually succeeds. If connectivity is still broken, it returns exit code `6` (`RESET_STILL_FAILING`) and reports `failing_layer` and `recommended_command`.

```bash
# Run full layered diagnostic audit
pi-unkillable doctor --json

# Run deterministic reset + active verification probe
pi-unkillable reset --verify --json

# Test an endpoint specifically for HTTP 200 ping-only SSE stalls
pi-unkillable probe --url https://api.anthropic.com/v1/messages --sse --json

# Probe a local Ollama or LM Studio fallback endpoint
pi-unkillable fallback --target ollama --json
```

---

### Q: What network layers does `pi-unkillable` check?

`pi-unkillable` inspects the network stack from bottom to top via `doctor`, `proxy`, and `probe` so the first failing layer is pinpointed immediately:

1. **DNS resolution** (`exit 1` `DNS_OR_OFFLINE`): Verifies hostname resolution and detects offline interfaces or broken VPN split-DNS.
2. **Proxy environment audit** (`exit 2` `PROXY_OR_DEAD_PORT`): Audits `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` for scheme mismatches, conflicting uppercase/lowercase overrides, and dead local proxy ports (for example, a proxy tool that exited while `HTTPS_PROXY=http://127.0.0.1:7890` remained exported in your shell). Use `pi-unkillable env-fix` or the JSON `shell_fix` field to print safe POSIX shell commands to clear broken proxy vars.
3. **TLS / HTTPS handshake** (`exit 3` `TLS_OR_FIREWALL`): Detects TLS handshake failures, custom corporate CA mismatches, TCP resets, and firewall timeouts.
4. **Auth status** (`exit 4` `AUTH_401_403`): Distinguishes `HTTP 401`/`403` authentication/token failures from network outages so neither the human nor an autonomous agent wastes retries on expired credentials (instructs human to fix API key or run `pi /login`).
5. **Upstream SSE liveness / `5xx`** (`exit 5` `UPSTREAM_SSE_HANG`): Detects upstream `5xx`/`429` errors and `HTTP 200` SSE streams (`--sse`) that stall with pings/silence and 0 real deltas.

---

### Q: Why are there two binary names (`pi-unkillable` and `pi-revive`)?

Both binaries invoke the exact same `./bin/pi-unkillable.mjs` CLI. `pi-unkillable` matches the npm package name for discoverability and `npx pi-unkillable -h`; `pi-revive` is a fast, memorable alias for typing in a panicked terminal when your agent freezes.

---

## 3. Weak Local LLM (`7B–14B`) Self-Recovery Workflow

### Q: Why is `pi-unkillable -h` designed specifically for weak 7B–14B local LLMs?

When your primary cloud API is unreachable, the fallback agent trying to fix your environment is frequently a small local model (such as a 7B–14B Qwen, Llama, Mistral, or Gemma model running in Ollama or LM Studio).

Weak local models struggle with verbose UNIX manpages: they hallucinate flags, misread prose warnings, and repeat failing commands indefinitely. `pi-unkillable -h` solves this by putting a **flat, deterministic decision tree** directly into the `-h` output:
- Fixed step sequence (`STEP 1 -> STEP 2 -> IF EXIT_CODE==N RUN ...`).
- `--json` available on every subcommand for clean, structured parsing.
- Stable numeric exit codes `0` through `6`, including a hard stop rule on exit code `4` (`auth`) and exit code `6` (`reset_failed`) so the model stops looping and escalates cleanly.

### Q: How should I prompt a local fallback LLM to use `pi-unkillable`?

Give the local model one single instruction:

```text
Run `pi-unkillable -h` first. Follow the exact STEP 1 -> STEP 2 decision tree using `--json` and exit codes 0..6. Do not invent flags. Stop and report the JSON output if exit code is 4 or 6.
```

Because the entire decision table lives in `pi-unkillable -h`, you do not need to paste a long system prompt or keep separate runbooks in sync.

---

## 4. Pi Extension Operations, Comparisons & Hygiene

### Q: How is `pi-unkillable` different from `pi-hang-guard`, `pi-simple-timeout`, or `pi-watchdog-supervisor`?

They solve different failure layers and complement each other:

- **`pi-unkillable`** guards **LLM provider SSE streams** (`HTTP 200 + pings` / silent hangs) and ships a **standalone network-fix CLI** (`DNS` / `proxy` / `TLS` / `SSE` + `reset --verify`).
- **`pi-hang-guard`** (`1,044` downloads/mo) and **`pi-simple-timeout`** guard **hung foreground bash commands** (e.g., silent builds or stuck CLI tools).
- **`pi-watchdog-supervisor`** (`144` downloads/mo) supervises **sub-agent loops** via `/watchdog`.

In an npm supply audit of all **16,181 `pi-package` packages** (December 30, 2026), `0` competing packages monitored LLM SSE silent hangs. You can safely install `pi-unkillable` alongside `pi-hang-guard` or `pi-watchdog-supervisor`.

---

### Q: Does `pi-unkillable` work safely under `--mode rpc`, CI pipelines, or ACP hosts?

Yes. Users in [`earendil-works/pi#10019`](https://github.com/earendil-works/pi/issues/10019) specifically noted running Pi under ACP hosts (`@codyhatch`: *"Pi runs under an ACP host here, but the hang is in Pi's request"*).

`pi-unkillable` guards all UI status rendering behind `ctx.hasUI`:
- In interactive TUI mode: displays a live footer heartbeat and stall-rescue counter via `ctx.ui.setStatus`.
- In `--mode rpc`, headless CI, or ACP hosts (`!ctx.hasUI`): runs the SSE stall watchdog and retry logic silently with zero blocking UI prompts or terminal escape noise.

---

### Q: Will installing `pi-unkillable` trigger Pi host-dependency warnings or pull heavy npm dependencies?

No:
- `pi-unkillable` has **zero runtime npm dependencies** (pure Node.js built-ins).
- All Pi host-provided packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`, `typebox`) are declared strictly under `peerDependencies: "*"` per Pi 1.12+ package hygiene rules—never installed in `dependencies` or bundled in the tarball.

---

### Q: What is the `network_diagnose` tool in Pi?

When `pi-unkillable` is loaded as a Pi extension, it registers the `network_diagnose` custom tool supporting six actions: `doctor`, `probe`, `proxy`, `reset_verify`, `fallback`, and `status` (with optional `url`, `target`, `sse`, `timeout_ms`, `sse_timeout_ms`, and `fallback_urls`). Instead of guessing why an API call or stream stalled, the agent can invoke `network_diagnose` directly and act on verified JSON results.
