# `pi-unkillable` Launch Kit & Merge Guide

> **DRAFTS ONLY — DO NOT AUTO-POST.**
> Every external post, GitHub issue comment, `gh repo create`, and `npm publish` action below requires explicit human review and approval before execution.

---

## (a) X / Twitter Drafts

### Option 1 — 5-Post Viral Thread (All posts verified `<= 280` chars; attach `./assets/preview.png` to Post 1)

**Post 1 (Hook + Visual):**
> Stared at `Working...` in a coding agent for 10 min before realizing it froze? Standard HTTP timeouts can't save you.
>
> Built `pi-unkillable` (MIT, 0 deps): LLM SSE silent-hang watchdog for Pi + standalone network-fix CLI for weak 7B-14B local LLMs. 🧵👇 `[attach assets/preview.png]`

**Post 2 (The Hidden Bug — Verified Issue Reports):**
> Providers return HTTP 200 + SSE `ping` keep-alives with no `message_start`—so sockets look "alive" while your agent freezes:
>
> • pi#4945 (+36, 88 cmt): stuck on `Working...`
> • pi#10019 (+7, 11 cmt): "14 turns aborted by hand"
> • claude-code#33949 (+24, 40 cmt): no SSE timeout

**Post 3 (Supply Gap):**
> Audited all 16,181 `pi-package` packages on npm:
> • `pi-hang-guard` (1,044/mo) & `pi-simple-timeout` watch bash only
> • `pi-watchdog-supervisor` (144/mo) watches sub-agents only
> • 0 packages watched LLM SSE hangs
>
> `pi-unkillable` aborts ping-only stalls (>45s) + jitter-retries.

**Post 4 (Weak 7B–14B Local-LLM `-h` Playbook):**
> When cloud APIs die (VPN DNS or dead `HTTPS_PROXY`), your fallback may be a local 7B-14B model.
>
> `pi-unkillable -h` (`pi-revive`) puts a flat decision tree in `-h`, `--json` everywhere, fixed exits 0..6, and `reset --verify` (active read-back probe before claiming recovery).

**Post 5 (Instant Install + Repo):**
> Try it in 5 seconds (MIT, 0 runtime deps):
>
> Pi Coding Agent:
> `pi install npm:pi-unkillable`
>
> Standalone CLI (Pi, Claude Code, Codex CLI, Cline, Ollama, LM Studio):
> `npx pi-unkillable -h`
>
> Code, FAQ & `llms.txt`: https://github.com/liush2yuxjtu/pi-unkillable

### Option 2 — Single Post (Verified `<= 280` chars; attach `./assets/preview.png`)

> Agents stuck on Working... (HTTP 200 + SSE pings)?
>
> pi-unkillable (MIT, 0 deps): SSE hang watchdog for Pi + standalone reset --verify CLI with a 7B-14B local-LLM -h tree.
>
> pi install npm:pi-unkillable
> npx pi-unkillable -h
> https://github.com/liush2yuxjtu/pi-unkillable

---

## (b) Show HN Draft

**Title (77 chars):**
`Show HN: Pi-unkillable – SSE silent-hang watchdog + local-LLM network-fix CLI`

**URL:**
`https://github.com/liush2yuxjtu/pi-unkillable`

**First Comment:**
> Hi HN, I built `pi-unkillable` after running into one of the most annoying failure modes in terminal coding agents: the agent gets stuck on `Working...` forever with no text, no tool call, and no error until you manually press `Esc`.
>
> What actually happens on the wire (well documented in `earendil-works/pi#4945`, `earendil-works/pi#10019`, and `anthropics/claude-code#33949`) is that the server returns `HTTP 200 OK` and sends periodic SSE keep-alive `ping` events without ever sending `message_start` or content deltas—or a VPN/proxy drops the connection half-open. Because the socket is still open or receiving pings, standard TCP/HTTP read timeouts never fire.
>
> Before building this, I checked all 16,181 `pi-package` packages on npm: existing watchdogs (`pi-hang-guard`, `pi-simple-timeout`, `pi-watchdog-supervisor`) watch bash commands or sub-agents, but none monitored LLM SSE provider streams.
>
> `pi-unkillable` ships two pieces in one zero-dependency MIT Node.js package:
>
> 1. **Pi Coding Agent extension (`pi install npm:pi-unkillable`)**: Hooks Pi's provider lifecycle (`before_provider_request`, `after_provider_response`, `provider_stream_event`), tracks meaningful content/tool deltas rather than ping bytes, triggers clean `ctx.abort()` + bounded jittered retry after a configurable stall threshold (default 45s), exposes `/unkillable` and `network_diagnose`, and stays completely silent in `--mode rpc` / headless runs.
> 2. **Standalone network-fix CLI (`npx pi-unkillable -h`, alias `pi-revive`)**: Works with any coding agent (Claude Code, Codex CLI, Cline, Ollama, LM Studio, or custom `--url`). It audits DNS, proxy env conflicts/dead local ports (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`), TLS, auth (`401`/`403`), and SSE stalls. Running `pi-unkillable reset --verify` resets local proxy/watchdog state and immediately runs an active read-back probe—never reporting success unless the live probe actually passes.
>
> One design detail I'd love feedback on: when cloud connectivity dies, the only model still answering may be a small 7B–14B local model. Weak models tend to invent flags when given traditional manpages, so `pi-unkillable -h` prints a flat `STEP 1 -> STEP 2 -> IF EXIT_CODE==N` decision tree with `--json` output and fixed exit codes `0..6` (including a hard stop on `4` auth errors so it won't retry-loop on expired keys).
>
> Curious what edge cases you've hit with corporate TLS proxies, split-DNS VPNs, or long-thinking reasoning models!

---

## (c) Reddit Drafts

### 1. `r/ClaudeAI`
**Title:** `I built a zero-dep CLI (pi-unkillable) to diagnose & verify recovery from infinite SSE "Working..." hangs and dead proxy states`

**Body:**
> If you've hit the infinite SSE hang issue (`anthropics/claude-code#33949`, where streaming stalls with no error and you end up babysitting `Esc` every few minutes) or had sessions freeze after a VPN/proxy drop, I put together an open-source MIT tool that might help: https://github.com/liush2yuxjtu/pi-unkillable
>
> Quick clarity on what works where:
> - **For Claude Code / Codex CLI / any terminal agent:** Use the standalone CLI (`npx pi-unkillable -h` or `npm i -g pi-unkillable`, alias `pi-revive`). It checks DNS, stale/dead local proxy ports (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`), TLS handshakes, `401`/`403` auth errors, and upstream SSE reachability, all with `--json` and fixed exit codes `0..6`. Running `pi-unkillable reset --verify` resets local proxy-override/watchdog state and runs a live read-back probe so it only exits `0` when connectivity is actually verified.
> - **For Pi Coding Agent users:** `pi install npm:pi-unkillable` also loads an in-session SSE silent-hang watchdog that catches `HTTP 200` + `ping`-only stalls (like `pi#10019` where headers arrive with no `message_start`) and automatically aborts + jitter-retries without manual `Esc`.
>
> Zero runtime npm dependencies (pure Node.js built-ins). Happy to hear what proxy/VPN/SSE edge cases break in your setup.

### 2. `r/LocalLLaMA`
**Title:** `Designing CLI -h output for weak 7B–14B local LLMs: flat decision trees + stable exit codes 0..6 for dead-network self-recovery`

**Body:**
> When a cloud coding agent loses internet (broken VPN DNS, dead local `HTTPS_PROXY` port, or upstream SSE freeze), your fallback model is often a 7B–14B local model running in Ollama or LM Studio.
>
> I noticed weak local models constantly fail when given standard UNIX `-h` manpages: they hallucinate flags, assume a reset worked without checking, or burn loops retrying `HTTP 401` auth errors.
>
> While building [`pi-unkillable`](https://github.com/liush2yuxjtu/pi-unkillable) (an MIT, zero-dependency SSE silent-hang watchdog for Pi + standalone network-fix CLI), I tried designing `pi-unkillable -h` specifically for weak 7B–14B local LLMs:
>
> 1. **Flat decision tree right inside `-h`:** `STEP 1 -> STEP 2 -> IF EXIT_CODE==N RUN ...` so you don't need a massive system prompt.
> 2. **`--json` on every subcommand:** Zero fragile stdout regex parsing.
> 3. **Fixed exit codes `0..6`:** `0` healthy, `1` DNS/offline, `2` dead proxy port, `3` TLS/firewall, `4` auth (`401`/`403` -> hard stop, ask human), `5` upstream SSE hang/`5xx`, `6` reset-still-failing.
> 4. **Verified fallback (`reset --verify`):** Never claims success without running an active post-reset read-back probe against the target `--url` (works with Ollama, LM Studio, Anthropic, OpenAI, Google, or custom gateways).
>
> You can inspect the `-h` output directly with `npx pi-unkillable -h`. Curious if others here are structuring CLI help text specifically for small local agent models—what patterns have worked best for you?

### 3. `r/coding`
**Title:** `Why standard HTTP/TCP timeouts miss LLM SSE silent hangs (and a zero-dep watchdog + reset --verify CLI)`

**Body:**
> One subtle failure mode in streaming LLM coding agents (documented across `earendil-works/pi#4945`, `earendil-works/pi#10019`, and `anthropics/claude-code#33949`) is the **semantic SSE silent hang**:
>
> The server replies `HTTP 200 OK` (`text/event-stream`) and sends periodic SSE keep-alive `ping` frames without ever sending `message_start` or content deltas—or a VPN drops a socket half-open. Standard HTTP connect timeouts and socket-read timeouts never fire because headers arrived and pings keep resetting socket activity. The terminal stays frozen on `Working...` until a human hits `Esc`.
>
> I shipped `pi-unkillable` (MIT, pure Node.js built-ins, 0 runtime npm deps) to tackle both halves of the problem:
> - **Semantic delta watchdog (Pi extension):** Resets its stall timer only on real text/thinking/tool-call deltas—never on empty `200` headers or keep-alive pings—then fires a clean abort + bounded jittered retry.
> - **Standalone network-fix CLI (`npx pi-unkillable -h` / `pi-revive`):** Separates DNS (`1`), dead local proxy ports (`2`), TLS/firewall (`3`), auth (`4`), and upstream SSE hangs (`5`), and implements `reset --verify` (always performs a live read-back probe after resetting local state, exiting `6` if still broken).
>
> Repo & troubleshooting FAQ: https://github.com/liush2yuxjtu/pi-unkillable

---

## (d) GitHub `v0.1.0` Release Notes Draft

```markdown
# v0.1.0 — Stop Coding Agents from Freezing on `Working...` Forever

Initial release of **`pi-unkillable`** — an LLM SSE silent-hang watchdog for Pi Coding Agent paired with a zero-dependency standalone network-fix CLI (`pi-unkillable` / `pi-revive`) and a deterministic `-h` recovery playbook for weak 7B–14B local LLMs.

## Highlights

- **Semantic SSE Silent-Hang Watchdog (Pi Extension):**
  - Hooks `before_provider_request`, `after_provider_response`, `provider_stream_event`, `turn_end`, `agent_settled`, and `session_shutdown`.
  - Catches `HTTP 200` + SSE `ping`-only stalls (no `message_start` or content/tool deltas, as reported in `earendil-works/pi#10019` and `earendil-works/pi#4945`).
  - Clean `ctx.abort()` + bounded jittered retry recovery with configurable threshold (default `45s`).
  - Live footer heartbeat and rescue counter via `ctx.ui.setStatus`, completely silent and non-blocking when `!ctx.hasUI` or running in `--mode rpc` / ACP hosts.
  - Adds `/unkillable` (`status | timeout <sec> | reset | doctor | fallback`) and the `network_diagnose` custom tool.
- **Standalone Network-Fix CLI (`pi-unkillable` & `pi-revive`):**
  - Audits DNS resolution, proxy env conflicts/dead ports (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`), TLS/HTTPS reachability (OpenAI, Anthropic, Google, local Ollama/LM Studio, custom `--url`), and stalled connection state.
  - **Verified manual fallback (`pi-unkillable reset --verify` / `fallback`):** Resets local connection/proxy-override/watchdog state and proves recovery with an active read-back probe (never claims success without live verification).
  - **Weak 7B–14B local-LLM `-h` playbook:** Flat `STEP 1 -> STEP 2` decision tree, `--json` on every subcommand, and fixed exit codes `0..6`.
- **Strict Pi 1.12+ Package Hygiene:**
  - `0` runtime npm dependencies (pure Node.js built-ins).
  - Host-provided `@earendil-works/*` and `typebox` packages declared strictly under `peerDependencies: "*"` (zero host-dependency warnings).

## Install

```bash
# Inside Pi Coding Agent
pi install npm:pi-unkillable

# Standalone CLI (no Pi required)
npx pi-unkillable -h
npm i -g pi-unkillable
```

## Documentation

- [README.md](https://github.com/liush2yuxjtu/pi-unkillable/blob/main/README.md)
- [Troubleshooting FAQ](https://github.com/liush2yuxjtu/pi-unkillable/blob/main/docs/faq.md)
- [llms.txt](https://github.com/liush2yuxjtu/pi-unkillable/blob/main/llms.txt)
```

---

## (e) Helpful, Non-Spammy Engineering Issue Comment Drafts

> **Policy:** Only post after `v0.1.0` is live on GitHub & npm AND the human explicitly approves each individual comment. Keep every comment concise, honest about scope, and technically useful on its own.

### 1. For `earendil-works/pi#4945` (`openai-codex` stuck on `Working...`)

> Sharing a workaround while core transport recovery settles — disclosure: I built [`pi-unkillable`](https://github.com/liush2yuxjtu/pi-unkillable) (MIT, zero runtime npm deps).
>
> The tricky part in both the `Working...` stall here and the open-body-after-headers case `@wufei-png` isolated is that headers already arrived, so raw connection timeouts never fire and the turn sits idle until manual `Esc`.
>
> As an interim extension-layer mitigation, `pi-unkillable` hooks `before_provider_request` / `after_provider_response` / `provider_stream_event` and only resets its stall timer on actual text/thinking/tool deltas (default 45s, tunable via `/unkillable timeout <sec>`). When a stream stalls without payload progress, it triggers `ctx.abort()` and performs a bounded jittered retry—staying silent in `--mode rpc` / headless runs.
>
> It also bundles a standalone diagnostic CLI (`npx pi-unkillable -h` / `pi-unkillable reset --verify`) if anyone wants to quickly rule out dead local `HTTPS_PROXY` ports, DNS drops, or TLS resets vs upstream stalls. Install in Pi via `pi install npm:pi-unkillable` (or one-shot `pi -e npm:pi-unkillable`).

### 2. For `earendil-works/pi#10019` (Anthropic `200 + pings` with no `message_start`)

> Following up on `@XinwangTao`'s point that a `200` with `ping` frames and no `message_start` has to be treated as a retryable hung stream — disclosure: I packaged this exact extension-level watchdog as [`pi-unkillable`](https://github.com/liush2yuxjtu/pi-unkillable) (MIT, 0 runtime deps).
>
> Key behavior for this exact failure signature:
> - Keep-alive `ping` frames do **not** reset the watchdog timer; only `message_start` / real content or tool deltas do.
> - Past the stall window (default 45s, adjustable via `/unkillable timeout <sec>`), it calls `ctx.abort()` and retries with bounded jittered backoff so you don't have to manually `Esc` 14 turns like `@akurdunkar` hit.
> - Safe under ACP hosts / `--mode rpc` (noting `@codyhatch`'s ACP report): all `ctx.ui.setStatus` footer updates are gated behind `ctx.hasUI` so it never blocks non-interactive runs.
>
> One-shot test without modifying settings: `pi -e npm:pi-unkillable` (or `pi install npm:pi-unkillable`). Happy to take bug reports if any Anthropic OAuth header/event shape slips through.

### 3. For `anthropics/claude-code#33949` (SSE streaming hangs indefinitely)

> Thanks for the thorough root-cause writeup on missing semantic stream timeouts and TCP half-open sockets.
>
> Disclosure: I built an open-source, zero-dependency MIT tool [`pi-unkillable`](https://github.com/liush2yuxjtu/pi-unkillable). To be transparent up front: the automatic in-session SSE abort/retry extension only runs inside Pi Coding Agent, not inside Claude Code's binary.
>
> However, we shipped the network diagnostic half as a standalone Node CLI (`npx pi-unkillable -h` / `pi-revive`) that works alongside Claude Code whenever a session freezes and you need to quickly tell whether you hit (1) DNS failure, (2) a stale/dead local `HTTP_PROXY`/`HTTPS_PROXY` port, (3) TLS/firewall drop, (4) `401`/`403` auth expiry, or (5) an upstream `200` SSE stall (`exit 5`). Running `pi-unkillable reset --verify --json` clears broken local proxy/watchdog state and runs a live verification probe before reporting exit `0`. Sharing in case it saves someone time isolating half-open proxy/VPN freezes vs upstream SSE hangs.

---

## (f) Merge Guide (`dist/viral-seo-geo` → `main`)

Do **not** overwrite `src/`, `bin/`, or `package.json` from `dist/viral-seo-geo` blindly. Follow this exact sequence after the Build thread finishes on `main`:

### 1. Align CLI Subcommands & Flags Before Merging
Inspect Build's final CLI implementation (`bin/pi-unkillable.mjs`) and `-h` output on `main`, and verify every subcommand/flag name referenced in:
- `README.md`
- `llms.txt`
- `docs/faq.md`
- `assets/preview.svg` (if any text changes, re-render `assets/preview.png` at `1280×640` and inspect visually)

### 2. Merge `dist/viral-seo-geo` onto `main`
From the `main` checkout (`/Users/liushiyu/.t3/projects/pi-unkillable`):

```bash
git status -sb
git merge --no-ff dist/viral-seo-geo -m "docs(dist): merge viral README, GEO llms.txt/FAQ, preview artwork, and launch kit"
```

Because `dist/viral-seo-geo` only adds/updates `README.md`, `llms.txt`, `docs/faq.md`, `assets/preview.svg`, `assets/preview.png`, `SEO_PACKAGE_PATCH.json`, and `LAUNCH_KIT.md`, it will **not** conflict with `src/`, `bin/`, `test/`, `CHANGELOG.md`, `LICENSE`, or `package.json`.

### 3. Apply `SEO_PACKAGE_PATCH.json` into `package.json` (Deep-Merge Safe)
Run this read-modify-write helper so Build's `bin`, `pi.extensions`, `peerDependencies`, `scripts`, and `files` remain completely intact:

```bash
node -e '
const fs = require("fs");
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const patch = JSON.parse(fs.readFileSync("SEO_PACKAGE_PATCH.json", "utf8"));
pkg.description = patch.description;
pkg.keywords = patch.keywords;
pkg.homepage = patch.homepage;
pkg.repository = patch.repository;
pkg.bugs = patch.bugs;
pkg.pi = { ...(pkg.pi || {}), ...(patch.pi || {}) };
if (Array.isArray(pkg.files)) {
  for (const f of ["README.md", "llms.txt", "docs/faq.md", "assets/icon.svg", "assets/preview.png"]) {
    if (!pkg.files.includes(f)) pkg.files.push(f);
  }
}
fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
'
```

*(Optional before publishing: remove `SEO_PACKAGE_PATCH.json` and `LAUNCH_KIT.md` from the npm tarball via `"files"` or `.npmignore` so only runtime code + docs + assets ship to npm.)*

### 4. Re-Run Clean-Room Verification & Wait for Checkpoint B
```bash
npm pack --dry-run
npm test
# Re-verify clean-room pi install <tarball> + pi --verbose --mode rpc --no-session
```
**STOP BEFORE `gh repo create --public`, `git push`, `npm publish`, or posting any Launch Kit draft.** Wait for explicit human approval (Checkpoint B).
