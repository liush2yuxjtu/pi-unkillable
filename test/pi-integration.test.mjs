import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, "..", "src", "extension.ts");

function writeMockProviderExtension(dir, port) {
  const filePath = path.join(dir, "mock-provider.ts");
  fs.writeFileSync(
    filePath,
    `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.registerProvider("mock-anthropic", {
    name: "Mock Anthropic",
    baseUrl: "http://127.0.0.1:${port}",
    apiKey: "mock-test-key",
    api: "anthropic-messages",
    models: [{
      id: "mock-claude",
      name: "Mock Claude",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 4096,
    }],
  });
}
`,
    "utf8",
  );
  return filePath;
}

test("Pi 1.12.0 real RPC integration: rescues pi#10019 HTTP 200 ping-only hang silently without RPC UI spam", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-unkillable-e2e-"));
  const agentDir = path.join(tmpDir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  let reqCount = 0;
  let req1CloseElapsedMs = null;
  const openSockets = new Set();

  const server = http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on("close", () => openSockets.delete(req.socket));
    reqCount += 1;
    const currentReq = reqCount;
    const startedAt = Date.now();

    req.resume();
    req.on("end", () => {
      if (currentReq === 1) {
        // Exact earendil-works/pi#10019 shape: HTTP 200 + event: ping, ZERO message_start!
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write('event: ping\ndata: {"type":"ping"}\n\n');
        const pingTimer = setInterval(() => {
          if (!res.writableEnded) res.write('event: ping\ndata: {"type":"ping"}\n\n');
        }, 150);
        res.on("close", () => {
          clearInterval(pingTimer);
          req1CloseElapsedMs = Date.now() - startedAt;
        });
        return;
      }

      // Request 2: healthy Anthropic SSE response
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const events = [
        [
          "message_start",
          {
            type: "message_start",
            message: {
              id: "msg_rescued_2",
              type: "message",
              role: "assistant",
              model: "mock-claude",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 12, output_tokens: 0 },
            },
          },
        ],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        [
          "content_block_delta",
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Rescued from pi#10019 ping stall!" } },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } }],
        ["message_stop", { type: "message_stop" }],
      ];
      for (const [name, payload] of events) {
        res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
      res.end();
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const mockExt = writeMockProviderExtension(tmpDir, port);

  try {
    const proc = spawn(
      "pi",
      [
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "-e",
        mockExt,
        "-e",
        EXTENSION_PATH,
        "--provider",
        "mock-anthropic",
        "--model",
        "mock-claude",
      ],
      {
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          PI_UNKILLABLE_TIMEOUT_MS: "650",
          PI_UNKILLABLE_RETRY_BASE_MS: "120",
          PI_UNKILLABLE_RETRY_MAX_MS: "200",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const records = [];
    let stderr = "";
    let buf = "";

    proc.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    proc.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        records.push(obj);
        if (obj.type === "agent_settled" && obj.aborted === false) {
          proc.stdin.end();
        }
      }
    });

    proc.stdin.write(`${JSON.stringify({ id: "cmd-1", type: "get_commands" })}\n`);
    proc.stdin.write(`${JSON.stringify({ id: "prompt-1", type: "prompt", message: "Verify recovery" })}\n`);

    const exitCode = await new Promise((resolve, reject) => {
      const to = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error(`RPC e2e timed out. stderr=${stderr} events=${JSON.stringify(records.map((r) => r.type))}`));
      }, 15_000);
      proc.on("exit", (code) => {
        clearTimeout(to);
        resolve(code);
      });
    });

    assert.equal(exitCode, 0, `expected pi rpc exit 0, got ${exitCode}. stderr=${stderr}`);
    assert.equal(reqCount, 2, "expected Request 1 (hung) + Request 2 (rescued retry)");
    assert.ok(req1CloseElapsedMs !== null && req1CloseElapsedMs >= 500, `expected req1 aborted near 650ms, got ${req1CloseElapsedMs}ms`);

    // Verify /unkillable command registered cleanly
    const cmdResp = records.find((r) => r.type === "response" && r.id === "cmd-1");
    assert.ok(cmdResp?.success, "get_commands failed");
    assert.ok(
      cmdResp.data.commands.some((c) => c.name === "unkillable"),
      "expected /unkillable command in get_commands",
    );

    // Verify ZERO unsolicited extension_ui_request spam in RPC mode!
    const uiRequests = records.filter((r) => r.type === "extension_ui_request");
    assert.equal(uiRequests.length, 0, `RPC mode must stay silent, got UI requests: ${JSON.stringify(uiRequests)}`);

    // Verify final assistant message contains recovered text
    const completedAssistant = records.find(
      (r) => r.type === "message_end" && r.message?.role === "assistant" && r.message?.stopReason === "stop",
    );
    assert.ok(completedAssistant, "expected recovered assistant message");
    assert.equal(completedAssistant.message.content[0].text, "Rescued from pi#10019 ping stall!");

    // Verify persisted watchdog state recorded stall + rescue and cleaned activeRequest on shutdown
    const statePath = path.join(agentDir, "pi-unkillable-state.json");
    assert.ok(fs.existsSync(statePath), "expected persisted state file");
    const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(persisted.activeRequest, null);
    assert.ok(persisted.stats.totalStallsDetected >= 1);
    assert.ok(persisted.stats.totalRescues >= 1);
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pi 1.12.0 real RPC integration: user abort is NOT auto-retried and /unkillable commands work", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-unkillable-abort-"));
  const agentDir = path.join(tmpDir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  let reqCount = 0;
  const openSockets = new Set();

  const server = http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on("close", () => openSockets.delete(req.socket));
    reqCount += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write('event: ping\ndata: {"type":"ping"}\n\n');
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const mockExt = writeMockProviderExtension(tmpDir, port);

  try {
    const proc = spawn(
      "pi",
      [
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "-e",
        mockExt,
        "-e",
        EXTENSION_PATH,
        "--provider",
        "mock-anthropic",
        "--model",
        "mock-claude",
      ],
      {
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          PI_UNKILLABLE_TIMEOUT_MS: "10000",
          PI_UNKILLABLE_RETRY_BASE_MS: "100",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const records = [];
    let buf = "";
    let sawPromptStart = false;
    let settledAborted = false;

    proc.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        records.push(obj);
        if (obj.type === "agent_start" && !sawPromptStart) {
          sawPromptStart = true;
          setTimeout(() => {
            proc.stdin.write(`${JSON.stringify({ id: "abort-1", type: "abort" })}\n`);
          }, 150);
        }
        if (obj.type === "agent_settled" && obj.aborted === true && !settledAborted) {
          settledAborted = true;
          // Wait 350ms to confirm watchdog does NOT schedule any retry on manual user abort
          setTimeout(() => {
            proc.stdin.write(`${JSON.stringify({ id: "cmd-to", type: "prompt", message: "/unkillable timeout 30" })}\n`);
          }, 350);
        }
        if (obj.type === "response" && obj.id === "cmd-to") {
          proc.stdin.end();
        }
      }
    });

    proc.stdin.write(`${JSON.stringify({ id: "p-1", type: "prompt", message: "Start slow turn" })}\n`);

    const exitCode = await new Promise((resolve, reject) => {
      const to = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error("user-abort test timed out"));
      }, 15_000);
      proc.on("exit", (code) => {
        clearTimeout(to);
        resolve(code);
      });
    });

    assert.equal(exitCode, 0);
    assert.equal(reqCount, 1, "user-initiated abort must NOT trigger automatic retry");
    const cmdToResp = records.find((r) => r.type === "response" && r.id === "cmd-to");
    assert.equal(cmdToResp?.success, true);

    const persisted = JSON.parse(fs.readFileSync(path.join(agentDir, "pi-unkillable-state.json"), "utf8"));
    assert.equal(persisted.config.stallTimeoutMs, 30_000);
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pi 1.12.0 real RPC integration: custom tool network_diagnose executes cleanly and returns verified JSON", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-unkillable-tool-"));
  const agentDir = path.join(tmpDir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  let reqCount = 0;
  let capturedTools = [];
  const openSockets = new Set();

  const server = http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on("close", () => openSockets.delete(req.socket));
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    reqCount += 1;
    const currentReq = reqCount;
    let body = "";
    req.on("data", (d) => { body += d.toString("utf8"); });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      if (currentReq === 1 && Array.isArray(parsed.tools)) {
        capturedTools = parsed.tools.map((t) => t.name);
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });

      if (currentReq === 1) {
        const toolInput = JSON.stringify({ action: "probe", url: `http://127.0.0.1:${port}/health` });
        const events = [
          [
            "message_start",
            {
              type: "message_start",
              message: {
                id: "msg_tool_1",
                type: "message",
                role: "assistant",
                model: "mock-claude",
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 0 },
              },
            },
          ],
          [
            "content_block_start",
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "toolu_diag_1", name: "network_diagnose", input: {} },
            },
          ],
          [
            "content_block_delta",
            { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: toolInput } },
          ],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 10 } }],
          ["message_stop", { type: "message_stop" }],
        ];
        for (const [name, payload] of events) {
          res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        res.end();
        return;
      }

      const events = [
        [
          "message_start",
          {
            type: "message_start",
            message: {
              id: "msg_tool_2",
              type: "message",
              role: "assistant",
              model: "mock-claude",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 20, output_tokens: 0 },
            },
          },
        ],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Diagnosis verified healthy." } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
        ["message_stop", { type: "message_stop" }],
      ];
      for (const [name, payload] of events) {
        res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
      res.end();
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const mockExt = writeMockProviderExtension(tmpDir, port);

  try {
    const cleanEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
    for (const k of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
      delete cleanEnv[k];
    }

    const proc = spawn(
      "pi",
      [
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "-e",
        mockExt,
        "-e",
        EXTENSION_PATH,
        "--provider",
        "mock-anthropic",
        "--model",
        "mock-claude",
      ],
      { env: cleanEnv, stdio: ["pipe", "pipe", "pipe"] },
    );

    const records = [];
    let buf = "";
    proc.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        records.push(obj);
        if (obj.type === "agent_settled") {
          proc.stdin.end();
        }
      }
    });

    proc.stdin.write(`${JSON.stringify({ id: "p-tool", type: "prompt", message: "Check health" })}\n`);
    const exitCode = await new Promise((resolve, reject) => {
      const to = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error("tool test timed out"));
      }, 15_000);
      proc.on("exit", (code) => {
        clearTimeout(to);
        resolve(code);
      });
    });

    assert.equal(exitCode, 0);
    assert.ok(capturedTools.includes("network_diagnose"), `expected network_diagnose in declared tools: ${JSON.stringify(capturedTools)}`);
    const toolEnd = records.find((r) => r.type === "tool_execution_end" && r.toolName === "network_diagnose");
    assert.ok(toolEnd, "expected tool_execution_end for network_diagnose");
    assert.equal(toolEnd.isError, false);
    assert.match(toolEnd.result.content[0].text, /exit_code=0 \(HEALTHY\), verified=true/);
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
