import assert from "node:assert/strict";
import test from "node:test";
import {
  formatInspectReport,
  formatSessionSummary,
  JsonRpcFramer,
  WireTapTracker,
} from "../src/wire.ts";

test("JsonRpcFramer parses split newline and Content-Length frames", () => {
  const framer = new JsonRpcFramer();
  assert.deepEqual(framer.push(Buffer.from('{"jsonrpc":"2.0",')), []);
  assert.deepEqual(framer.push(Buffer.from('"id":1,"method":"ping"}\n')), [
    '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  ]);

  const body = '{"jsonrpc":"2.0","id":2,"result":{}}';
  const lspFrame = Buffer.from(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  const mid = Math.floor(lspFrame.length / 2);
  assert.deepEqual(framer.push(lspFrame.subarray(0, mid)), []);
  assert.deepEqual(framer.push(lspFrame.subarray(mid)), [body]);
});

test("WireTapTracker correlates request/response latencies, tools/list audit, and errors", () => {
  let clock = 100;
  const tracker = new WireTapTracker(() => clock);

  const req = tracker.recordFrame(
    "client->server",
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  );
  assert.equal(req.kind, "request");

  clock = 142.5;
  const res = tracker.recordFrame(
    "server->client",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [
          { name: "tiny_tool", description: "Small", inputSchema: { type: "object" } },
          {
            name: "huge_tool",
            description: "Verbose tool ".repeat(20),
            inputSchema: { type: "object", properties: { a: { type: "string" } } },
          },
        ],
      },
    }),
  );
  assert.equal(res.kind, "response");
  assert.equal(res.durationMs, 42.5);

  clock = 150;
  tracker.recordFrame(
    "client->server",
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "huge_tool" } }),
  );
  clock = 160;
  tracker.recordFrame(
    "server->client",
    JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Not found" } }),
  );
  tracker.recordFrame("server->client", "not valid json");

  const summary = tracker.summary();
  assert.equal(summary.totalRequests, 2);
  assert.equal(summary.totalResponses, 2);
  assert.equal(summary.totalErrors, 1);
  assert.equal(summary.invalidFrames, 1);
  assert.equal(summary.toolsCount, 2);
  assert.equal(summary.toolAudits[0]?.name, "huge_tool");

  const inspectOut = formatInspectReport(summary.toolAudits, 42);
  assert.ok(inspectOut.includes("huge_tool"));
  const summaryOut = formatSessionSummary(summary);
  assert.ok(summaryOut.includes("tools/call(huge_tool)"));
});
