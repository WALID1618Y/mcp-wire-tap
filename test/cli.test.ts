import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parseCliArgs } from "../src/cli.ts";

const CLI_PATH = resolve(process.cwd(), "dist", "cli.js");

test("parseCliArgs parses inspect, options, and passthrough commands cleanly", () => {
  const parsed = parseCliArgs(["inspect", "--max-tokens", "500", "--format", "json", "--", "node", "srv.js"]);
  assert.equal(parsed.mode, "inspect");
  assert.equal(parsed.maxTokens, 500);
  assert.equal(parsed.format, "json");
  assert.equal(parsed.command, "node");
  assert.deepEqual(parsed.args, ["srv.js"]);
});

test("mcp-wire-tap inspect & proxy work end-to-end against a stdio MCP mock server", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-wire-tap-test-"));
  const serverPath = join(dir, "mock-mcp.mjs");
  const logPath = join(dir, "trace.jsonl");

  writeFileSync(
    serverPath,
    `
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  for (;;) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0.0" } }
      }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: [{ name: "alpha_tool", description: "Reads records", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] }
      }) + "\\n");
    }
  }
});
`,
    "utf8",
  );

  try {
    const inspectJson = spawnSync(
      process.execPath,
      [CLI_PATH, "inspect", "--format", "json", "--", process.execPath, serverPath],
      { encoding: "utf8" },
    );
    assert.equal(inspectJson.status, 0);
    const report = JSON.parse(inspectJson.stdout) as { toolsCount: number; totalTokens: number; tools: Array<{ name: string }> };
    assert.equal(report.toolsCount, 1);
    assert.ok(report.totalTokens > 10);
    assert.equal(report.tools[0]?.name, "alpha_tool");

    const overBudget = spawnSync(
      process.execPath,
      [CLI_PATH, "inspect", "--max-tokens", "1", "--", process.execPath, serverPath],
      { encoding: "utf8" },
    );
    assert.equal(overBudget.status, 1);

    const reqLines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    ].join("\n") + "\n";

    const proxyRes = spawnSync(
      process.execPath,
      [CLI_PATH, "--log", logPath, "--", process.execPath, serverPath],
      { input: reqLines, encoding: "utf8" },
    );
    assert.equal(proxyRes.status, 0);
    assert.ok(proxyRes.stdout.includes("alpha_tool"));
    assert.ok(proxyRes.stderr.includes("mcp-wire-tap session summary"));
    const traceLines = readFileSync(logPath, "utf8").trim().split("\n");
    assert.equal(traceLines.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
