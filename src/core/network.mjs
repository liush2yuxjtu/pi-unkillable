import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import {
  DEFAULT_CONFIG,
  EXIT_CODES,
  EXIT_CODE_META,
  PROXY_ENV_KEYS,
  getPresetTargets,
  resolveStateDir,
} from "./constants.mjs";
import {
  clearStaleWatchdogState,
  readState,
  updateState,
  writeEnvFixScript,
} from "./state.mjs";
import { classifyRawSseFrame } from "./watchdog.mjs";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackHost(hostname) {
  if (!hostname) return false;
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(h) || h.startsWith("127.");
}

export function matchesNoProxy(hostname, port, noProxyRaw) {
  if (!noProxyRaw || !hostname) return false;
  const targetHost = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const entries = String(noProxyRaw)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  for (const entry of entries) {
    if (entry === "*") return true;
    let patternHost = entry;
    let patternPort = null;

    if (entry.startsWith("[")) {
      const closing = entry.indexOf("]");
      if (closing !== -1) {
        patternHost = entry.slice(1, closing);
        const rest = entry.slice(closing + 1);
        if (rest.startsWith(":")) patternPort = rest.slice(1);
      }
    } else if (entry.includes(":") && entry.indexOf(":") === entry.lastIndexOf(":")) {
      const [h, p] = entry.split(":");
      patternHost = h;
      patternPort = p;
    }

    if (patternPort && String(port || "") !== patternPort) {
      continue;
    }

    const cleanPattern = patternHost.replace(/^\./, "");
    if (!cleanPattern) continue;
    if (targetHost === cleanPattern) return true;
    if (targetHost.endsWith(`.${cleanPattern}`)) return true;
  }
  return false;
}

export function testTcpPort(host, port, timeoutMs = DEFAULT_CONFIG.proxyProbeTimeoutMs, signal) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve({ ...result, latencyMs: Date.now() - startedAt });
    };

    const socket = net.connect({ host, port });
    socket.setTimeout(timeoutMs);

    const onAbort = () => done({ ok: false, code: "ABORTED", error: "Probe aborted" });
    if (signal) {
      if (signal.aborted) {
        done({ ok: false, code: "ABORTED", error: "Probe aborted" });
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    socket.once("connect", () => done({ ok: true, code: null, error: null }));
    socket.once("timeout", () => done({ ok: false, code: "ETIMEDOUT", error: `TCP connect to ${host}:${port} timed out after ${timeoutMs}ms` }));
    socket.once("error", (err) => done({ ok: false, code: err.code || "TCP_ERROR", error: err.message }));
  });
}

function parseProxyUrl(raw) {
  if (!raw || !String(raw).trim()) return { valid: false, error: "empty proxy value" };
  const trimmed = String(raw).trim();
  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const url = new URL(normalized);
    const protocol = url.protocol.toLowerCase();
    if (!["http:", "https:", "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"].includes(protocol)) {
      return { valid: false, raw: trimmed, error: `unsupported proxy scheme "${protocol}"` };
    }
    const defaultPort = protocol === "https:" ? 443 : protocol.startsWith("socks") ? 1080 : 80;
    const port = url.port ? Number(url.port) : defaultPort;
    if (!url.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return { valid: false, raw: trimmed, error: `invalid proxy host/port in "${trimmed}"` };
    }
    return {
      valid: true,
      raw: trimmed,
      url: url.toString(),
      protocol,
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port,
      auth: url.username ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password || "")}` : null,
    };
  } catch (err) {
    return { valid: false, raw: trimmed, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function auditProxyEnv(env = process.env, targetUrl = null, options = {}) {
  const timeoutMs = options.proxyProbeTimeoutMs ?? DEFAULT_CONFIG.proxyProbeTimeoutMs;
  const vars = {};
  for (const key of PROXY_ENV_KEYS) {
    if (env[key] !== undefined && String(env[key]).trim() !== "") {
      vars[key] = String(env[key]).trim();
    }
  }

  const issues = [];
  const deadProxies = [];
  const checkedProxies = new Map();

  // Check case conflicts (e.g. HTTP_PROXY vs http_proxy)
  for (const pair of [
    ["HTTP_PROXY", "http_proxy"],
    ["HTTPS_PROXY", "https_proxy"],
    ["ALL_PROXY", "all_proxy"],
    ["NO_PROXY", "no_proxy"],
  ]) {
    const [upper, lower] = pair;
    if (vars[upper] && vars[lower] && vars[upper] !== vars[lower]) {
      issues.push({
        kind: "case_conflict",
        severity: "warning",
        vars: pair,
        detail: `${upper} ("${vars[upper]}") differs from ${lower} ("${vars[lower]}")`,
      });
    }
  }

  const proxyVarKeys = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
  const parsedByKey = {};
  for (const key of proxyVarKeys) {
    if (!vars[key]) continue;
    const parsed = parseProxyUrl(vars[key]);
    parsedByKey[key] = parsed;
    if (!parsed.valid) {
      issues.push({
        kind: "invalid_proxy_url",
        severity: "error",
        var: key,
        value: vars[key],
        detail: `${key} is malformed: ${parsed.error}`,
      });
      deadProxies.push(`${key}=${vars[key]}`);
      continue;
    }

    if (parsed.protocol === "https:" && isLoopbackHost(parsed.host)) {
      issues.push({
        kind: "https_loopback_proxy",
        severity: "error",
        var: key,
        value: vars[key],
        detail: `${key} uses https:// on loopback (${parsed.host}:${parsed.port}); local proxies usually expect http://`,
      });
    }

    const endpointKey = `${parsed.host}:${parsed.port}`;
    if (!checkedProxies.has(endpointKey)) {
      const probe = await testTcpPort(parsed.host, parsed.port, timeoutMs, options.signal);
      checkedProxies.set(endpointKey, {
        endpoint: endpointKey,
        host: parsed.host,
        port: parsed.port,
        protocol: parsed.protocol,
        ...probe,
      });
    }
    const status = checkedProxies.get(endpointKey);
    if (!status.ok) {
      issues.push({
        kind: "dead_proxy_port",
        severity: "error",
        var: key,
        endpoint: endpointKey,
        code: status.code,
        detail: `${key} points to unreachable proxy ${endpointKey} (${status.code}: ${status.error})`,
      });
      if (!deadProxies.includes(endpointKey)) {
        deadProxies.push(endpointKey);
      }
    }
  }

  const noProxyValue = vars.NO_PROXY || vars.no_proxy || "";
  let effectiveProxy = null;
  let effectiveProxyVar = null;
  let effectiveProxyDead = false;
  let bypassedByNoProxy = false;

  if (targetUrl) {
    let parsedTarget = null;
    try {
      parsedTarget = typeof targetUrl === "string" ? new URL(targetUrl) : targetUrl;
    } catch {
      parsedTarget = null;
    }
    if (parsedTarget) {
      const targetPort = parsedTarget.port || (parsedTarget.protocol === "https:" ? "443" : "80");
      if (matchesNoProxy(parsedTarget.hostname, targetPort, noProxyValue)) {
        bypassedByNoProxy = true;
      } else {
        const candidates =
          parsedTarget.protocol === "https:"
            ? ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
            : ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
        for (const k of candidates) {
          if (vars[k]) {
            effectiveProxyVar = k;
            effectiveProxy = parsedByKey[k];
            break;
          }
        }
        if (effectiveProxy) {
          if (!effectiveProxy.valid) {
            effectiveProxyDead = true;
          } else {
            const ep = `${effectiveProxy.host}:${effectiveProxy.port}`;
            const status = checkedProxies.get(ep);
            if (!status || !status.ok) {
              effectiveProxyDead = true;
            }
          }
          if (isLoopbackHost(parsedTarget.hostname)) {
            issues.push({
              kind: "loopback_not_in_no_proxy",
              severity: "error",
              var: effectiveProxyVar,
              detail: `Loopback target ${parsedTarget.hostname} is routed through ${effectiveProxyVar} because NO_PROXY lacks 127.0.0.1/localhost`,
            });
          }
        }
      }
    }
  }

  const hasDeadOrBrokenProxy = issues.some(
    (i) => i.kind === "dead_proxy_port" || i.kind === "invalid_proxy_url" || i.kind === "https_loopback_proxy",
  );
  const hasLoopbackNoProxyIssue = issues.some((i) => i.kind === "loopback_not_in_no_proxy");

  const shellFixLines = [];
  if (hasDeadOrBrokenProxy) {
    shellFixLines.push("unset HTTP_PROXY http_proxy HTTPS_PROXY https_proxy ALL_PROXY all_proxy");
  } else if (hasLoopbackNoProxyIssue) {
    const mergedNoProxy = Array.from(
      new Set([
        ...noProxyValue.split(",").map((s) => s.trim()).filter(Boolean),
        "127.0.0.1",
        "localhost",
        "::1",
      ]),
    ).join(",");
    shellFixLines.push(`export NO_PROXY="${mergedNoProxy}"`);
    shellFixLines.push(`export no_proxy="${mergedNoProxy}"`);
  }

  const healthy = targetUrl
    ? !effectiveProxyDead && !hasLoopbackNoProxyIssue && !(effectiveProxy && effectiveProxy.protocol === "https:" && isLoopbackHost(effectiveProxy.host))
    : !hasDeadOrBrokenProxy;

  return {
    vars,
    checkedProxies: Array.from(checkedProxies.values()),
    deadProxies,
    issues,
    effectiveProxy: effectiveProxy && effectiveProxy.valid ? { var: effectiveProxyVar, ...effectiveProxy } : effectiveProxy,
    effectiveProxyDead,
    bypassedByNoProxy,
    healthy,
    shellFixLines,
    shellFix: shellFixLines.length > 0 ? shellFixLines.join(" && ") : null,
  };
}

export async function checkDns(hostname, timeoutMs = DEFAULT_CONFIG.probeTimeoutMs) {
  const cleanHost = String(hostname || "").replace(/^\[|\]$/g, "");
  if (!cleanHost) {
    return { ok: false, skipped: false, addresses: [], code: "EINVAL", error: "Empty hostname", latencyMs: 0 };
  }
  if (net.isIP(cleanHost) !== 0) {
    return { ok: true, skipped: true, addresses: [cleanHost], code: null, error: null, latencyMs: 0 };
  }

  const startedAt = Date.now();
  let timer;
  try {
    const records = await Promise.race([
      dns.promises.lookup(cleanHost, { all: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`DNS lookup timed out for ${cleanHost} after ${timeoutMs}ms`);
          err.code = "ETIMEDOUT";
          reject(err);
        }, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    return {
      ok: true,
      skipped: false,
      addresses: records.map((r) => r.address),
      code: null,
      error: null,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      skipped: false,
      addresses: [],
      code: err?.code || "DNS_ERROR",
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - startedAt,
    };
  }
}

function classifyNetworkError(err, viaProxy) {
  const code = err?.code || "";
  const msg = (err?.message || String(err)).toLowerCase();

  if (viaProxy) {
    return { exitCode: EXIT_CODES.PROXY_DEAD, layer: "proxy" };
  }
  if (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "EAI_FAIL" ||
    code === "ENETUNREACH" ||
    code === "EHOSTUNREACH" ||
    msg.includes("getaddrinfo")
  ) {
    return { exitCode: EXIT_CODES.DNS_OFFLINE, layer: "dns" };
  }
  if (
    code.startsWith("CERT_") ||
    code.startsWith("ERR_TLS_") ||
    code.startsWith("ERR_SSL_") ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "ECONNREFUSED" ||
    code === "EPIPE" ||
    msg.includes("tls") ||
    msg.includes("ssl") ||
    msg.includes("certificate") ||
    msg.includes("timeout") ||
    msg.includes("socket hang up")
  ) {
    return { exitCode: EXIT_CODES.TLS_FIREWALL, layer: "tls" };
  }
  return { exitCode: EXIT_CODES.TLS_FIREWALL, layer: "tls" };
}

function openProxyConnectTunnel(proxy, targetHost, targetPort, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, socket) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(socket);
    };

    const reqHeaders = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (proxy.auth) {
      reqHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(proxy.auth).toString("base64")}`;
    }

    const connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers: reqHeaders,
      timeout: timeoutMs,
    });

    const onAbort = () => {
      connectReq.destroy();
      const err = new Error("Proxy CONNECT aborted");
      err.code = "ABORTED";
      finish(err);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    connectReq.once("connect", (res, socket) => {
      if (res.statusCode === 200) {
        finish(null, socket);
      } else {
        socket.destroy();
        const err = new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`);
        err.code = `PROXY_HTTP_${res.statusCode}`;
        finish(err);
      }
    });
    connectReq.once("timeout", () => {
      connectReq.destroy();
      const err = new Error(`Proxy CONNECT to ${proxy.host}:${proxy.port} timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      finish(err);
    });
    connectReq.once("error", (err) => finish(err));
    connectReq.end();
  });
}

function performHttpProbe(targetUrlObj, options) {
  const {
    method = "GET",
    headers = {},
    body = null,
    timeoutMs = DEFAULT_CONFIG.probeTimeoutMs,
    sse = false,
    sseTimeoutMs = DEFAULT_CONFIG.sseProbeTimeoutMs,
    proxy = null,
    signal = undefined,
  } = options;

  return new Promise(async (resolve) => {
    const startedAt = Date.now();
    const isHttps = targetUrlObj.protocol === "https:";
    const targetPort = targetUrlObj.port ? Number(targetUrlObj.port) : isHttps ? 443 : 80;
    let tunnelSocket = null;
    let tlsSocket = null;

    if (proxy && proxy.protocol.startsWith("socks")) {
      resolve({
        ok: false,
        exitCode: EXIT_CODES.PROXY_DEAD,
        layer: "proxy",
        httpStatus: null,
        latencyMs: Date.now() - startedAt,
        error: `SOCKS proxy (${proxy.url}) requires proxy bypass or HTTP CONNECT proxy for active probe`,
        code: "UNSUPPORTED_SOCKS_PROXY",
      });
      return;
    }

    if (proxy && isHttps) {
      try {
        tunnelSocket = await openProxyConnectTunnel(proxy, targetUrlObj.hostname, targetPort, timeoutMs, signal);
      } catch (err) {
        resolve({
          ok: false,
          exitCode: EXIT_CODES.PROXY_DEAD,
          layer: "proxy",
          httpStatus: null,
          latencyMs: Date.now() - startedAt,
          code: err?.code || "PROXY_CONNECT_ERROR",
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    let settled = false;
    let req = null;
    let sseTimer = null;
    let overallTimer = null;

    const cleanup = () => {
      if (sseTimer) {
        clearTimeout(sseTimer);
        sseTimer = null;
      }
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ...result,
        latencyMs: Date.now() - startedAt,
      });
    };

    const onAbort = () => {
      req?.destroy();
      tlsSocket?.destroy();
      tunnelSocket?.destroy();
      finish({
        ok: false,
        exitCode: EXIT_CODES.TLS_FIREWALL,
        layer: "tls",
        httpStatus: null,
        code: "ABORTED",
        error: "Probe aborted",
      });
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const reqHeaders = {
      "User-Agent": "pi-unkillable/0.1.0",
      Accept: sse ? "text/event-stream, application/json" : "application/json, text/event-stream, */*",
      ...headers,
    };
    if (body !== null && body !== undefined) {
      if (!reqHeaders["Content-Type"] && !reqHeaders["content-type"]) {
        reqHeaders["Content-Type"] = "application/json";
      }
    }

    let requestFn = isHttps ? https.request : http.request;
    let reqOpts;

    if (proxy && !isHttps) {
      // HTTP request through HTTP proxy uses full URL as path
      if (proxy.auth) {
        reqHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(proxy.auth).toString("base64")}`;
      }
      reqHeaders.Host = targetUrlObj.host;
      requestFn = http.request;
      reqOpts = {
        host: proxy.host,
        port: proxy.port,
        method,
        path: targetUrlObj.toString(),
        headers: reqHeaders,
        agent: false,
      };
    } else if (proxy && isHttps && tunnelSocket) {
      reqOpts = {
        host: targetUrlObj.hostname,
        port: targetPort,
        method,
        path: `${targetUrlObj.pathname}${targetUrlObj.search}`,
        headers: reqHeaders,
        agent: false,
        createConnection: () => {
          tlsSocket = tls.connect({
            socket: tunnelSocket,
            servername: targetUrlObj.hostname,
          });
          return tlsSocket;
        },
      };
    } else {
      reqOpts = {
        protocol: targetUrlObj.protocol,
        hostname: targetUrlObj.hostname,
        port: targetPort,
        method,
        path: `${targetUrlObj.pathname}${targetUrlObj.search}`,
        headers: reqHeaders,
        agent: false,
      };
    }

    overallTimer = setTimeout(() => {
      req?.destroy();
      const viaProxy = Boolean(proxy && !isHttps);
      finish({
        ok: false,
        exitCode: viaProxy ? EXIT_CODES.PROXY_DEAD : EXIT_CODES.TLS_FIREWALL,
        layer: viaProxy ? "proxy" : "tls",
        httpStatus: null,
        code: "ETIMEDOUT",
        error: `HTTP request timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    req = requestFn(reqOpts, (res) => {
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }

      const status = res.statusCode || 0;
      const contentType = String(res.headers["content-type"] || "");
      const tlsInfo =
        isHttps && res.socket && typeof res.socket.getProtocol === "function"
          ? {
              protocol: res.socket.getProtocol(),
              authorized: Boolean(res.socket.authorized),
            }
          : null;

      if (status === 401 || status === 403) {
        res.destroy();
        finish({
          ok: false,
          exitCode: EXIT_CODES.AUTH,
          layer: "auth",
          httpStatus: status,
          contentType,
          tls: tlsInfo,
          error: `Endpoint reachable, but rejected credentials with HTTP ${status}`,
        });
        return;
      }

      if (status === 429 || status >= 500) {
        res.destroy();
        finish({
          ok: false,
          exitCode: EXIT_CODES.UPSTREAM_SSE,
          layer: "upstream_sse",
          httpStatus: status,
          contentType,
          tls: tlsInfo,
          error: `Upstream returned HTTP ${status}`,
        });
        return;
      }

      if (status >= 400 && status < 500) {
        res.destroy();
        finish({
          ok: false,
          exitCode: EXIT_CODES.UPSTREAM_SSE,
          layer: "upstream_sse",
          httpStatus: status,
          contentType,
          tls: tlsInfo,
          error: `Endpoint returned HTTP ${status} (check URL path or try --method POST)`,
        });
        return;
      }

      const isSseResponse = contentType.toLowerCase().includes("text/event-stream");
      if (!sse && !isSseResponse) {
        let preview = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (preview.length < 512) preview += chunk.slice(0, 512 - preview.length);
          if (preview.length >= 512) {
            res.destroy();
            finish({
              ok: true,
              exitCode: EXIT_CODES.OK,
              layer: null,
              httpStatus: status,
              contentType,
              tls: tlsInfo,
              sseChecked: false,
            });
          }
        });
        res.on("end", () => {
          finish({
            ok: true,
            exitCode: EXIT_CODES.OK,
            layer: null,
            httpStatus: status,
            contentType,
            tls: tlsInfo,
            sseChecked: false,
          });
        });
        res.on("error", () => {
          finish({
            ok: true,
            exitCode: EXIT_CODES.OK,
            layer: null,
            httpStatus: status,
            contentType,
            tls: tlsInfo,
            sseChecked: false,
          });
        });
        return;
      }

      // Active SSE content-delta liveness probe (detects pi#10019 HTTP 200 + pings hang!)
      const sseStartedAt = Date.now();
      let buffer = "";
      let pingCount = 0;
      let meaningfulEvents = 0;
      let lifecycleEvents = 0;
      let sawMessageStart = false;
      let firstDeltaMs = null;

      sseTimer = setTimeout(() => {
        res.destroy();
        req.destroy();
        finish({
          ok: false,
          exitCode: EXIT_CODES.UPSTREAM_SSE,
          layer: "upstream_sse",
          httpStatus: status,
          contentType,
          tls: tlsInfo,
          sseChecked: true,
          sse: {
            stalled: true,
            pingCount,
            meaningfulEvents,
            lifecycleEvents,
            sawMessageStart,
            elapsedMs: Date.now() - sseStartedAt,
          },
          error: `SSE silent hang detected: HTTP ${status} delivered ${pingCount} ping/keepalive frame(s) and 0 content deltas in ${sseTimeoutMs}ms`,
        });
      }, sseTimeoutMs);

      const processBlock = (rawBlock) => {
        const lines = rawBlock.split(/\r?\n/);
        let eventName = "";
        const dataLines = [];
        let sawComment = false;

        for (const line of lines) {
          if (!line) continue;
          if (line.startsWith(":")) {
            sawComment = true;
            continue;
          }
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }

        if (dataLines.length === 0 && !eventName) {
          if (sawComment) {
            pingCount += 1;
          }
          return;
        }

        const classified = classifyRawSseFrame({
          event: eventName,
          data: dataLines.join("\n"),
        });

        if (classified.kind === "progress") {
          meaningfulEvents += 1;
          if (firstDeltaMs === null) firstDeltaMs = Date.now() - sseStartedAt;
          res.destroy();
          req.destroy();
          finish({
            ok: true,
            exitCode: EXIT_CODES.OK,
            layer: null,
            httpStatus: status,
            contentType,
            tls: tlsInfo,
            sseChecked: true,
            sse: {
              stalled: false,
              pingCount,
              meaningfulEvents,
              lifecycleEvents,
              sawMessageStart,
              firstDeltaMs,
              firstProgressKind: classified.detail,
            },
          });
        } else if (classified.kind === "lifecycle") {
          lifecycleEvents += 1;
          if (classified.detail === "message_start" || classified.detail === "response.created") {
            sawMessageStart = true;
          }
        } else if (classified.kind === "ping") {
          pingCount += 1;
        } else if (classified.kind === "terminal") {
          res.destroy();
          req.destroy();
          if (meaningfulEvents > 0) {
            finish({
              ok: true,
              exitCode: EXIT_CODES.OK,
              layer: null,
              httpStatus: status,
              contentType,
              tls: tlsInfo,
              sseChecked: true,
              sse: { stalled: false, pingCount, meaningfulEvents, lifecycleEvents, sawMessageStart, firstDeltaMs },
            });
          } else {
            finish({
              ok: false,
              exitCode: EXIT_CODES.UPSTREAM_SSE,
              layer: "upstream_sse",
              httpStatus: status,
              contentType,
              tls: tlsInfo,
              sseChecked: true,
              sse: { stalled: true, pingCount, meaningfulEvents, lifecycleEvents, sawMessageStart, elapsedMs: Date.now() - sseStartedAt },
              error: `SSE stream ended with 0 content deltas (${pingCount} ping/keepalive frames)`,
            });
          }
        }
      };

      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (settled) return;
        buffer += chunk;
        let boundary;
        while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const block = buffer.slice(0, boundary);
          const sepMatch = buffer.slice(boundary).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(boundary + (sepMatch ? sepMatch[0].length : 2));
          processBlock(block);
          if (settled) return;
        }
      });

      res.on("end", () => {
        if (settled) return;
        if (buffer.trim()) processBlock(buffer);
        if (settled) return;
        if (meaningfulEvents > 0 || !isSseResponse) {
          finish({
            ok: true,
            exitCode: EXIT_CODES.OK,
            layer: null,
            httpStatus: status,
            contentType,
            tls: tlsInfo,
            sseChecked: true,
            sse: { stalled: false, pingCount, meaningfulEvents, lifecycleEvents, sawMessageStart, firstDeltaMs },
          });
        } else {
          finish({
            ok: false,
            exitCode: EXIT_CODES.UPSTREAM_SSE,
            layer: "upstream_sse",
            httpStatus: status,
            contentType,
            tls: tlsInfo,
            sseChecked: true,
            sse: { stalled: true, pingCount, meaningfulEvents, lifecycleEvents, sawMessageStart, elapsedMs: Date.now() - sseStartedAt },
            error: `SSE stream closed without any content deltas (${pingCount} ping/keepalive frames)`,
          });
        }
      });

      res.on("error", (err) => {
        if (settled) return;
        finish({
          ok: false,
          exitCode: EXIT_CODES.UPSTREAM_SSE,
          layer: "upstream_sse",
          httpStatus: status,
          contentType,
          tls: tlsInfo,
          sseChecked: true,
          error: `SSE stream error after HTTP ${status}: ${err.message}`,
        });
      });
    });

    req.once("error", (err) => {
      const viaProxy = Boolean(proxy && !isHttps);
      const mapped = classifyNetworkError(err, viaProxy);
      finish({
        ok: false,
        exitCode: mapped.exitCode,
        layer: mapped.layer,
        httpStatus: null,
        code: err?.code || "REQUEST_ERROR",
        error: err instanceof Error ? err.message : String(err),
      });
    });

    if (body !== null && body !== undefined) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

export function resolveTargets(options = {}, env = process.env) {
  const presets = getPresetTargets(env);
  if (options.url) {
    return [
      {
        name: "custom",
        label: options.url,
        url: options.url,
        method: options.method || (options.body ? "POST" : "GET"),
        headers: options.headers || {},
        body: options.body ?? null,
        hasCredentials: true,
        local: isLoopbackHost(safeHostname(options.url)),
      },
    ];
  }

  if (options.target) {
    const key = String(options.target).toLowerCase();
    if (key === "all") {
      return Object.values(presets);
    }
    if (presets[key]) {
      return [
        {
          ...presets[key],
          method: options.method || presets[key].method,
          headers: { ...presets[key].headers, ...(options.headers || {}) },
          body: options.body ?? null,
        },
      ];
    }
    throw new Error(`Unknown target preset "${options.target}". Valid presets: openai, anthropic, google, ollama, lmstudio, all`);
  }

  // Auto-select: prefer configured credentials, or last recorded endpoint, else core cloud + local presets
  const stateDir = resolveStateDir(env, options.stateDir);
  const state = readState(stateDir);
  const selected = [];
  if (state.stats?.lastEndpoint && /^https?:\/\//i.test(state.stats.lastEndpoint)) {
    selected.push({
      name: "last-session-endpoint",
      label: state.stats.lastEndpoint,
      url: state.stats.lastEndpoint,
      method: "GET",
      headers: options.headers || {},
      hasCredentials: true,
      local: isLoopbackHost(safeHostname(state.stats.lastEndpoint)),
    });
  }
  for (const preset of [presets.anthropic, presets.openai, presets.google]) {
    if (preset.hasCredentials) {
      selected.push(preset);
    }
  }
  if (selected.length > 0) return selected;
  return [presets.anthropic, presets.openai, presets.google];
}

function safeHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "";
  }
}

export async function probeTarget(target, options = {}) {
  const env = options.env || process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONFIG.probeTimeoutMs;
  const sseTimeoutMs = options.sseTimeoutMs ?? DEFAULT_CONFIG.sseProbeTimeoutMs;
  const bypassProxy = Boolean(options.bypassProxy);
  const sse = Boolean(options.sse);

  let urlObj;
  try {
    urlObj = new URL(target.url);
  } catch (err) {
    return {
      target: target.name,
      url: target.url,
      ok: false,
      exitCode: EXIT_CODES.DNS_OFFLINE,
      layer: "dns",
      error: `Invalid target URL: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const proxyAudit = bypassProxy
    ? {
        vars: {},
        checkedProxies: [],
        deadProxies: [],
        issues: [],
        effectiveProxy: null,
        effectiveProxyDead: false,
        bypassedByNoProxy: false,
        bypassedExplicitly: true,
        healthy: true,
        shellFixLines: [],
        shellFix: null,
      }
    : await auditProxyEnv(env, urlObj, {
        proxyProbeTimeoutMs: options.proxyProbeTimeoutMs ?? DEFAULT_CONFIG.proxyProbeTimeoutMs,
        signal: options.signal,
      });

  if (!bypassProxy && !proxyAudit.healthy) {
    return {
      target: target.name,
      url: target.url,
      ok: false,
      exitCode: EXIT_CODES.PROXY_DEAD,
      layer: "proxy",
      proxy: proxyAudit,
      dns: { ok: null, skipped: true },
      http: null,
      error: proxyAudit.issues.map((i) => i.detail).join("; "),
    };
  }

  const dnsResult =
    proxyAudit.effectiveProxy && !bypassProxy
      ? { ok: true, skipped: true, reason: "delegated_to_proxy", addresses: [], latencyMs: 0 }
      : await checkDns(urlObj.hostname, timeoutMs);

  if (!dnsResult.ok) {
    return {
      target: target.name,
      url: target.url,
      ok: false,
      exitCode: EXIT_CODES.DNS_OFFLINE,
      layer: "dns",
      proxy: proxyAudit,
      dns: dnsResult,
      http: null,
      error: dnsResult.error,
    };
  }

  const httpResult = await performHttpProbe(urlObj, {
    method: target.method || options.method || (options.body ? "POST" : "GET"),
    headers: { ...(target.headers || {}), ...(options.headers || {}) },
    body: target.body ?? options.body ?? null,
    timeoutMs,
    sse,
    sseTimeoutMs,
    proxy: bypassProxy ? null : proxyAudit.effectiveProxy,
    signal: options.signal,
  });

  return {
    target: target.name,
    url: target.url,
    ok: httpResult.ok,
    exitCode: httpResult.exitCode,
    layer: httpResult.layer,
    proxy: proxyAudit,
    dns: dnsResult,
    http: httpResult,
    error: httpResult.error || null,
  };
}

function summarizeReport(command, exitCode, payload) {
  const meta = EXIT_CODE_META[exitCode] || EXIT_CODE_META[EXIT_CODES.RESET_FAILED];
  return {
    command,
    ok: exitCode === EXIT_CODES.OK,
    exit_code: exitCode,
    exit_name: meta.name,
    summary: meta.summary,
    recommended_command: payload.recommended_command !== undefined ? payload.recommended_command : meta.nextCommand,
    timestamp: new Date().toISOString(),
    ...payload,
  };
}

export async function runDoctor(options = {}) {
  const env = options.env || process.env;
  const stateDir = resolveStateDir(env, options.stateDir);
  const targets = resolveTargets(options, env);
  const globalProxyAudit = await auditProxyEnv(env, targets[0]?.url || null, {
    proxyProbeTimeoutMs: options.proxyProbeTimeoutMs,
    signal: options.signal,
  });

  const results = [];
  for (const target of targets) {
    results.push(await probeTarget(target, { ...options, env }));
  }

  const firstFailure = results.find((r) => !r.ok) || null;
  let exitCode = EXIT_CODES.OK;
  let failingLayer = null;

  if (firstFailure) {
    exitCode = firstFailure.exitCode;
    failingLayer = firstFailure.layer;
  } else if (!globalProxyAudit.healthy && !options.bypassProxy) {
    exitCode = EXIT_CODES.PROXY_DEAD;
    failingLayer = "proxy";
  }

  const state = readState(stateDir);
  const urlFlag = options.url ? ` --url ${options.url}` : options.target ? ` --target ${options.target}` : "";
  const sseFlag = options.sse ? " --sse" : "";
  let recommendedCommand = EXIT_CODE_META[exitCode]?.nextCommand || null;
  if (exitCode === EXIT_CODES.PROXY_DEAD || exitCode === EXIT_CODES.TLS_FIREWALL) {
    recommendedCommand = `pi-unkillable reset --verify${urlFlag} --json`;
  } else if (exitCode === EXIT_CODES.UPSTREAM_SSE) {
    recommendedCommand = `pi-unkillable reset --verify${urlFlag}${sseFlag} --json`;
  } else if (exitCode === EXIT_CODES.DNS_OFFLINE) {
    recommendedCommand = `pi-unkillable fallback${urlFlag} --json`;
  }

  const report = summarizeReport("doctor", exitCode, {
    verified: exitCode === EXIT_CODES.OK,
    failing_layer: failingLayer,
    shell_fix: globalProxyAudit.shellFix,
    recommended_command: recommendedCommand,
    proxy: globalProxyAudit,
    targets: results,
    watchdog_state: {
      state_dir: stateDir,
      active_request_stale: Boolean(state.activeRequest),
      bypass_dead_proxy: Boolean(state.overrides?.bypassDeadProxy),
      total_stalls_detected: state.stats?.totalStallsDetected || 0,
      total_rescues: state.stats?.totalRescues || 0,
    },
  });

  try {
    updateState(stateDir, (draft) => {
      draft.lastProbe = {
        command: "doctor",
        at: report.timestamp,
        exit_code: report.exit_code,
        exit_name: report.exit_name,
        verified: report.verified,
        failing_layer: report.failing_layer,
        target_urls: results.map((r) => r.url),
      };
      return draft;
    });
  } catch {
    // Best-effort persistence
  }

  return report;
}

export async function runResetAndVerify(options = {}) {
  const env = options.env || process.env;
  const stateDir = resolveStateDir(env, options.stateDir);
  const verify = options.verify !== false;
  const targets = resolveTargets(options, env);

  // 1. Audit proxy environment BEFORE resetting
  const proxyAudit = await auditProxyEnv(env, targets[0]?.url || null, {
    proxyProbeTimeoutMs: options.proxyProbeTimeoutMs,
    signal: options.signal,
  });

  const resetActions = [];

  // 2. Flush Node global keep-alive agent sockets
  try {
    http.globalAgent.destroy();
    https.globalAgent.destroy();
    resetActions.push("destroyed Node HTTP/HTTPS keep-alive connection pools");
  } catch (err) {
    resetActions.push(`pool destroy warning: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Persist clean watchdog state + dead-proxy bypass override if needed
  const shouldBypassProxy = Boolean(options.bypassProxy) || !proxyAudit.healthy || proxyAudit.deadProxies.length > 0;
  const proxyPatch = {
    bypassDeadProxy: shouldBypassProxy,
    deadProxiesDetected: proxyAudit.deadProxies,
    suggestedNoProxy: proxyAudit.issues.some((i) => i.kind === "loopback_not_in_no_proxy")
      ? "127.0.0.1,localhost,::1"
      : null,
  };
  const cleared = clearStaleWatchdogState(stateDir, proxyPatch);
  resetActions.push(...cleared.actions);

  let envFixPath = null;
  if (proxyAudit.shellFixLines.length > 0) {
    const scriptBody = [
      "# Generated by pi-unkillable reset --verify",
      ...proxyAudit.shellFixLines,
      "",
    ].join("\n");
    envFixPath = writeEnvFixScript(stateDir, scriptBody);
    resetActions.push(`wrote shell proxy fix script to ${envFixPath}`);
  }

  if (!verify) {
    return summarizeReport("reset", EXIT_CODES.OK, {
      verified: false,
      note: "Active verification skipped (--no-verify). Run `pi-unkillable reset --verify --json` to prove recovery.",
      failing_layer: null,
      shell_fix: proxyAudit.shellFix,
      env_fix_script: envFixPath,
      recommended_command: "pi-unkillable reset --verify --json",
      reset_actions: resetActions,
      proxy_before: proxyAudit,
      verification: null,
    });
  }

  // 4. Mandatory active read-back verification probe using repaired path (bypassing dead proxy if detected)
  const verificationResults = [];
  for (const target of targets) {
    verificationResults.push(
      await probeTarget(target, {
        ...options,
        env,
        bypassProxy: shouldBypassProxy,
      }),
    );
  }

  const firstFailure = verificationResults.find((r) => !r.ok) || null;
  const verified = firstFailure === null;
  const exitCode = verified ? EXIT_CODES.OK : EXIT_CODES.RESET_FAILED;
  const underlyingExitCode = firstFailure ? firstFailure.exitCode : EXIT_CODES.OK;
  const failingLayer = firstFailure ? firstFailure.layer : null;

  const urlFlag = options.url ? ` --url ${options.url}` : options.target ? ` --target ${options.target}` : "";
  const recommendedCommand = verified
    ? null
    : underlyingExitCode === EXIT_CODES.AUTH
      ? "pi /login"
      : `pi-unkillable fallback${urlFlag} --json`;

  const report = summarizeReport("reset", exitCode, {
    verified,
    bypassed_dead_proxy: shouldBypassProxy,
    underlying_exit_code: underlyingExitCode,
    failing_layer: failingLayer,
    shell_fix: proxyAudit.shellFix,
    env_fix_script: envFixPath,
    recommended_command: recommendedCommand,
    reset_actions: resetActions,
    proxy_before: proxyAudit,
    verification: {
      verified,
      bypass_proxy_used: shouldBypassProxy,
      targets: verificationResults,
    },
  });

  try {
    updateState(stateDir, (draft) => {
      draft.lastProbe = {
        command: "reset --verify",
        at: report.timestamp,
        exit_code: report.exit_code,
        exit_name: report.exit_name,
        verified: report.verified,
        failing_layer: report.failing_layer,
        target_urls: verificationResults.map((r) => r.url),
      };
      return draft;
    });
  } catch {
    // Best-effort persistence
  }

  return report;
}

export async function runFallback(options = {}) {
  const env = options.env || process.env;
  const stateDir = resolveStateDir(env, options.stateDir);
  const presets = getPresetTargets(env);

  // First run local state + proxy reset & verify primary target(s)
  const resetResult = await runResetAndVerify({ ...options, verify: true });
  if (resetResult.verified) {
    return summarizeReport("fallback", EXIT_CODES.OK, {
      verified: true,
      recovered_via: resetResult.bypassed_dead_proxy ? "primary_after_proxy_bypass" : "primary_after_reset",
      selected_endpoint: resetResult.verification?.targets?.[0]?.url || null,
      failing_layer: null,
      shell_fix: resetResult.shell_fix,
      recommended_command: null,
      primary_reset: resetResult,
      fallbacks: [],
    });
  }

  // Primary still failing -> actively probe ordered fallback candidates
  const candidateMap = new Map();
  const addCandidate = (candidate) => {
    if (!candidate?.url || candidateMap.has(candidate.url)) return;
    candidateMap.set(candidate.url, candidate);
  };

  for (const extraUrl of options.fallbackUrls || []) {
    addCandidate({
      name: "custom-fallback",
      label: extraUrl,
      url: extraUrl,
      method: "GET",
      headers: options.headers || {},
      local: isLoopbackHost(safeHostname(extraUrl)),
    });
  }

  // Check local inference servers first when cloud/primary is broken (fastest offline-safe fallback!)
  addCandidate(presets.ollama);
  addCandidate(presets.lmstudio);

  // Also check any configured alternative cloud endpoints
  for (const preset of [presets.anthropic, presets.openai, presets.google]) {
    if (preset.hasCredentials) {
      addCandidate(preset);
    }
  }

  const primaryUrls = new Set((resetResult.verification?.targets || []).map((t) => t.url));
  const fallbackProbes = [];
  let healthyFallback = null;

  for (const candidate of candidateMap.values()) {
    if (primaryUrls.has(candidate.url)) continue;
    const probed = await probeTarget(candidate, {
      ...options,
      env,
      sse: false,
      bypassProxy: true,
      timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_CONFIG.probeTimeoutMs, 4000),
    });
    fallbackProbes.push(probed);
    if (probed.ok && !healthyFallback) {
      healthyFallback = probed;
    }
  }

  const verified = Boolean(healthyFallback);
  const exitCode = verified ? EXIT_CODES.OK : EXIT_CODES.RESET_FAILED;

  let switchHint = null;
  if (healthyFallback) {
    if (healthyFallback.target === "ollama") {
      switchHint = "Ollama is verified reachable on loopback. Switch Pi to a local Ollama model or inspect /models.";
    } else if (healthyFallback.target === "lmstudio") {
      switchHint = "LM Studio is verified reachable on loopback. Switch Pi to a local LM Studio model.";
    } else {
      switchHint = `Fallback endpoint ${healthyFallback.url} verified reachable (HTTP ${healthyFallback.http?.httpStatus ?? 200}).`;
    }
  }

  const report = summarizeReport("fallback", exitCode, {
    verified,
    recovered_via: healthyFallback ? `fallback:${healthyFallback.target}` : null,
    selected_endpoint: healthyFallback ? healthyFallback.url : null,
    switch_hint: switchHint,
    failing_layer: verified ? null : resetResult.failing_layer,
    shell_fix: resetResult.shell_fix,
    recommended_command: verified ? null : null,
    primary_reset: resetResult,
    fallbacks: fallbackProbes,
  });

  try {
    updateState(stateDir, (draft) => {
      draft.lastProbe = {
        command: "fallback",
        at: report.timestamp,
        exit_code: report.exit_code,
        exit_name: report.exit_name,
        verified: report.verified,
        failing_layer: report.failing_layer,
        selected_endpoint: report.selected_endpoint,
      };
      return draft;
    });
  } catch {
    // Best-effort persistence
  }

  return report;
}
