import os from "node:os";
import path from "node:path";

export const PACKAGE_NAME = "pi-unkillable";
export const PACKAGE_VERSION = "0.1.0";

export const EXIT_CODES = Object.freeze({
  OK: 0,
  DNS_OFFLINE: 1,
  PROXY_DEAD: 2,
  TLS_FIREWALL: 3,
  AUTH: 4,
  UPSTREAM_SSE: 5,
  RESET_FAILED: 6,
});

export const EXIT_CODE_META = Object.freeze({
  [EXIT_CODES.OK]: {
    code: 0,
    name: "HEALTHY",
    summary: "DNS, proxy, TLS/HTTP, and SSE probe verified OK",
    nextCommand: null,
  },
  [EXIT_CODES.DNS_OFFLINE]: {
    code: 1,
    name: "DNS_OR_OFFLINE",
    summary: "DNS lookup failed or network unreachable",
    nextCommand: "pi-unkillable fallback --json",
  },
  [EXIT_CODES.PROXY_DEAD]: {
    code: 2,
    name: "PROXY_OR_DEAD_PORT",
    summary: "Proxy environment misconfiguration or dead/refused proxy port",
    nextCommand: "pi-unkillable reset --verify --json",
  },
  [EXIT_CODES.TLS_FIREWALL]: {
    code: 3,
    name: "TLS_OR_FIREWALL",
    summary: "TLS handshake, certificate error, TCP reset, or connection timeout",
    nextCommand: "pi-unkillable reset --verify --json",
  },
  [EXIT_CODES.AUTH]: {
    code: 4,
    name: "AUTH_401_403",
    summary: "Endpoint reachable, but HTTP 401/403 authentication or permission rejected",
    nextCommand: "pi /login",
  },
  [EXIT_CODES.UPSTREAM_SSE]: {
    code: 5,
    name: "UPSTREAM_SSE_HANG",
    summary: "Upstream HTTP 5xx/429 or HTTP 200 SSE silent hang (pings/silence with 0 deltas)",
    nextCommand: "pi-unkillable reset --verify --sse --json",
  },
  [EXIT_CODES.RESET_FAILED]: {
    code: 6,
    name: "RESET_STILL_FAILING",
    summary: "Local reset completed, but active verification probe still failed",
    nextCommand: "pi-unkillable fallback --json",
  },
});

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  stallTimeoutMs: 45_000,
  maxRetries: 3,
  retryBaseMs: 1_200,
  retryMaxMs: 12_000,
  jitterRatio: 0.25,
  probeTimeoutMs: 8_000,
  sseProbeTimeoutMs: 5_000,
  proxyProbeTimeoutMs: 1_500,
});

export const PROXY_ENV_KEYS = Object.freeze([
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
]);

export function resolveStateDir(env = process.env, explicitDir) {
  if (explicitDir && String(explicitDir).trim()) {
    return path.resolve(String(explicitDir).trim());
  }
  if (env.PI_UNKILLABLE_STATE_DIR && env.PI_UNKILLABLE_STATE_DIR.trim()) {
    return path.resolve(env.PI_UNKILLABLE_STATE_DIR.trim());
  }
  if (env.PI_CODING_AGENT_DIR && env.PI_CODING_AGENT_DIR.trim()) {
    return path.resolve(env.PI_CODING_AGENT_DIR.trim());
  }
  return path.join(os.homedir(), ".pi", "agent");
}

function normalizeBaseUrl(raw, fallback) {
  const value = (raw || fallback || "").trim();
  return value.replace(/\/+$/, "");
}

export function getPresetTargets(env = process.env) {
  const openaiBase = normalizeBaseUrl(env.OPENAI_BASE_URL, "https://api.openai.com/v1");
  const anthropicBase = normalizeBaseUrl(env.ANTHROPIC_BASE_URL, "https://api.anthropic.com");
  const googleBase = normalizeBaseUrl(env.GEMINI_BASE_URL, "https://generativelanguage.googleapis.com");
  const ollamaRaw = (env.OLLAMA_HOST || "http://127.0.0.1:11434").trim();
  const ollamaBase = /^https?:\/\//i.test(ollamaRaw)
    ? normalizeBaseUrl(ollamaRaw, "http://127.0.0.1:11434")
    : normalizeBaseUrl(`http://${ollamaRaw}`, "http://127.0.0.1:11434");
  const lmstudioBase = normalizeBaseUrl(env.LM_STUDIO_HOST, "http://127.0.0.1:1234");

  const openaiKey = env.OPENAI_API_KEY || "";
  const anthropicKey = env.ANTHROPIC_API_KEY || "";
  const googleKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "";

  return {
    openai: {
      name: "openai",
      label: "OpenAI API",
      url: openaiBase.endsWith("/models") ? openaiBase : `${openaiBase}/models`,
      method: "GET",
      headers: openaiKey ? { Authorization: `Bearer ${openaiKey}` } : {},
      hasCredentials: Boolean(openaiKey),
      local: false,
    },
    anthropic: {
      name: "anthropic",
      label: "Anthropic API",
      url: anthropicBase.endsWith("/v1")
        ? `${anthropicBase}/models`
        : anthropicBase.endsWith("/models")
          ? anthropicBase
          : `${anthropicBase}/v1/models`,
      method: "GET",
      headers: {
        "anthropic-version": "2023-06-01",
        ...(anthropicKey ? { "x-api-key": anthropicKey } : {}),
      },
      hasCredentials: Boolean(anthropicKey),
      local: false,
    },
    google: {
      name: "google",
      label: "Google Gemini API",
      url: googleBase.includes("/models")
        ? googleBase
        : `${googleBase}/v1beta/models`,
      method: "GET",
      headers: googleKey ? { "x-goog-api-key": googleKey } : {},
      hasCredentials: Boolean(googleKey),
      local: false,
    },
    ollama: {
      name: "ollama",
      label: "Local Ollama",
      url: `${ollamaBase}/api/tags`,
      method: "GET",
      headers: {},
      hasCredentials: true,
      local: true,
    },
    lmstudio: {
      name: "lmstudio",
      label: "Local LM Studio",
      url: lmstudioBase.endsWith("/v1") ? `${lmstudioBase}/models` : `${lmstudioBase}/v1/models`,
      method: "GET",
      headers: {},
      hasCredentials: true,
      local: true,
    },
  };
}
