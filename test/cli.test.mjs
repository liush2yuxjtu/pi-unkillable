import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, "..", "bin", "pi-unkillable.mjs");

function runBin(args, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env };
    for (const k of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
      delete cleanEnv[k];
    }
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env: { ...cleanEnv, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function getUnusedPort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

test("pi-unkillable -h outputs flat weak-LLM decision tree and stable exit-code table 0..6", async () => {
  const res = await runBin(["-h"]);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /STEP 1/);
  assert.match(res.stdout, /STEP 2/);
  assert.match(res.stdout, /STEP 3/);
  for (let code = 0; code <= 6; code += 1) {
    assert.match(res.stdout, new RegExp(`IF EXIT_CODE == ${code}`), `missing branch for exit code ${code}`);
  }
  assert.match(res.stdout, /STABLE EXIT CODE TABLE/);
  assert.match(res.stdout, /--json/);
  assert.match(res.stdout, /reset --verify/);

  // JSON help mode also works deterministically
  const jsonHelp = await runBin(["-h", "--json"]);
  assert.equal(jsonHelp.code, 0);
  const parsed = JSON.parse(jsonHelp.stdout);
  assert.equal(parsed.name, "pi-unkillable");
  assert.equal(parsed.exit_codes["5"].name, "UPSTREAM_SSE_HANG");
});

test("CLI detects HTTP 200 ping-only SSE hang (exit 5) and proves recovery on reset --verify (exit 0)", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-unkillable-sse-"));
  let mode = "hang";
  const openSockets = new Set();

  const server = http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on("close", () => openSockets.delete(req.socket));
    if (mode === "hang") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write('event: ping\ndata: {"type":"ping"}\n\n');
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write('event: ping\ndata: {"type":"ping"}\n\n');
      }, 150);
      res.on("close", () => clearInterval(timer));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n');
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"alive"}}\n\n');
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/v1/messages`;

  try {
    // (a) HTTP 200 ping-only hang -> must exit 5 (UPSTREAM_SSE_HANG)
    const hung = await runBin(
      ["probe", "--url", url, "--sse", "--sse-timeout", "550", "--state-dir", stateDir, "--json"],
    );
    assert.equal(hung.code, 5, `expected exit 5, got ${hung.code}: ${hung.stdout}`);
    const hungJson = JSON.parse(hung.stdout);
    assert.equal(hungJson.exit_code, 5);
    assert.equal(hungJson.exit_name, "UPSTREAM_SSE_HANG");
    assert.equal(hungJson.verified, false);
    assert.equal(hungJson.targets[0].http.httpStatus, 200);
    assert.equal(hungJson.targets[0].http.sse.stalled, true);
    assert.ok(hungJson.targets[0].http.sse.pingCount >= 2);
    assert.equal(hungJson.targets[0].http.sse.meaningfulEvents, 0);

    // If still hung during reset --verify -> must exit 6 (NEVER lie about recovery!)
    const stillHung = await runBin(
      ["reset", "--verify", "--url", url, "--sse", "--sse-timeout", "450", "--state-dir", stateDir, "--json"],
    );
    assert.equal(stillHung.code, 6, `expected exit 6 when still hung, got ${stillHung.code}`);
    const stillHungJson = JSON.parse(stillHung.stdout);
    assert.equal(stillHungJson.verified, false);
    assert.equal(stillHungJson.underlying_exit_code, 5);

    // (b) Upstream recovers -> reset --verify --sse proves real content delta -> exit 0!
    mode = "healthy";
    const recovered = await runBin(
      ["reset", "--verify", "--url", url, "--sse", "--sse-timeout", "1000", "--state-dir", stateDir, "--json"],
    );
    assert.equal(recovered.code, 0, `expected exit 0 after recovery, got ${recovered.code}: ${recovered.stdout}`);
    const recJson = JSON.parse(recovered.stdout);
    assert.equal(recJson.verified, true);
    assert.equal(recJson.verification.targets[0].http.sse.stalled, false);
    assert.equal(recJson.verification.targets[0].http.sse.meaningfulEvents, 1);
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise((r) => server.close(r));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("CLI detects dead proxy port (exit 2) and proves verified recovery via reset --verify (exit 0)", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-unkillable-proxy-"));
  const deadPort = await getUnusedPort();

  const healthyServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "local-ok" }] }));
  });
  await new Promise((r) => healthyServer.listen(0, "127.0.0.1", r));
  const { port: targetPort } = healthyServer.address();
  const targetUrl = `http://127.0.0.1:${targetPort}/v1/models`;

  const brokenEnv = {
    HTTP_PROXY: `http://127.0.0.1:${deadPort}`,
    HTTPS_PROXY: `http://127.0.0.1:${deadPort}`,
  };

  try {
    // 1. doctor reports EXIT 2 (PROXY_OR_DEAD_PORT)
    const doc = await runBin(["doctor", "--url", targetUrl, "--state-dir", stateDir, "--json"], brokenEnv);
    assert.equal(doc.code, 2, `expected exit 2 for dead proxy, got ${doc.code}: ${doc.stdout}`);
    const docJson = JSON.parse(doc.stdout);
    assert.equal(docJson.exit_name, "PROXY_OR_DEAD_PORT");
    assert.equal(docJson.failing_layer, "proxy");
    assert.ok(docJson.proxy.deadProxies.includes(`127.0.0.1:${deadPort}`));
    assert.match(docJson.shell_fix, /unset HTTP_PROXY/);

    // 2. proxy subcommand also exits 2
    const prx = await runBin(["proxy", "--url", targetUrl, "--json"], brokenEnv);
    assert.equal(prx.code, 2);

    // 3. env-fix outputs deterministic shell fix
    const envFix = await runBin(["env-fix", "--url", targetUrl], brokenEnv);
    assert.equal(envFix.code, 0);
    assert.match(envFix.stdout, /unset HTTP_PROXY/);

    // 4. reset --verify bypasses dead proxy, writes pi-unkillable-env.sh, actively probes target -> exit 0!
    const rst = await runBin(["reset", "--verify", "--url", targetUrl, "--state-dir", stateDir, "--json"], brokenEnv);
    assert.equal(rst.code, 0, `expected exit 0 after dead-proxy bypass reset, got ${rst.code}: ${rst.stdout}`);
    const rstJson = JSON.parse(rst.stdout);
    assert.equal(rstJson.verified, true);
    assert.equal(rstJson.bypassed_dead_proxy, true);
    assert.ok(rstJson.env_fix_script && fs.existsSync(rstJson.env_fix_script));
    assert.equal(rstJson.verification.targets[0].http.httpStatus, 200);

    // 5. status reports persisted last_probe receipt
    const st = await runBin(["status", "--state-dir", stateDir, "--json"]);
    assert.equal(st.code, 0);
    const stJson = JSON.parse(st.stdout);
    assert.equal(stJson.last_probe.verified, true);
  } finally {
    await new Promise((r) => healthyServer.close(r));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("CLI exit codes cover AUTH (4), DNS (1), RESET_STILL_FAILING (6), and verified fallback (0)", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-unkillable-codes-"));
  const closedPort = await getUnusedPort();

  const authServer = http.createServer((req, res) => {
    if (req.url === "/401") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "healthy" }));
  });
  await new Promise((r) => authServer.listen(0, "127.0.0.1", r));
  const { port } = authServer.address();

  try {
    // Exit 4: HTTP 401
    const authRes = await runBin(["probe", "--url", `http://127.0.0.1:${port}/401`, "--state-dir", stateDir, "--json"]);
    assert.equal(authRes.code, 4);
    assert.equal(JSON.parse(authRes.stdout).exit_name, "AUTH_401_403");

    // Exit 1: DNS NXDOMAIN
    const dnsRes = await runBin(["probe", "--url", "https://nonexistent.invalid/v1/models", "--timeout", "3000", "--state-dir", stateDir, "--json"]);
    assert.equal(dnsRes.code, 1, `expected exit 1 for .invalid DNS, got ${dnsRes.code}: ${dnsRes.stdout}`);
    assert.equal(JSON.parse(dnsRes.stdout).exit_name, "DNS_OR_OFFLINE");

    // Exit 6: reset --verify on dead closed port (never claims verified=true!)
    const deadReset = await runBin([
      "reset",
      "--verify",
      "--url",
      `http://127.0.0.1:${closedPort}/v1/models`,
      "--timeout",
      "1500",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(deadReset.code, 6);
    assert.equal(JSON.parse(deadReset.stdout).verified, false);

    // Exit 0: fallback recovers from dead primary using verified healthy --fallback-url!
    const fb = await runBin([
      "fallback",
      "--url",
      `http://127.0.0.1:${closedPort}/v1/models`,
      "--fallback-url",
      `http://127.0.0.1:${port}/ok`,
      "--timeout",
      "1500",
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(fb.code, 0, `expected exit 0 from fallback, got ${fb.code}: ${fb.stdout}`);
    const fbJson = JSON.parse(fb.stdout);
    assert.equal(fbJson.verified, true);
    assert.equal(fbJson.selected_endpoint, `http://127.0.0.1:${port}/ok`);

    // reset --no-verify explicitly sets verified: false
    const noVerify = await runBin([
      "reset",
      "--no-verify",
      "--url",
      `http://127.0.0.1:${port}/ok`,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(noVerify.code, 0);
    assert.equal(JSON.parse(noVerify.stdout).verified, false);
  } finally {
    await new Promise((r) => authServer.close(r));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
