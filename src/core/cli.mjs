import {
  DEFAULT_CONFIG,
  EXIT_CODES,
  EXIT_CODE_META,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  resolveStateDir,
} from "./constants.mjs";
import {
  auditProxyEnv,
  probeTarget,
  resolveTargets,
  runDoctor,
  runFallback,
  runResetAndVerify,
} from "./network.mjs";
import { loadEffectiveConfig, readState } from "./state.mjs";

export function buildHelpText() {
  return `${PACKAGE_NAME} (alias: pi-revive) v${PACKAGE_VERSION} — LLM Network & SSE Hang Recovery CLI

================================================================================
RECOVERY PLAYBOOK FOR LOCAL / SMALL LLMS (FOLLOW TOP TO BOTTOM, DO NOT SKIP)
================================================================================

STEP 1 — DIAGNOSE CURRENT NETWORK AND ENDPOINT:
  pi-unkillable doctor --json
  (target one endpoint: pi-unkillable doctor --url <URL> --json)
  (test SSE ping hang:  pi-unkillable probe --url <URL> --sse --json)

STEP 2 — READ EXIT CODE AND RUN EXACT MATCHING ACTION:
  IF EXIT_CODE == 0 -> NETWORK HEALTHY. STOP. Resume normal work.
  IF EXIT_CODE == 1 -> DNS OR OFFLINE.
      RUN: pi-unkillable fallback --json
      IF STILL NON-ZERO: Report offline/DNS failure to human. Do NOT loop.
  IF EXIT_CODE == 2 -> DEAD PROXY PORT OR PROXY ENV MISMATCH.
      RUN: pi-unkillable reset --verify --json
      IF EXIT_CODE == 0: Run command in JSON "shell_fix" (unset dead proxy vars), then retry LLM call.
  IF EXIT_CODE == 3 -> TLS HANDSHAKE OR FIREWALL BLOCK.
      RUN: pi-unkillable reset --verify --json
      IF STILL NON-ZERO -> RUN: pi-unkillable fallback --json
  IF EXIT_CODE == 4 -> AUTH REJECTED (HTTP 401/403). Network works; credentials invalid.
      DO NOT RESET NETWORK. Tell human to fix API key or run \`pi /login\`.
  IF EXIT_CODE == 5 -> UPSTREAM 5XX/429 OR SSE SILENT HANG (HTTP 200 + PINGS ONLY).
      RUN: pi-unkillable reset --verify --url <URL> --sse --json
      IF EXIT_CODE == 6 -> RUN: pi-unkillable fallback --json
  IF EXIT_CODE == 6 -> RESET RAN BUT VERIFICATION PROBE STILL FAILED.
      READ JSON "failing_layer" and "recommended_command".
      RUN: pi-unkillable fallback --json
      IF STILL 6: STOP and hand diagnostic JSON to human.

STEP 3 — NEVER CLAIM RECOVERY WITHOUT EXIT_CODE == 0 AND "verified": true:
  Every \`reset --verify\` and \`fallback\` runs an active read-back probe.
  Only treat recovery as verified when EXIT_CODE == 0 and JSON \`"verified": true\`.

================================================================================
STABLE EXIT CODE TABLE
================================================================================
  0  HEALTHY              DNS, proxy, TLS/HTTP, and SSE probe verified OK
  1  DNS_OR_OFFLINE       DNS lookup failed or network unreachable
  2  PROXY_OR_DEAD_PORT   HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY error or dead proxy port
  3  TLS_OR_FIREWALL      TLS handshake, cert error, TCP reset, or connection timeout
  4  AUTH_401_403         Endpoint reachable, but HTTP 401/403 auth/permission error
  5  UPSTREAM_SSE_HANG    HTTP 5xx/429 or HTTP 200 SSE silent hang (pings/silence, 0 deltas)
  6  RESET_STILL_FAILING  Local reset completed, but active verification probe still failed

================================================================================
COMMANDS (ALL SUPPORT --json)
================================================================================
  doctor   [opts]   Full layered audit: proxy env -> DNS -> TCP/TLS -> HTTP/SSE -> watchdog state
  probe    [opts]   Active endpoint probe (add --sse to detect HTTP 200 ping-only silent hangs)
  proxy    [opts]   Audit HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY & test proxy port liveness
  reset    [opts]   Clear stale watchdog state, bypass dead proxy, and actively verify (--verify)
  fallback [opts]   Reset + actively probe primary & fallback endpoints (cloud + Ollama/LM Studio)
  status   [opts]   Show persisted pi-unkillable watchdog config, stall stats, and last probe
  env-fix  [opts]   Print safe POSIX shell commands to fix dead proxy / NO_PROXY env vars

================================================================================
OPTIONS
================================================================================
  --url <URL>                Exact endpoint URL to probe or verify
  --target <NAME>            Preset: openai | anthropic | google | ollama | lmstudio | all
  --fallback-url <URL>       Extra fallback URL for \`fallback\` (repeatable)
  --sse                      Require at least one real SSE content/tool delta (catch ping hangs)
  --method <GET|POST|HEAD>   HTTP method for probe (default: GET, or POST when --body is set)
  --body <JSON>              Optional JSON request body for POST probe
  --header <K:V>             Extra HTTP header (repeatable)
  --timeout <MS>             Network/HTTP timeout in ms (default: ${DEFAULT_CONFIG.probeTimeoutMs})
  --sse-timeout <MS>         Max wait in ms for first real SSE delta (default: ${DEFAULT_CONFIG.sseProbeTimeoutMs})
  --verify                   Run active read-back verification probe (default ON for reset/fallback)
  --no-verify                Skip post-reset verification probe (sets verified=false)
  --bypass-proxy             Force direct connection bypassing proxy env vars
  --state-dir <DIR>          Override state directory (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)
  --json                     Output deterministic single-object JSON on stdout
  -h, --help                 Show this recovery playbook
  -v, --version              Show version
`;
}

function parseHeader(raw) {
  const idx = raw.indexOf(":");
  if (idx <= 0) {
    throw new Error(`Invalid --header "${raw}" (expected "Key: Value")`);
  }
  return [raw.slice(0, idx).trim(), raw.slice(idx + 1).trim()];
}

export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    command: null,
    help: false,
    version: false,
    json: false,
    url: null,
    target: null,
    fallbackUrls: [],
    sse: false,
    method: null,
    body: null,
    headers: {},
    timeoutMs: DEFAULT_CONFIG.probeTimeoutMs,
    sseTimeoutMs: DEFAULT_CONFIG.sseProbeTimeoutMs,
    verify: true,
    bypassProxy: false,
    stateDir: null,
  };

  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === "-h" || token === "--help") {
      opts.help = true;
      i += 1;
      continue;
    }
    if (token === "-v" || token === "--version") {
      opts.version = true;
      i += 1;
      continue;
    }
    if (token === "--json") {
      opts.json = true;
      i += 1;
      continue;
    }
    if (token === "--sse") {
      opts.sse = true;
      i += 1;
      continue;
    }
    if (token === "--verify") {
      opts.verify = true;
      i += 1;
      continue;
    }
    if (token === "--no-verify") {
      opts.verify = false;
      i += 1;
      continue;
    }
    if (token === "--bypass-proxy") {
      opts.bypassProxy = true;
      i += 1;
      continue;
    }

    const nextValue = () => {
      if (i + 1 >= args.length) {
        throw new Error(`Missing value for option ${token}`);
      }
      i += 2;
      return args[i - 1];
    };

    if (token === "--url") {
      opts.url = nextValue();
      continue;
    }
    if (token === "--target") {
      opts.target = nextValue();
      continue;
    }
    if (token === "--fallback-url") {
      opts.fallbackUrls.push(nextValue());
      continue;
    }
    if (token === "--method") {
      opts.method = nextValue().toUpperCase();
      continue;
    }
    if (token === "--body") {
      opts.body = nextValue();
      continue;
    }
    if (token === "--header") {
      const [k, v] = parseHeader(nextValue());
      opts.headers[k] = v;
      continue;
    }
    if (token === "--timeout") {
      const n = Number(nextValue());
      if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid --timeout value");
      opts.timeoutMs = Math.floor(n);
      continue;
    }
    if (token === "--sse-timeout") {
      const n = Number(nextValue());
      if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid --sse-timeout value");
      opts.sseTimeoutMs = Math.floor(n);
      continue;
    }
    if (token === "--state-dir") {
      opts.stateDir = nextValue();
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`Unknown option: ${token}`);
    }
    if (!opts.command) {
      opts.command = token.toLowerCase();
      i += 1;
      continue;
    }
    throw new Error(`Unexpected positional argument: ${token}`);
  }

  return opts;
}

function formatHumanReport(report) {
  const lines = [];
  const badge = report.ok ? "OK" : "FAIL";
  lines.push(`[${badge}] ${PACKAGE_NAME} ${report.command} -> exit ${report.exit_code} (${report.exit_name})`);
  if (report.summary) lines.push(`Summary: ${report.summary}`);
  if (report.verified !== undefined) lines.push(`Verified: ${report.verified ? "true" : "false"}`);
  if (report.failing_layer) lines.push(`Failing layer: ${report.failing_layer}`);

  if (Array.isArray(report.reset_actions) && report.reset_actions.length > 0) {
    lines.push("Reset actions:");
    for (const action of report.reset_actions) {
      lines.push(`  - ${action}`);
    }
  }

  if (report.proxy && Array.isArray(report.proxy.issues) && report.proxy.issues.length > 0) {
    lines.push("Proxy issues:");
    for (const issue of report.proxy.issues) {
      lines.push(`  - [${issue.kind}] ${issue.detail}`);
    }
  }

  const targetList = report.targets || report.verification?.targets || [];
  if (Array.isArray(targetList) && targetList.length > 0) {
    lines.push("Targets:");
    for (const t of targetList) {
      const statusStr = t.ok ? "OK" : `FAIL(exit=${t.exitCode}, layer=${t.layer})`;
      const httpStr = t.http?.httpStatus ? ` HTTP=${t.http.httpStatus}` : "";
      const sseStr = t.http?.sseChecked
        ? ` SSE(deltas=${t.http.sse?.meaningfulEvents ?? 0}, pings=${t.http.sse?.pingCount ?? 0}, stalled=${Boolean(t.http.sse?.stalled)})`
        : "";
      lines.push(`  - ${t.url} -> ${statusStr}${httpStr}${sseStr}${t.error ? ` :: ${t.error}` : ""}`);
    }
  }

  if (Array.isArray(report.fallbacks) && report.fallbacks.length > 0) {
    lines.push("Fallbacks probed:");
    for (const fb of report.fallbacks) {
      lines.push(`  - ${fb.target} (${fb.url}) -> ${fb.ok ? "OK" : `FAIL(${fb.exitCode})`}${fb.error ? ` :: ${fb.error}` : ""}`);
    }
  }

  if (report.selected_endpoint) {
    lines.push(`Selected endpoint: ${report.selected_endpoint}`);
  }
  if (report.switch_hint) {
    lines.push(`Hint: ${report.switch_hint}`);
  }
  if (report.shell_fix) {
    lines.push(`Shell fix: ${report.shell_fix}`);
  }
  if (report.recommended_command) {
    lines.push(`Next command: ${report.recommended_command}`);
  }
  if (report.watchdog_config) {
    const c = report.watchdog_config;
    const s = report.watchdog_stats || {};
    lines.push(`Watchdog: enabled=${c.enabled} timeout=${c.stallTimeoutMs}ms maxRetries=${c.maxRetries} stalls=${s.totalStallsDetected ?? 0} rescues=${s.totalRescues ?? 0}`);
  }

  return `${lines.join("\n")}\n`;
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || ((text) => process.stdout.write(text));
  const stderr = io.stderr || ((text) => process.stderr.write(text));
  const env = io.env || process.env;

  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${message}\nRun \`pi-unkillable -h\` for usage.\n`);
    return EXIT_CODES.RESET_FAILED;
  }

  if (opts.version) {
    if (opts.json) {
      stdout(`${JSON.stringify({ name: PACKAGE_NAME, version: PACKAGE_VERSION })}\n`);
    } else {
      stdout(`${PACKAGE_NAME} ${PACKAGE_VERSION}\n`);
    }
    return EXIT_CODES.OK;
  }

  if (opts.help || !opts.command || opts.command === "help") {
    if (opts.json) {
      stdout(
        `${JSON.stringify({
          name: PACKAGE_NAME,
          version: PACKAGE_VERSION,
          exit_codes: EXIT_CODE_META,
          commands: ["doctor", "probe", "proxy", "reset", "fallback", "status", "env-fix"],
          help_text: buildHelpText(),
        }, null, 2)}\n`,
      );
    } else {
      stdout(buildHelpText());
    }
    return EXIT_CODES.OK;
  }

  const commonOpts = {
    env,
    url: opts.url,
    target: opts.target,
    fallbackUrls: opts.fallbackUrls,
    sse: opts.sse,
    method: opts.method,
    body: opts.body,
    headers: opts.headers,
    timeoutMs: opts.timeoutMs,
    sseTimeoutMs: opts.sseTimeoutMs,
    verify: opts.verify,
    bypassProxy: opts.bypassProxy,
    stateDir: opts.stateDir,
  };

  let report;
  try {
    if (opts.command === "doctor") {
      report = await runDoctor(commonOpts);
    } else if (opts.command === "probe") {
      const targets = resolveTargets(commonOpts, env);
      const results = [];
      for (const target of targets) {
        results.push(await probeTarget(target, commonOpts));
      }
      const firstFailure = results.find((r) => !r.ok) || null;
      const exitCode = firstFailure ? firstFailure.exitCode : EXIT_CODES.OK;
      const meta = EXIT_CODE_META[exitCode];
      const urlFlag = opts.url ? ` --url ${opts.url}` : opts.target ? ` --target ${opts.target}` : "";
      const sseFlag = opts.sse ? " --sse" : "";
      report = {
        command: "probe",
        ok: exitCode === EXIT_CODES.OK,
        exit_code: exitCode,
        exit_name: meta.name,
        summary: meta.summary,
        verified: exitCode === EXIT_CODES.OK,
        failing_layer: firstFailure ? firstFailure.layer : null,
        shell_fix: results.find((r) => r.proxy?.shellFix)?.proxy?.shellFix || null,
        recommended_command:
          exitCode === EXIT_CODES.OK
            ? null
            : exitCode === EXIT_CODES.AUTH
              ? "pi /login"
              : exitCode === EXIT_CODES.DNS_OFFLINE
                ? `pi-unkillable fallback${urlFlag} --json`
                : `pi-unkillable reset --verify${urlFlag}${sseFlag} --json`,
        timestamp: new Date().toISOString(),
        targets: results,
      };
    } else if (opts.command === "proxy") {
      const proxyAudit = await auditProxyEnv(env, opts.url || null, commonOpts);
      const exitCode = proxyAudit.healthy ? EXIT_CODES.OK : EXIT_CODES.PROXY_DEAD;
      const meta = EXIT_CODE_META[exitCode];
      report = {
        command: "proxy",
        ok: exitCode === EXIT_CODES.OK,
        exit_code: exitCode,
        exit_name: meta.name,
        summary: meta.summary,
        verified: exitCode === EXIT_CODES.OK,
        failing_layer: exitCode === EXIT_CODES.OK ? null : "proxy",
        shell_fix: proxyAudit.shellFix,
        recommended_command: exitCode === EXIT_CODES.OK ? null : "pi-unkillable reset --verify --json",
        timestamp: new Date().toISOString(),
        proxy: proxyAudit,
      };
    } else if (opts.command === "reset") {
      report = await runResetAndVerify(commonOpts);
    } else if (opts.command === "fallback") {
      report = await runFallback(commonOpts);
    } else if (opts.command === "status") {
      const { stateDir, state, config } = loadEffectiveConfig(env, opts.stateDir);
      const proxyAudit = await auditProxyEnv(env, opts.url || null, commonOpts);
      const exitCode = proxyAudit.healthy ? EXIT_CODES.OK : EXIT_CODES.PROXY_DEAD;
      const meta = EXIT_CODE_META[exitCode];
      report = {
        command: "status",
        ok: exitCode === EXIT_CODES.OK,
        exit_code: exitCode,
        exit_name: meta.name,
        summary: meta.summary,
        verified: false,
        failing_layer: exitCode === EXIT_CODES.OK ? null : "proxy",
        shell_fix: proxyAudit.shellFix,
        recommended_command: exitCode === EXIT_CODES.OK ? null : "pi-unkillable reset --verify --json",
        timestamp: new Date().toISOString(),
        state_dir: stateDir,
        watchdog_config: config,
        watchdog_stats: state.stats,
        overrides: state.overrides,
        active_request: state.activeRequest,
        last_probe: state.lastProbe,
        recent_events: state.recentEvents,
        proxy: proxyAudit,
      };
    } else if (opts.command === "env-fix") {
      const proxyAudit = await auditProxyEnv(env, opts.url || null, commonOpts);
      if (opts.json) {
        report = {
          command: "env-fix",
          ok: true,
          exit_code: EXIT_CODES.OK,
          exit_name: EXIT_CODE_META[EXIT_CODES.OK].name,
          needs_fix: proxyAudit.shellFixLines.length > 0,
          shell_fix_lines: proxyAudit.shellFixLines,
          shell_fix: proxyAudit.shellFix,
          timestamp: new Date().toISOString(),
        };
      } else {
        if (proxyAudit.shellFixLines.length === 0) {
          stdout("# No proxy environment fixes required\n");
        } else {
          stdout(`${proxyAudit.shellFixLines.join("\n")}\n`);
        }
        return EXIT_CODES.OK;
      }
    } else {
      stderr(`Unknown command: ${opts.command}\nRun \`pi-unkillable -h\` for usage.\n`);
      return EXIT_CODES.RESET_FAILED;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      stdout(
        `${JSON.stringify({
          command: opts.command,
          ok: false,
          exit_code: EXIT_CODES.RESET_FAILED,
          exit_name: EXIT_CODE_META[EXIT_CODES.RESET_FAILED].name,
          verified: false,
          error: message,
        }, null, 2)}\n`,
      );
    } else {
      stderr(`Error: ${message}\n`);
    }
    return EXIT_CODES.RESET_FAILED;
  }

  if (opts.json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout(formatHumanReport(report));
  }
  return report.exit_code;
}
