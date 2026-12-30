import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DEFAULT_CONFIG, resolveStateDir } from "./constants.mjs";

const STATE_FILENAME = "pi-unkillable-state.json";
const ENV_FIX_FILENAME = "pi-unkillable-env.sh";

export function getStateFilePath(stateDir) {
  return path.join(stateDir, STATE_FILENAME);
}

export function getEnvFixFilePath(stateDir) {
  return path.join(stateDir, ENV_FIX_FILENAME);
}

export function createEmptyState() {
  return {
    version: 1,
    updatedAt: null,
    config: {
      enabled: DEFAULT_CONFIG.enabled,
      stallTimeoutMs: DEFAULT_CONFIG.stallTimeoutMs,
      maxRetries: DEFAULT_CONFIG.maxRetries,
      retryBaseMs: DEFAULT_CONFIG.retryBaseMs,
      retryMaxMs: DEFAULT_CONFIG.retryMaxMs,
    },
    overrides: {
      bypassDeadProxy: false,
      deadProxiesDetected: [],
      suggestedNoProxy: null,
      updatedAt: null,
    },
    activeRequest: null,
    stats: {
      totalStallsDetected: 0,
      totalRescues: 0,
      totalExhausted: 0,
      lastStallAt: null,
      lastRescueAt: null,
      lastEndpoint: null,
    },
    lastProbe: null,
    recentEvents: [],
  };
}

export function readState(stateDir) {
  const filePath = getStateFilePath(stateDir);
  const base = createEmptyState();
  try {
    if (!fs.existsSync(filePath)) return base;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return base;
    return {
      ...base,
      ...parsed,
      config: { ...base.config, ...(parsed.config || {}) },
      overrides: { ...base.overrides, ...(parsed.overrides || {}) },
      stats: { ...base.stats, ...(parsed.stats || {}) },
      recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents.slice(-20) : [],
    };
  } catch {
    return base;
  }
}

export function writeState(stateDir, state) {
  fs.mkdirSync(stateDir, { recursive: true });
  const filePath = getStateFilePath(stateDir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = {
    ...state,
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return payload;
}

export function updateState(stateDir, updater) {
  const current = readState(stateDir);
  const next = updater(structuredClone(current)) || current;
  return writeState(stateDir, next);
}

export function writeEnvFixScript(stateDir, scriptBody) {
  fs.mkdirSync(stateDir, { recursive: true });
  const filePath = getEnvFixFilePath(stateDir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, scriptBody, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return filePath;
}

function parsePositiveInt(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

function parseNonNegativeInt(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.floor(n);
}

export function loadEffectiveConfig(env = process.env, explicitStateDir) {
  const stateDir = resolveStateDir(env, explicitStateDir);
  const state = readState(stateDir);
  const cfg = {
    ...DEFAULT_CONFIG,
    ...state.config,
  };

  const envEnabled = env.PI_UNKILLABLE_ENABLED;
  if (envEnabled !== undefined && envEnabled !== "") {
    cfg.enabled = !["0", "false", "off", "no"].includes(String(envEnabled).toLowerCase());
  }

  const envTimeoutMs = parsePositiveInt(env.PI_UNKILLABLE_TIMEOUT_MS);
  const envTimeoutSec = parsePositiveInt(env.PI_UNKILLABLE_TIMEOUT_SEC);
  if (envTimeoutMs !== undefined) {
    cfg.stallTimeoutMs = envTimeoutMs;
  } else if (envTimeoutSec !== undefined) {
    cfg.stallTimeoutMs = envTimeoutSec * 1000;
  }

  const envMaxRetries = parseNonNegativeInt(env.PI_UNKILLABLE_MAX_RETRIES);
  if (envMaxRetries !== undefined) {
    cfg.maxRetries = envMaxRetries;
  }

  const envRetryBaseMs = parsePositiveInt(env.PI_UNKILLABLE_RETRY_BASE_MS);
  if (envRetryBaseMs !== undefined) {
    cfg.retryBaseMs = envRetryBaseMs;
  }

  const envRetryMaxMs = parsePositiveInt(env.PI_UNKILLABLE_RETRY_MAX_MS);
  if (envRetryMaxMs !== undefined) {
    cfg.retryMaxMs = envRetryMaxMs;
  }

  return { stateDir, state, config: cfg };
}

export function clearStaleWatchdogState(stateDir, proxyOverridePatch = null) {
  const actions = [];
  const next = updateState(stateDir, (draft) => {
    if (draft.activeRequest) {
      actions.push(`cleared stale active request (${draft.activeRequest.requestId || "unknown"})`);
      draft.activeRequest = null;
    } else {
      actions.push("verified no stale active request marker");
    }

    if (proxyOverridePatch) {
      draft.overrides = {
        ...draft.overrides,
        ...proxyOverridePatch,
        updatedAt: new Date().toISOString(),
      };
      actions.push(
        proxyOverridePatch.bypassDeadProxy
          ? `enabled dead-proxy bypass override (${(proxyOverridePatch.deadProxiesDetected || []).join(", ") || "proxy"})`
          : "cleared stale dead-proxy bypass override",
      );
    }

    return draft;
  });

  return { state: next, actions };
}
