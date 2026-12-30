import { DEFAULT_CONFIG } from "./constants.mjs";

const PING_EVENT_TYPES = new Set([
  "ping",
  "keepalive",
  "keep_alive",
  "keep-alive",
  "heartbeat",
  "comment",
  "status",
  "response.in_progress",
  "response.queued",
]);

const TERMINAL_EVENT_TYPES = new Set([
  "message_stop",
  "response.completed",
  "response.failed",
  "response.incomplete",
  "response.cancelled",
  "interaction.completed",
  "done",
]);

const LIFECYCLE_START_TYPES = new Set([
  "message_start",
  "response.created",
  "interaction.start",
]);

const PROGRESS_EVENT_TYPES = new Set([
  "content_block_delta",
  "response.output_text.delta",
  "response.reasoning_text.delta",
  "response.reasoning_summary_text.delta",
  "response.reasoning_summary_part.done",
  "response.function_call_arguments.delta",
  "response.refusal.delta",
  "content.delta",
  "text_delta",
  "thinking_delta",
  "toolcall_delta",
]);

const REASONING_FIELDS = [
  "reasoning_content",
  "reasoning",
  "reasoning_text",
  "thought",
];

function hasNonEmptyString(val) {
  return typeof val === "string" && val.length > 0;
}

/**
 * Classifies a raw parsed provider stream event or SSE JSON payload.
 * Returns { kind: "progress" | "lifecycle" | "ping" | "terminal" | "unknown", detail: string }
 *
 * CRITICAL: Keep-alive pings and empty delta chunks MUST return "ping" so they
 * NEVER reset the SSE stall watchdog (reproducing earendil-works/pi#10019).
 */
export function classifyStreamEvent(data, api = "") {
  if (data === null || data === undefined) {
    return { kind: "ping", detail: "null_payload" };
  }

  if (typeof data === "string") {
    const trimmed = data.trim();
    if (!trimmed || trimmed === "ping" || trimmed === ":keepalive" || trimmed === "keepalive") {
      return { kind: "ping", detail: "string_ping" };
    }
    if (trimmed === "[DONE]") {
      return { kind: "terminal", detail: "sse_done" };
    }
    return { kind: "progress", detail: "raw_text_chunk" };
  }

  if (typeof data !== "object") {
    return { kind: "unknown", detail: typeof data };
  }

  const ev = data;
  const type = typeof ev.type === "string" ? ev.type : "";

  if (type) {
    if (PING_EVENT_TYPES.has(type)) {
      return { kind: "ping", detail: type };
    }
    if (TERMINAL_EVENT_TYPES.has(type)) {
      return { kind: "terminal", detail: type };
    }
    if (LIFECYCLE_START_TYPES.has(type)) {
      return { kind: "lifecycle", detail: type };
    }
    if (type === "content_block_delta") {
      const delta = ev.delta;
      if (
        delta &&
        typeof delta === "object" &&
        (hasNonEmptyString(delta.text) ||
          hasNonEmptyString(delta.thinking) ||
          hasNonEmptyString(delta.partial_json) ||
          hasNonEmptyString(delta.signature))
      ) {
        return { kind: "progress", detail: `content_block_delta:${delta.type || "delta"}` };
      }
      return { kind: "ping", detail: "empty_content_block_delta" };
    }
    if (type === "content_block_start") {
      const block = ev.content_block;
      if (block && typeof block === "object") {
        if (block.type === "tool_use" || block.type === "server_tool_use" || hasNonEmptyString(block.text) || hasNonEmptyString(block.thinking)) {
          return { kind: "progress", detail: `content_block_start:${block.type}` };
        }
      }
      return { kind: "lifecycle", detail: "content_block_start" };
    }
    if (type === "content_block_stop" || type === "message_delta") {
      if (ev.delta && typeof ev.delta === "object" && hasNonEmptyString(ev.delta.stop_reason)) {
        return { kind: "lifecycle", detail: `message_delta:${ev.delta.stop_reason}` };
      }
      return { kind: "lifecycle", detail: type };
    }
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const itemType = ev.item?.type || "item";
      return { kind: "progress", detail: `${type}:${itemType}` };
    }
    if (PROGRESS_EVENT_TYPES.has(type)) {
      if (typeof ev.delta === "string") {
        return ev.delta.length > 0
          ? { kind: "progress", detail: type }
          : { kind: "ping", detail: `empty:${type}` };
      }
      if (ev.delta && typeof ev.delta === "object") {
        if (
          hasNonEmptyString(ev.delta.text) ||
          hasNonEmptyString(ev.delta.arguments) ||
          hasNonEmptyString(ev.delta.thought_signature) ||
          hasNonEmptyString(ev.delta.content?.text)
        ) {
          return { kind: "progress", detail: type };
        }
        return { kind: "ping", detail: `empty_obj:${type}` };
      }
      return { kind: "progress", detail: type };
    }
  }

  // OpenAI Chat Completions chunks (`choices: [{ delta, finish_reason }]`)
  if (Array.isArray(ev.choices)) {
    if (ev.choices.length === 0) {
      return { kind: "ping", detail: "openai_empty_choices" };
    }
    const choice = ev.choices[0];
    if (choice && typeof choice === "object") {
      if (hasNonEmptyString(choice.finish_reason)) {
        return { kind: "terminal", detail: `finish_reason:${choice.finish_reason}` };
      }
      const delta = choice.delta;
      if (delta && typeof delta === "object") {
        if (hasNonEmptyString(delta.content)) {
          return { kind: "progress", detail: "openai_content_delta" };
        }
        for (const field of REASONING_FIELDS) {
          if (hasNonEmptyString(delta[field])) {
            return { kind: "progress", detail: `openai_${field}` };
          }
        }
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          return { kind: "progress", detail: "openai_tool_call_delta" };
        }
        if (delta.function_call && typeof delta.function_call === "object") {
          return { kind: "progress", detail: "openai_function_call_delta" };
        }
      }
      return { kind: "ping", detail: "openai_empty_delta" };
    }
  }

  // Google Generative AI chunks (`candidates: [{ content: { parts }, finishReason }]`)
  if (Array.isArray(ev.candidates)) {
    if (ev.candidates.length === 0) {
      return { kind: "ping", detail: "google_empty_candidates" };
    }
    const cand = ev.candidates[0];
    if (cand && typeof cand === "object") {
      const parts = cand.content?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (part && typeof part === "object") {
            if (hasNonEmptyString(part.text) || part.functionCall) {
              return { kind: "progress", detail: part.functionCall ? "google_function_call" : "google_text_part" };
            }
          }
        }
      }
      if (hasNonEmptyString(cand.finishReason)) {
        return { kind: "terminal", detail: `google_finish:${cand.finishReason}` };
      }
      return { kind: "ping", detail: "google_empty_candidate" };
    }
  }

  // Bedrock Converse Stream chunks
  if (ev.contentBlockDelta || ev.contentBlockStart) {
    return { kind: "progress", detail: "bedrock_delta" };
  }
  if (ev.messageStop) {
    return { kind: "terminal", detail: "bedrock_message_stop" };
  }
  if (ev.messageStart) {
    return { kind: "lifecycle", detail: "bedrock_message_start" };
  }

  // Generic fallback: detect obvious non-empty text/delta fields without trusting empty heartbeats
  if (hasNonEmptyString(ev.delta) || hasNonEmptyString(ev.text)) {
    return { kind: "progress", detail: api ? `${api}:text` : "generic_text" };
  }

  return { kind: "ping", detail: type ? `unclassified:${type}` : "empty_object" };
}

/**
 * Classifies a raw SSE frame `{ event, data }` directly from an HTTP stream
 * (used by CLI `probe --sse` and `reset --verify --sse`).
 */
export function classifyRawSseFrame(frame) {
  const eventName = (frame.event || "").trim().toLowerCase();
  const rawData = (frame.data || "").trim();

  if (eventName === "ping" || eventName === "keepalive" || eventName === "heartbeat" || eventName === "comment") {
    return { kind: "ping", detail: `sse_event:${eventName}` };
  }
  if (rawData === "[DONE]") {
    return { kind: "terminal", detail: "sse_done" };
  }
  if (!rawData) {
    return { kind: "ping", detail: "sse_empty_data" };
  }

  try {
    const parsed = JSON.parse(rawData);
    return classifyStreamEvent(parsed, eventName);
  } catch {
    return classifyStreamEvent(rawData, eventName);
  }
}

export function computeJitteredBackoffMs(attempt, opts = {}) {
  const baseMs = opts.retryBaseMs ?? DEFAULT_CONFIG.retryBaseMs;
  const maxMs = opts.retryMaxMs ?? DEFAULT_CONFIG.retryMaxMs;
  const jitterRatio = opts.jitterRatio ?? DEFAULT_CONFIG.jitterRatio;
  const randomFn = opts.randomFn ?? Math.random;

  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  const spread = exp * jitterRatio;
  const jitter = (randomFn() * 2 - 1) * spread;
  return Math.max(50, Math.round(exp + jitter));
}

export class SseWatchdog {
  constructor(options = {}) {
    this.enabled = options.enabled ?? DEFAULT_CONFIG.enabled;
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_CONFIG.stallTimeoutMs;
    this.maxRetries = options.maxRetries ?? DEFAULT_CONFIG.maxRetries;
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_CONFIG.retryBaseMs;
    this.retryMaxMs = options.retryMaxMs ?? DEFAULT_CONFIG.retryMaxMs;
    this.jitterRatio = options.jitterRatio ?? DEFAULT_CONFIG.jitterRatio;
    this.now = options.now ?? (() => Date.now());
    this.randomFn = options.randomFn ?? Math.random;

    this.stallTimer = null;
    this.retryTimer = null;
    this.inFlight = null;
    this.pendingWatchdogAbort = null;
    this.lastRescueCandidate = false;
    this.consecutiveRetries = 0;
    this.totalStallsDetected = 0;
    this.totalRescues = 0;
    this.totalExhausted = 0;
    this.recentEvents = [];
    this.requestSeq = 0;
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.disarm();
      this.cancelPendingRetry();
    }
  }

  setStallTimeoutMs(ms) {
    if (!Number.isFinite(ms) || ms < 200) {
      throw new Error(`Invalid stall timeout: ${ms}ms (minimum 200ms)`);
    }
    this.stallTimeoutMs = Math.floor(ms);
  }

  setMaxRetries(n) {
    if (!Number.isFinite(n) || n < 0 || n > 20) {
      throw new Error(`Invalid max retries: ${n} (expected 0..20)`);
    }
    this.maxRetries = Math.floor(n);
  }

  recordEvent(entry) {
    this.recentEvents.push({
      at: new Date(this.now()).toISOString(),
      ...entry,
    });
    if (this.recentEvents.length > 20) {
      this.recentEvents.splice(0, this.recentEvents.length - 20);
    }
  }

  disarm() {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
    this.inFlight = null;
  }

  cancelPendingRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      return true;
    }
    return false;
  }

  _armTimer(onStall) {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
    if (!this.enabled || !this.inFlight) return;
    const req = this.inFlight;
    const requestId = req.requestId;
    this.stallTimer = setTimeout(() => {
      if (!this.inFlight || this.inFlight.requestId !== requestId) return;
      this.stallTimer = null;
      const now = this.now();
      const elapsedMs = now - req.startedAt;
      const sinceLastProgressMs = now - req.lastProgressAt;
      const reason = req.responseStatus === null
        ? `no HTTP response headers after ${elapsedMs}ms`
        : req.meaningfulEvents === 0
          ? `HTTP ${req.responseStatus} with 0 content deltas (${req.nonProgressEvents} ping/empty events, message_start=${req.sawMessageStart}) after ${sinceLastProgressMs}ms`
          : `mid-stream silent stall after ${req.meaningfulEvents} deltas (${sinceLastProgressMs}ms since last progress)`;

      const snapshot = {
        requestId,
        reason,
        elapsedMs,
        sinceLastProgressMs,
        responseStatus: req.responseStatus,
        sawMessageStart: req.sawMessageStart,
        meaningfulEvents: req.meaningfulEvents,
        nonProgressEvents: req.nonProgressEvents,
        provider: req.provider,
        model: req.model,
        api: req.api,
      };

      this.pendingWatchdogAbort = snapshot;
      this.totalStallsDetected += 1;
      this.inFlight = null;
      this.recordEvent({ type: "stall_detected", ...snapshot });
      onStall(snapshot);
    }, this.stallTimeoutMs);
  }

  onBeforeProviderRequest(meta, onStall) {
    this.cancelPendingRetry();
    this.pendingWatchdogAbort = null;
    if (!this.enabled) return null;

    this.requestSeq += 1;
    const now = this.now();
    this.inFlight = {
      requestId: `req-${this.requestSeq}`,
      startedAt: now,
      lastProgressAt: now,
      responseStatus: null,
      responseAt: null,
      sawMessageStart: false,
      lifecycleRearmed: false,
      meaningfulEvents: 0,
      nonProgressEvents: 0,
      provider: meta?.provider || "unknown",
      model: meta?.model || "unknown",
      api: meta?.api || "unknown",
    };
    this._armTimer(onStall);
    return this.inFlight;
  }

  onAfterProviderResponse(status, _headers, onStall) {
    if (!this.enabled || !this.inFlight) return;
    const now = this.now();
    this.inFlight.responseStatus = status;
    this.inFlight.responseAt = now;
    // Re-arm from response headers so slow TTFB doesn't shorten the post-200 delta window,
    // while still catching HTTP 200 ping-only hangs (pi#10019) and hung 429/503 bodies (pi#4945).
    this.inFlight.lastProgressAt = now;
    this._armTimer(onStall);
  }

  onProviderStreamEvent(data, api, onStall) {
    if (!this.enabled || !this.inFlight) return null;
    const classified = classifyStreamEvent(data, api || this.inFlight.api);

    if (classified.kind === "terminal") {
      this.disarm();
      return classified;
    }

    if (classified.kind === "progress") {
      this.inFlight.meaningfulEvents += 1;
      this.inFlight.lastProgressAt = this.now();
      this._armTimer(onStall);
      return classified;
    }

    if (classified.kind === "lifecycle") {
      if (LIFECYCLE_START_TYPES.has(classified.detail)) {
        this.inFlight.sawMessageStart = true;
        if (!this.inFlight.lifecycleRearmed) {
          this.inFlight.lifecycleRearmed = true;
          this.inFlight.lastProgressAt = this.now();
          this._armTimer(onStall);
        }
      }
      return classified;
    }

    // Ping / keepalive / empty delta: record count, DO NOT reset stall timer!
    this.inFlight.nonProgressEvents += 1;
    return classified;
  }

  onMessageUpdate(assistantMessageEvent, onStall) {
    if (!this.enabled || !this.inFlight) return;
    const t = assistantMessageEvent?.type;
    if (
      t === "text_delta" ||
      t === "thinking_delta" ||
      t === "toolcall_delta"
    ) {
      this.inFlight.meaningfulEvents += 1;
      this.inFlight.lastProgressAt = this.now();
      this._armTimer(onStall);
    } else if (t === "done" || t === "error") {
      this.disarm();
    }
  }

  onAssistantMessageEnd() {
    this.disarm();
  }

  onToolExecutionStart() {
    this.disarm();
  }

  onTurnEnd(outcome, { hasAssistantContent = false } = {}) {
    this.disarm();

    if (outcome === "aborted" && this.pendingWatchdogAbort) {
      return {
        wasWatchdogAbort: true,
        shouldPruneEmptyAborted: !hasAssistantContent,
      };
    }

    if (outcome === "completed") {
      if (this.lastRescueCandidate) {
        this.totalRescues += 1;
        this.lastRescueCandidate = false;
        this.recordEvent({
          type: "stall_rescued",
          retriesUsed: this.consecutiveRetries,
        });
      }
      this.consecutiveRetries = 0;
    }

    return {
      wasWatchdogAbort: false,
      shouldPruneEmptyAborted: false,
    };
  }

  onAgentSettled(aborted, callbacks = {}) {
    this.disarm();
    const stall = this.pendingWatchdogAbort;
    this.pendingWatchdogAbort = null;

    if (!aborted || !stall) {
      if (!aborted) {
        this.consecutiveRetries = 0;
      }
      return { action: "none" };
    }

    if (!this.enabled) {
      return { action: "disabled", stall };
    }

    if (this.consecutiveRetries >= this.maxRetries) {
      this.totalExhausted += 1;
      this.lastRescueCandidate = false;
      this.recordEvent({
        type: "retries_exhausted",
        maxRetries: this.maxRetries,
        reason: stall.reason,
      });
      callbacks.onExhausted?.({ stall, maxRetries: this.maxRetries });
      return { action: "exhausted", stall, maxRetries: this.maxRetries };
    }

    this.consecutiveRetries += 1;
    this.lastRescueCandidate = true;
    const attempt = this.consecutiveRetries;
    const delayMs = computeJitteredBackoffMs(attempt, {
      retryBaseMs: this.retryBaseMs,
      retryMaxMs: this.retryMaxMs,
      jitterRatio: this.jitterRatio,
      randomFn: this.randomFn,
    });

    this.recordEvent({
      type: "retry_scheduled",
      attempt,
      maxRetries: this.maxRetries,
      delayMs,
      reason: stall.reason,
    });

    this.cancelPendingRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      callbacks.onTriggerRetry?.({ attempt, maxRetries: this.maxRetries, delayMs, stall });
    }, delayMs);

    return { action: "retry_scheduled", attempt, maxRetries: this.maxRetries, delayMs, stall };
  }

  reset() {
    this.disarm();
    this.cancelPendingRetry();
    this.pendingWatchdogAbort = null;
    this.lastRescueCandidate = false;
    this.consecutiveRetries = 0;
  }

  dispose() {
    this.disarm();
    this.cancelPendingRetry();
  }

  getSnapshot() {
    const now = this.now();
    const inFlight = this.inFlight
      ? {
          requestId: this.inFlight.requestId,
          provider: this.inFlight.provider,
          model: this.inFlight.model,
          api: this.inFlight.api,
          responseStatus: this.inFlight.responseStatus,
          sawMessageStart: this.inFlight.sawMessageStart,
          meaningfulEvents: this.inFlight.meaningfulEvents,
          nonProgressEvents: this.inFlight.nonProgressEvents,
          elapsedMs: now - this.inFlight.startedAt,
          sinceLastProgressMs: now - this.inFlight.lastProgressAt,
        }
      : null;

    return {
      enabled: this.enabled,
      stallTimeoutMs: this.stallTimeoutMs,
      maxRetries: this.maxRetries,
      retryBaseMs: this.retryBaseMs,
      retryMaxMs: this.retryMaxMs,
      consecutiveRetries: this.consecutiveRetries,
      retryPending: this.retryTimer !== null,
      totalStallsDetected: this.totalStallsDetected,
      totalRescues: this.totalRescues,
      totalExhausted: this.totalExhausted,
      inFlight,
      recentEvents: this.recentEvents.slice(-10),
    };
  }
}
