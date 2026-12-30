# Changelog

All notable changes to `pi-unkillable` are documented in this file.

## [0.1.0] - 2026-12-30

### Added
- **Pi 1.12.0 SSE Silent-Hang Watchdog (`./src/extension.ts`)**:
  - Hooks `before_provider_request`, `after_provider_response`, `provider_stream_event`, `message_update`, `message_end`, `tool_execution_start`, `turn_end`, `agent_settled`, and `session_shutdown`.
  - Detects HTTP 200 ping-only / keep-alive SSE hangs (`earendil-works/pi#10019`), hung error bodies (`earendil-works/pi#4945`), and mid-stream silent stalls (`anthropics/claude-code#33949`).
  - Cleanly aborts stalled requests via `ctx.abort()`, prunes empty aborted assistant stubs via `context_edit`, and runs bounded exponential jittered retries while never retrying user-initiated aborts (Escape).
  - Disarms automatically when tool execution begins so long-running local tools are never falsely aborted.
  - Renders live footer heartbeat and stall-rescue counter via `ctx.ui.setStatus` in interactive TUI mode only; remains completely silent and non-blocking in RPC, print, and JSON modes.
  - Adds `/unkillable` command (`status | timeout <sec> | reset | doctor | fallback | on | off`) and `network_diagnose` custom tool.
- **Standalone Network-Fix CLI (`pi-unkillable` / `pi-revive`)**:
  - Zero runtime npm dependencies (pure Node.js built-ins).
  - Layered diagnostics (`doctor`, `probe`, `proxy`, `reset`, `fallback`, `status`, `env-fix`) with deterministic `--json` output and stable exit codes (`0..6`).
  - Active read-back verification (`reset --verify`, `fallback`) that clears stale watchdog state, bypasses dead proxy ports, flushes keep-alive pools, and proves recovery before returning exit code `0`.
  - Flat, zero-ambiguity `-h` decision-tree recovery playbook engineered for weak/small local LLMs to self-serve network restoration.
