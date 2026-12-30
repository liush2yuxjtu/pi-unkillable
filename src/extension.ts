import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  EXIT_CODES,
  EXIT_CODE_META,
  PACKAGE_VERSION,
  getPresetTargets,
} from "./core/constants.mjs";
import {
  auditProxyEnv,
  probeTarget,
  resolveTargets,
  runDoctor,
  runFallback,
  runResetAndVerify,
} from "./core/network.mjs";
import { loadEffectiveConfig, readState, updateState } from "./core/state.mjs";
import { SseWatchdog } from "./core/watchdog.mjs";

const STATUS_KEY = "pi-unkillable";
const RETRY_MESSAGE_TYPE = "pi-unkillable-retry";
const EVENT_ENTRY_TYPE = "pi-unkillable-event";

const NETWORK_DIAGNOSE_SCHEMA = Type.Object({
  action: StringEnum(["doctor", "probe", "proxy", "reset_verify", "fallback", "status"] as const, {
    description:
      "Diagnostic or recovery action: doctor (full audit), probe (active HTTP/SSE check), proxy (proxy env audit), reset_verify (reset local state/dead proxy + active verification), fallback (reset + verify fallback endpoints), status (show watchdog stats).",
  }),
  url: Type.Optional(Type.String({ description: "Optional exact endpoint URL to probe or verify." })),
  target: Type.Optional(
    StringEnum(["openai", "anthropic", "google", "ollama", "lmstudio", "all"] as const, {
      description: "Optional built-in provider preset when url is omitted.",
    }),
  ),
  sse: Type.Optional(
    Type.Boolean({
      description: "When true, verify the SSE stream delivers a real content/tool delta rather than ping-only silence.",
    }),
  ),
  timeout_ms: Type.Optional(
    Type.Integer({ minimum: 500, maximum: 60_000, description: "Network/HTTP probe timeout in milliseconds." }),
  ),
  sse_timeout_ms: Type.Optional(
    Type.Integer({ minimum: 500, maximum: 60_000, description: "Max wait in milliseconds for first real SSE delta." }),
  ),
  fallback_urls: Type.Optional(
    Type.Array(Type.String(), { description: "Optional extra fallback URLs to verify during action=fallback." }),
  ),
});

function isTui(ctx: Pick<ExtensionContext, "hasUI" | "mode">): boolean {
  return Boolean(ctx.hasUI) && ctx.mode === "tui";
}

function formatSeconds(ms: number): string {
  const sec = ms / 1000;
  return sec >= 10 ? `${Math.round(sec)}s` : `${sec.toFixed(1)}s`;
}

function deriveModelProbeTarget(ctx: ExtensionContext): { url?: string; target?: string } {
  const model = ctx.model as { provider?: string; baseUrl?: string } | undefined;
  if (!model) return {};
  const provider = String(model.provider || "").toLowerCase();
  const presets = getPresetTargets(process.env);
  if (model.baseUrl && /^https?:\/\//i.test(model.baseUrl)) {
    const clean = model.baseUrl.replace(/\/+$/, "");
    if (provider === "anthropic" && !clean.endsWith("/models")) {
      return { url: clean.endsWith("/v1") ? `${clean}/models` : `${clean}/v1/models` };
    }
    if ((provider === "openai" || provider === "openai-codex") && !clean.endsWith("/models")) {
      return { url: clean.endsWith("/v1") ? `${clean}/models` : `${clean}/v1/models` };
    }
    return { url: clean };
  }
  if (provider.includes("anthropic")) return { target: "anthropic" };
  if (provider.includes("openai")) return { target: "openai" };
  if (provider.includes("google") || provider.includes("gemini")) return { target: "google" };
  if (provider.includes("ollama")) return { target: "ollama" };
  if (provider.includes("lmstudio") && presets.lmstudio) return { target: "lmstudio" };
  return {};
}

export default function piUnkillableExtension(pi: ExtensionAPI): void {
  const initial = loadEffectiveConfig(process.env);
  let stateDir = initial.stateDir;
  let shutDown = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let lastCtx: ExtensionContext | undefined;

  const watchdog = new SseWatchdog({
    enabled: initial.config.enabled,
    stallTimeoutMs: initial.config.stallTimeoutMs,
    maxRetries: initial.config.maxRetries,
    retryBaseMs: initial.config.retryBaseMs,
    retryMaxMs: initial.config.retryMaxMs,
  });

  // Restore lifetime counters from persisted state
  watchdog.totalStallsDetected = initial.state.stats?.totalStallsDetected ?? 0;
  watchdog.totalRescues = initial.state.stats?.totalRescues ?? 0;
  watchdog.totalExhausted = initial.state.stats?.totalExhausted ?? 0;

  pi.registerFlag("unkillable-timeout", {
    description: "SSE silent-hang watchdog timeout in seconds (default: 45)",
    type: "string",
  });
  pi.registerFlag("unkillable-max-retries", {
    description: "Max automatic jittered retries after an SSE stall (default: 3)",
    type: "string",
  });

  function stopHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  }

  function setFooterStatus(ctx: ExtensionContext | undefined, text: string | undefined): void {
    if (!ctx || !isTui(ctx)) return;
    ctx.ui.setStatus(STATUS_KEY, text);
  }

  function notifyTui(
    ctx: ExtensionContext | undefined,
    message: string,
    type: "info" | "warning" | "error" = "info",
  ): void {
    if (!ctx || !isTui(ctx)) return;
    ctx.ui.notify(message, type);
  }

  function renderIdleFooter(ctx: ExtensionContext | undefined): void {
    if (!ctx || !isTui(ctx)) return;
    const snap = watchdog.getSnapshot();
    if (!snap.enabled) {
      setFooterStatus(ctx, "♥ off");
      return;
    }
    const base = `♥ ${formatSeconds(snap.stallTimeoutMs)}`;
    const rescued = snap.totalRescues > 0 ? ` · rescued:${snap.totalRescues}` : "";
    setFooterStatus(ctx, `${base}${rescued}`);
  }

  function renderActiveFooter(ctx: ExtensionContext | undefined): void {
    if (!ctx || !isTui(ctx)) return;
    const snap = watchdog.getSnapshot();
    if (!snap.inFlight) {
      renderIdleFooter(ctx);
      return;
    }
    const inf = snap.inFlight;
    const elapsed = formatSeconds(inf.sinceLastProgressMs);
    const limit = formatSeconds(snap.stallTimeoutMs);
    const httpTag = inf.responseStatus !== null ? `${inf.responseStatus} ` : "";
    const deltaTag =
      inf.meaningfulEvents > 0
        ? `Δ${inf.meaningfulEvents}`
        : inf.nonProgressEvents > 0
          ? `0Δ/${inf.nonProgressEvents}ping`
          : "0Δ";
    const rescuedTag = snap.totalRescues > 0 ? ` · rescued:${snap.totalRescues}` : "";
    setFooterStatus(ctx, `♥ ${elapsed}/${limit} (${httpTag}${deltaTag})${rescuedTag}`);
  }

  function startHeartbeat(ctx: ExtensionContext): void {
    stopHeartbeat();
    if (!isTui(ctx)) return;
    renderActiveFooter(ctx);
    heartbeatTimer = setInterval(() => {
      if (shutDown || !watchdog.inFlight) {
        stopHeartbeat();
        return;
      }
      renderActiveFooter(ctx);
    }, 1000);
  }

  function persistSnapshot(extra?: { activeRequest?: unknown; lastEndpoint?: string; event?: Record<string, unknown> }): void {
    try {
      updateState(stateDir, (draft: any) => {
        draft.config = {
          ...draft.config,
          enabled: watchdog.enabled,
          stallTimeoutMs: watchdog.stallTimeoutMs,
          maxRetries: watchdog.maxRetries,
          retryBaseMs: watchdog.retryBaseMs,
          retryMaxMs: watchdog.retryMaxMs,
        };
        draft.stats = {
          ...draft.stats,
          totalStallsDetected: watchdog.totalStallsDetected,
          totalRescues: watchdog.totalRescues,
          totalExhausted: watchdog.totalExhausted,
          ...(extra?.lastEndpoint ? { lastEndpoint: extra.lastEndpoint } : {}),
        };
        if (extra && "activeRequest" in extra) {
          draft.activeRequest = extra.activeRequest ?? null;
        }
        if (extra?.event) {
          draft.recentEvents = [...(draft.recentEvents || []), { at: new Date().toISOString(), ...extra.event }].slice(-20);
          if (extra.event.type === "stall_detected") draft.stats.lastStallAt = new Date().toISOString();
          if (extra.event.type === "stall_rescued") draft.stats.lastRescueAt = new Date().toISOString();
        }
        return draft;
      });
    } catch {
      // Never break Pi session lifecycle if state dir is read-only
    }
  }

  function handleStall(ctx: ExtensionContext, stall: any): void {
    stopHeartbeat();
    persistSnapshot({ activeRequest: null, event: { type: "stall_detected", ...stall } });
    setFooterStatus(ctx, `♥ stall detected (${stall.reason.slice(0, 40)}) · aborting…`);
    notifyTui(ctx, `pi-unkillable: SSE stall detected (${stall.reason}). Aborting hung stream for clean retry.`, "warning");
    ctx.abort();
  }

  pi.on("session_start", (_event, ctx) => {
    shutDown = false;
    lastCtx = ctx;
    const loaded = loadEffectiveConfig(process.env);
    stateDir = loaded.stateDir;
    watchdog.setEnabled(loaded.config.enabled);
    watchdog.setStallTimeoutMs(loaded.config.stallTimeoutMs);
    watchdog.setMaxRetries(loaded.config.maxRetries);
    watchdog.retryBaseMs = loaded.config.retryBaseMs;
    watchdog.retryMaxMs = loaded.config.retryMaxMs;

    const flagTimeout = pi.getFlag("unkillable-timeout");
    if (typeof flagTimeout === "string" && flagTimeout.trim() !== "") {
      const sec = Number(flagTimeout);
      if (Number.isFinite(sec) && sec > 0) {
        watchdog.setStallTimeoutMs(Math.max(200, Math.round(sec * 1000)));
      }
    }
    const flagRetries = pi.getFlag("unkillable-max-retries");
    if (typeof flagRetries === "string" && flagRetries.trim() !== "") {
      const n = Number(flagRetries);
      if (Number.isFinite(n) && n >= 0 && n <= 20) {
        watchdog.setMaxRetries(Math.floor(n));
      }
    }

    renderIdleFooter(ctx);
  });

  pi.on("input", (event) => {
    if (event.source !== "extension") {
      watchdog.cancelPendingRetry();
    }
    return { action: "continue" };
  });

  pi.on("before_agent_start", (event) => {
    if (event.messageType === "user") {
      watchdog.cancelPendingRetry();
    }
  });

  pi.on("before_provider_request", (_event, ctx) => {
    lastCtx = ctx;
    const model = ctx.model as { provider?: string; id?: string; api?: string; baseUrl?: string } | undefined;
    const req = watchdog.onBeforeProviderRequest(
      {
        provider: model?.provider || "unknown",
        model: model?.id || "unknown",
        api: model?.api || "unknown",
      },
      (stall) => handleStall(ctx, stall),
    );
    if (req) {
      persistSnapshot({
        activeRequest: {
          requestId: req.requestId,
          startedAt: new Date(req.startedAt).toISOString(),
          provider: req.provider,
          model: req.model,
          api: req.api,
        },
        lastEndpoint: model?.baseUrl,
      });
      startHeartbeat(ctx);
    }
  });

  pi.on("after_provider_response", (event, ctx) => {
    lastCtx = ctx;
    watchdog.onAfterProviderResponse(event.status, event.headers, (stall) => handleStall(ctx, stall));
    renderActiveFooter(ctx);
  });

  pi.on("provider_stream_event", (event, ctx) => {
    lastCtx = ctx;
    const classified = watchdog.onProviderStreamEvent(event.data, event.api, (stall) => handleStall(ctx, stall));
    if (classified?.kind === "terminal") {
      stopHeartbeat();
    }
  });

  pi.on("message_update", (event, ctx) => {
    lastCtx = ctx;
    watchdog.onMessageUpdate(event.assistantMessageEvent, (stall) => handleStall(ctx, stall));
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message?.role === "assistant") {
      watchdog.onAssistantMessageEnd();
      stopHeartbeat();
      renderIdleFooter(ctx);
    }
  });

  pi.on("tool_execution_start", (_event, ctx) => {
    // Model stream is complete once tools start running; never abort slow local tools.
    watchdog.onToolExecutionStart();
    stopHeartbeat();
    renderIdleFooter(ctx);
  });

  pi.on("turn_end", (event, ctx) => {
    lastCtx = ctx;
    stopHeartbeat();
    const content = Array.isArray((event.message as any)?.content) ? (event.message as any).content : [];
    const hasAssistantContent = content.length > 0;
    const beforeRescues = watchdog.totalRescues;
    const decision = watchdog.onTurnEnd(event.outcome, { hasAssistantContent });

    if (watchdog.totalRescues > beforeRescues) {
      persistSnapshot({ activeRequest: null, event: { type: "stall_rescued", totalRescues: watchdog.totalRescues } });
      notifyTui(ctx, `pi-unkillable: recovered from SSE stall (total rescues: ${watchdog.totalRescues}).`, "info");
    } else {
      persistSnapshot({ activeRequest: null });
    }

    renderIdleFooter(ctx);

    if (decision.wasWatchdogAbort && decision.shouldPruneEmptyAborted && event.messageEntryId) {
      return {
        entries: [
          ...event.entries,
          { type: "context_edit", targetId: event.messageEntryId, replacement: null },
        ],
      };
    }
  });

  pi.on("agent_settled", (event, ctx) => {
    lastCtx = ctx;
    stopHeartbeat();

    const result = watchdog.onAgentSettled(event.aborted, {
      onTriggerRetry: ({ attempt, maxRetries, stall }) => {
        if (shutDown) return;
        if (!ctx.isIdle()) return;
        setFooterStatus(ctx, `♥ retrying ${attempt}/${maxRetries}…`);
        pi.sendMessage(
          {
            customType: RETRY_MESSAGE_TYPE,
            content:
              "The previous LLM SSE stream stalled with zero content deltas and was aborted cleanly by pi-unkillable. Continue responding to the user's latest request directly.",
            display: false,
            details: { attempt, maxRetries, reason: stall.reason },
          },
          { triggerTurn: true },
        );
      },
      onExhausted: ({ stall, maxRetries }) => {
        persistSnapshot({ activeRequest: null, event: { type: "retries_exhausted", maxRetries, reason: stall.reason } });
        pi.appendEntry(EVENT_ENTRY_TYPE, {
          type: "retries_exhausted",
          maxRetries,
          reason: stall.reason,
          recommendedCli: "pi-unkillable reset --verify --json",
        });
        setFooterStatus(ctx, `♥ stalled (${maxRetries}/${maxRetries}) · run /unkillable doctor`);
        notifyTui(
          ctx,
          `pi-unkillable: SSE stream stalled ${maxRetries}x (${stall.reason}). Run /unkillable doctor or \`pi-unkillable reset --verify --json\`.`,
          "error",
        );
      },
    });

    if (result.action === "retry_scheduled") {
      setFooterStatus(
        ctx,
        `♥ retry ${result.attempt}/${result.maxRetries} in ${formatSeconds(result.delayMs)}…`,
      );
    } else if (result.action !== "exhausted") {
      renderIdleFooter(ctx);
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    shutDown = true;
    stopHeartbeat();
    watchdog.dispose();
    persistSnapshot({ activeRequest: null });
    setFooterStatus(ctx || lastCtx, undefined);
  });

  pi.registerCommand("unkillable", {
    description: "SSE silent-hang watchdog & network recovery (status | timeout <sec> | reset | doctor | fallback)",
    getArgumentCompletions: (prefix: string) => {
      const subcommands = [
        { value: "status", label: "status", description: "Show watchdog status, timeout, and stall-rescue counters" },
        { value: "timeout 45", label: "timeout <sec>", description: "Set SSE silent-hang timeout in seconds" },
        { value: "reset", label: "reset", description: "Reset watchdog state, clear dead proxy overrides, and verify endpoint" },
        { value: "doctor", label: "doctor [url]", description: "Run full proxy/DNS/TLS/HTTP network diagnosis" },
        { value: "fallback", label: "fallback [url]", description: "Reset + verify primary and fallback LLM endpoints" },
        { value: "on", label: "on", description: "Enable SSE silent-hang watchdog" },
        { value: "off", label: "off", description: "Disable SSE silent-hang watchdog" },
      ];
      const lower = prefix.trim().toLowerCase();
      const filtered = subcommands.filter((item) => item.value.startsWith(lower));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (rawArgs, ctx) => {
      const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] || "status").toLowerCase();
      const reportOut = (message: string, level: "info" | "warning" | "error" = "info", data?: unknown) => {
        if (ctx.hasUI) {
          ctx.ui.notify(message, level);
        }
        pi.appendEntry(EVENT_ENTRY_TYPE, { command: sub, message, level, data, at: new Date().toISOString() });
      };

      if (sub === "status") {
        const snap = watchdog.getSnapshot();
        const persisted = readState(stateDir);
        const lines = [
          `pi-unkillable v${PACKAGE_VERSION} | enabled=${snap.enabled} | timeout=${formatSeconds(snap.stallTimeoutMs)} | maxRetries=${snap.maxRetries}`,
          `stalls=${snap.totalStallsDetected} | rescues=${snap.totalRescues} | exhausted=${snap.totalExhausted} | inFlight=${Boolean(snap.inFlight)}`,
          persisted.lastProbe
            ? `lastProbe=${persisted.lastProbe.command} exit=${persisted.lastProbe.exit_code} (${persisted.lastProbe.exit_name}) verified=${persisted.lastProbe.verified}`
            : "lastProbe=none (run /unkillable doctor)",
        ];
        renderIdleFooter(ctx);
        reportOut(lines.join("\n"), "info", { snapshot: snap, lastProbe: persisted.lastProbe });
        return;
      }

      if (sub === "on" || sub === "off") {
        const nextEnabled = sub === "on";
        watchdog.setEnabled(nextEnabled);
        persistSnapshot();
        renderIdleFooter(ctx);
        reportOut(`pi-unkillable watchdog ${nextEnabled ? "enabled" : "disabled"}.`, "info");
        return;
      }

      if (sub === "timeout") {
        const rawSec = parts[1];
        const sec = Number(rawSec);
        if (!rawSec || !Number.isFinite(sec) || sec < 1 || sec > 600) {
          reportOut("Usage: /unkillable timeout <seconds> (valid range: 1..600)", "warning");
          return;
        }
        watchdog.setStallTimeoutMs(Math.round(sec * 1000));
        persistSnapshot();
        renderIdleFooter(ctx);
        reportOut(`pi-unkillable stall timeout set to ${sec}s (persisted).`, "info", { stallTimeoutMs: watchdog.stallTimeoutMs });
        return;
      }

      if (sub === "doctor") {
        const explicitUrl = parts[1];
        const targetSpec = explicitUrl ? { url: explicitUrl } : deriveModelProbeTarget(ctx);
        const report = await runDoctor({
          ...targetSpec,
          stateDir,
          env: process.env,
        });
        const summary = [
          `[doctor] exit=${report.exit_code} (${report.exit_name}) verified=${report.verified}`,
          report.failing_layer ? `failing_layer=${report.failing_layer}` : "all checked layers healthy",
          report.shell_fix ? `shell_fix: ${report.shell_fix}` : null,
          report.recommended_command ? `next: ${report.recommended_command}` : null,
        ]
          .filter(Boolean)
          .join(" | ");
        reportOut(summary, report.ok ? "info" : "warning", report);
        return;
      }

      if (sub === "reset") {
        watchdog.reset();
        stopHeartbeat();
        const explicitUrl = parts[1];
        const targetSpec = explicitUrl ? { url: explicitUrl } : deriveModelProbeTarget(ctx);
        const report = await runResetAndVerify({
          ...targetSpec,
          stateDir,
          env: process.env,
          verify: true,
        });
        renderIdleFooter(ctx);
        const summary = [
          `[reset --verify] exit=${report.exit_code} (${report.exit_name}) verified=${report.verified}`,
          report.failing_layer ? `failing_layer=${report.failing_layer}` : "active probe confirmed healthy",
          report.shell_fix ? `shell_fix: ${report.shell_fix}` : null,
        ]
          .filter(Boolean)
          .join(" | ");
        reportOut(summary, report.ok ? "info" : "error", report);
        return;
      }

      if (sub === "fallback") {
        watchdog.reset();
        stopHeartbeat();
        const explicitUrl = parts[1];
        const targetSpec = explicitUrl ? { url: explicitUrl } : deriveModelProbeTarget(ctx);
        const report = await runFallback({
          ...targetSpec,
          stateDir,
          env: process.env,
        });
        renderIdleFooter(ctx);
        const summary = [
          `[fallback] exit=${report.exit_code} (${report.exit_name}) verified=${report.verified}`,
          report.selected_endpoint ? `selected=${report.selected_endpoint}` : "no healthy endpoint found",
          report.switch_hint || null,
        ]
          .filter(Boolean)
          .join(" | ");
        reportOut(summary, report.ok ? "info" : "error", report);
        return;
      }

      reportOut("Usage: /unkillable [status | timeout <sec> | reset [url] | doctor [url] | fallback [url] | on | off]", "info");
    },
  });

  pi.registerTool({
    name: "network_diagnose",
    label: "Network Diagnose",
    description:
      "Diagnose LLM network, proxy, DNS, TLS, and SSE silent-hang issues or run verified local connection reset/fallback recovery (same engine as `pi-unkillable` CLI).",
    promptSnippet: "Diagnose LLM network/proxy/TLS/SSE stalls and run verified local recovery",
    promptGuidelines: [
      "Use network_diagnose when LLM requests stall, fail DNS/TLS/proxy checks, or require verified local recovery or endpoint fallback.",
      "Never claim network recovery succeeded unless network_diagnose returns exit_code 0 and verified=true.",
    ],
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    parameters: NETWORK_DIAGNOSE_SCHEMA,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const targetSpec =
        params.url || params.target
          ? { url: params.url, target: params.target }
          : deriveModelProbeTarget(ctx);
      const commonOpts = {
        ...targetSpec,
        sse: params.sse ?? false,
        timeoutMs: params.timeout_ms,
        sseTimeoutMs: params.sse_timeout_ms,
        fallbackUrls: params.fallback_urls,
        stateDir,
        env: process.env,
        signal,
      };

      let result: any;
      if (params.action === "doctor") {
        result = await runDoctor(commonOpts);
      } else if (params.action === "probe") {
        const targets = resolveTargets(commonOpts, process.env);
        const probed = [];
        for (const t of targets) {
          probed.push(await probeTarget(t, commonOpts));
        }
        const firstFail = probed.find((r) => !r.ok) || null;
        const exitCode = firstFail ? firstFail.exitCode : EXIT_CODES.OK;
        const meta = EXIT_CODE_META[exitCode];
        result = {
          command: "probe",
          ok: exitCode === EXIT_CODES.OK,
          exit_code: exitCode,
          exit_name: meta.name,
          verified: exitCode === EXIT_CODES.OK,
          failing_layer: firstFail ? firstFail.layer : null,
          targets: probed,
        };
      } else if (params.action === "proxy") {
        const audit = await auditProxyEnv(process.env, params.url || null, commonOpts);
        const exitCode = audit.healthy ? EXIT_CODES.OK : EXIT_CODES.PROXY_DEAD;
        result = {
          command: "proxy",
          ok: exitCode === EXIT_CODES.OK,
          exit_code: exitCode,
          exit_name: EXIT_CODE_META[exitCode].name,
          verified: exitCode === EXIT_CODES.OK,
          failing_layer: exitCode === EXIT_CODES.OK ? null : "proxy",
          shell_fix: audit.shellFix,
          proxy: audit,
        };
      } else if (params.action === "reset_verify") {
        watchdog.reset();
        result = await runResetAndVerify({ ...commonOpts, verify: true });
      } else if (params.action === "fallback") {
        watchdog.reset();
        result = await runFallback(commonOpts);
      } else {
        result = {
          command: "status",
          ok: true,
          exit_code: EXIT_CODES.OK,
          exit_name: EXIT_CODE_META[EXIT_CODES.OK].name,
          verified: false,
          watchdog: watchdog.getSnapshot(),
          persisted: readState(stateDir),
        };
      }

      const rawJson = JSON.stringify(result, null, 2);
      const truncated = truncateHead(rawJson, {
        maxBytes: DEFAULT_MAX_BYTES,
        maxLines: DEFAULT_MAX_LINES,
      });

      const headline = `network_diagnose(${params.action}) -> exit_code=${result.exit_code} (${result.exit_name}), verified=${Boolean(result.verified)}`;
      return {
        content: [{ type: "text", text: `${headline}\n\n${truncated.content}` }],
        details: result,
      };
    },
  });
}
