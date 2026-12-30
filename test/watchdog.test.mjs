import test from "node:test";
import assert from "node:assert/strict";
import {
  SseWatchdog,
  classifyRawSseFrame,
  classifyStreamEvent,
  computeJitteredBackoffMs,
} from "../src/core/watchdog.mjs";

test("classifyStreamEvent treats pings, keepalives, and empty deltas as non-progress pings", () => {
  assert.equal(classifyStreamEvent({ type: "ping" }).kind, "ping");
  assert.equal(classifyStreamEvent({ type: "keepalive" }).kind, "ping");
  assert.equal(classifyStreamEvent({ type: "response.in_progress" }).kind, "ping");
  assert.equal(classifyStreamEvent({ choices: [] }).kind, "ping");
  assert.equal(classifyStreamEvent({ choices: [{ delta: {} }] }).kind, "ping");
  assert.equal(classifyStreamEvent({ choices: [{ delta: { content: "" } }] }).kind, "ping");
  assert.equal(classifyStreamEvent({ candidates: [{ content: { parts: [] } }] }).kind, "ping");
  assert.equal(classifyRawSseFrame({ event: "ping", data: '{"type":"ping"}' }).kind, "ping");
  assert.equal(classifyRawSseFrame({ event: "", data: "" }).kind, "ping");
});

test("classifyStreamEvent recognizes real content, reasoning, and tool deltas across providers", () => {
  // Anthropic
  assert.equal(
    classifyStreamEvent({ type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } }).kind,
    "progress",
  );
  assert.equal(
    classifyStreamEvent({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } }).kind,
    "progress",
  );
  assert.equal(
    classifyStreamEvent({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"a":1}' } }).kind,
    "progress",
  );
  assert.equal(classifyStreamEvent({ type: "message_start" }).kind, "lifecycle");
  assert.equal(classifyStreamEvent({ type: "message_stop" }).kind, "terminal");

  // OpenAI Completions
  assert.equal(classifyStreamEvent({ choices: [{ delta: { content: "hello" } }] }).kind, "progress");
  assert.equal(classifyStreamEvent({ choices: [{ delta: { reasoning_content: "step 1" } }] }).kind, "progress");
  assert.equal(
    classifyStreamEvent({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "bash" } }] } }] }).kind,
    "progress",
  );
  assert.equal(classifyStreamEvent({ choices: [{ delta: {}, finish_reason: "stop" }] }).kind, "terminal");

  // OpenAI Responses / Codex
  assert.equal(classifyStreamEvent({ type: "response.output_text.delta", delta: "ok" }).kind, "progress");
  assert.equal(classifyStreamEvent({ type: "response.function_call_arguments.delta", delta: "{}" }).kind, "progress");
  assert.equal(classifyStreamEvent({ type: "response.completed" }).kind, "terminal");

  // Google
  assert.equal(
    classifyStreamEvent({ candidates: [{ content: { parts: [{ text: "hello" }] } }] }).kind,
    "progress",
  );
  assert.equal(
    classifyStreamEvent({ candidates: [{ content: { parts: [{ functionCall: { name: "read" } }] } }] }).kind,
    "progress",
  );
  assert.equal(classifyStreamEvent({ candidates: [{ finishReason: "STOP" }] }).kind, "terminal");
});

test("computeJitteredBackoffMs stays bounded within exponential cap +/- jitter", () => {
  const minVal = computeJitteredBackoffMs(1, { retryBaseMs: 1000, retryMaxMs: 8000, jitterRatio: 0.25, randomFn: () => 0 });
  const maxVal = computeJitteredBackoffMs(1, { retryBaseMs: 1000, retryMaxMs: 8000, jitterRatio: 0.25, randomFn: () => 1 });
  assert.equal(minVal, 750);
  assert.equal(maxVal, 1250);

  const capped = computeJitteredBackoffMs(10, { retryBaseMs: 1000, retryMaxMs: 5000, jitterRatio: 0, randomFn: () => 0.5 });
  assert.equal(capped, 5000);
});

test("SseWatchdog detects HTTP 200 ping-only hang without resetting timer on pings", async () => {
  const wd = new SseWatchdog({ stallTimeoutMs: 220, maxRetries: 2, retryBaseMs: 60, retryMaxMs: 120 });
  const stalls = [];

  wd.onBeforeProviderRequest({ provider: "anthropic", model: "claude", api: "anthropic-messages" }, (s) => stalls.push(s));
  wd.onAfterProviderResponse(200, {}, (s) => stalls.push(s));

  // Pump ping events every 60ms — must NOT prevent stall detection!
  const pingInterval = setInterval(() => {
    wd.onProviderStreamEvent({ type: "ping" }, "anthropic-messages", (s) => stalls.push(s));
  }, 60);

  await new Promise((r) => setTimeout(r, 340));
  clearInterval(pingInterval);
  wd.dispose();

  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].responseStatus, 200);
  assert.equal(stalls[0].meaningfulEvents, 0);
  assert.ok(stalls[0].nonProgressEvents >= 2);
  assert.equal(stalls[0].sawMessageStart, false);
  assert.equal(wd.totalStallsDetected, 1);
});

test("SseWatchdog resets timer on meaningful deltas and disarms during tool execution", async () => {
  const wd = new SseWatchdog({ stallTimeoutMs: 220, maxRetries: 2 });
  const stalls = [];

  wd.onBeforeProviderRequest({ provider: "openai", model: "gpt", api: "openai-completions" }, (s) => stalls.push(s));
  wd.onAfterProviderResponse(200, {}, (s) => stalls.push(s));

  // Send meaningful deltas every 100ms for 320ms — should NOT stall
  for (let i = 0; i < 3; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    wd.onProviderStreamEvent({ choices: [{ delta: { content: `tok${i}` } }] }, "openai-completions", (s) => stalls.push(s));
  }
  assert.equal(stalls.length, 0);

  // Now tool execution starts — must disarm immediately so slow bash commands never abort!
  wd.onToolExecutionStart();
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(stalls.length, 0);
  wd.dispose();
});

test("SseWatchdog NEVER retries user-initiated aborts and respects maxRetries bound", async () => {
  const wd = new SseWatchdog({ stallTimeoutMs: 220, maxRetries: 1, retryBaseMs: 50, retryMaxMs: 50 });

  // User presses Escape (no watchdog stall fired)
  wd.onBeforeProviderRequest({ provider: "anthropic", model: "claude", api: "anthropic-messages" }, () => {});
  const turnDecision = wd.onTurnEnd("aborted", { hasAssistantContent: false });
  assert.equal(turnDecision.wasWatchdogAbort, false);
  let retryFired = false;
  const settled = wd.onAgentSettled(true, { onTriggerRetry: () => { retryFired = true; } });
  assert.equal(settled.action, "none");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(retryFired, false);

  // Watchdog-initiated stall #1 -> triggers retry
  await new Promise((resolve) => {
    wd.onBeforeProviderRequest({ provider: "anthropic", model: "claude", api: "anthropic-messages" }, resolve);
  });
  const td1 = wd.onTurnEnd("aborted", { hasAssistantContent: false });
  assert.equal(td1.wasWatchdogAbort, true);
  assert.equal(td1.shouldPruneEmptyAborted, true);

  let triggered = 0;
  let exhausted = 0;
  const s1 = wd.onAgentSettled(true, {
    onTriggerRetry: () => { triggered += 1; },
    onExhausted: () => { exhausted += 1; },
  });
  assert.equal(s1.action, "retry_scheduled");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(triggered, 1);
  assert.equal(exhausted, 0);

  // Watchdog-initiated stall #2 -> maxRetries (1) reached -> must exhaust, NOT loop!
  await new Promise((resolve) => {
    wd.onBeforeProviderRequest({ provider: "anthropic", model: "claude", api: "anthropic-messages" }, resolve);
  });
  wd.onTurnEnd("aborted", { hasAssistantContent: false });
  const s2 = wd.onAgentSettled(true, {
    onTriggerRetry: () => { triggered += 1; },
    onExhausted: () => { exhausted += 1; },
  });
  assert.equal(s2.action, "exhausted");
  assert.equal(exhausted, 1);
  assert.equal(wd.totalExhausted, 1);
  wd.dispose();
});
