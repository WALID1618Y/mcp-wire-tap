import assert from "node:assert/strict";
import test from "node:test";
import { estimateTokens, formatBytes, renderBar } from "../src/tokens.ts";

test("estimateTokens handles empty, prose, and dense JSON payloads", () => {
  assert.equal(estimateTokens(""), 0);
  const shortTokens = estimateTokens("hello");
  const jsonTokens = estimateTokens({
    name: "search_issues",
    description: "Searches repository issues and pull requests with structured filters.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  });
  assert.ok(shortTokens >= 1 && shortTokens <= 2);
  assert.ok(jsonTokens > 25);
});

test("formatBytes and renderBar format values cleanly", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(2 * 1024 * 1024), "2.00 MB");
  assert.equal(renderBar(0, 100, 6), "░░░░░░");
  assert.equal(renderBar(100, 100, 6), "██████");
  assert.equal(renderBar(50, 100, 6), "███░░░");
});
