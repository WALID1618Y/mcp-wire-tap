# mcp-wire-tap

[![CI](https://github.com/WALID1618Y/mcp-wire-tap/actions/workflows/ci.yml/badge.svg)](https://github.com/WALID1618Y/mcp-wire-tap/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/mcp-token-tap)](https://www.npmjs.com/package/mcp-token-tap)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)

Zero-dependency MCP stdio wire-tap, latency tracer, and **LLM context token-burn auditor** for Model Context Protocol (MCP) servers.

## Why `mcp-wire-tap`?

MCP servers silently eat context windows in two places: massive `tools/list` schema definitions sent on startup, and oversized `tools/call` responses. `mcp-wire-tap` audits both in one command — with **zero dependencies** and zero changes to your MCP server.

- **1-Command `tools/list` Context Audit (`inspect`):** Performs an MCP handshake (`initialize` → `tools/list`), ranks every tool by estimated context tokens and byte size, and draws an ASCII bar chart.
- **Transparent Stdio Proxy:** Drop `mcp-wire-tap --` in front of any MCP server command in Claude Desktop, Cursor, or CI to trace every request, response, notification, and latency (`ms`) to `stderr` or JSONL (`--log`), while passing `stdout` byte-for-byte.
- **CI Budget Gate (`--max-tokens`):** Fail CI builds if total `tools/list` schema footprint or session payload grows beyond your token budget.
- **Supports Both MCP Wire Formats:** Newline-delimited JSON-RPC and `Content-Length: N` framed stdio.

## Quick Start

### Audit any MCP server's tool schemas in 1 second

```bash
npx mcp-token-tap inspect -- node ./your-mcp-server.js
```

Example output:

```text
mcp-wire-tap inspect — 3 tools | ~1,420 est. context tokens (5.3 KB) | 42ms

  search_repository  ████████████████  840 tok ( 59.2%)  3.1 KB
  create_pull_req    ███████░░░░░░░░░  390 tok ( 27.5%)  1.5 KB
  get_status         ████░░░░░░░░░░░░  190 tok ( 13.4%)  712 B
```

Fail CI if `tools/list` exceeds a token budget:

```bash
npx mcp-token-tap inspect --max-tokens 4000 -- node ./your-mcp-server.js
```

### Trace live MCP traffic transparently

```bash
mcp-token-tap --log trace.jsonl -- node ./your-mcp-server.js
```

```text
[mcp-wire-tap] → req#1 initialize (48 tok, 165 B)
[mcp-wire-tap] ← res#1 initialize [OK] (74 tok, 240 B) in 4.2ms
[mcp-wire-tap] → req#2 tools/call (29 tok, 92 B)
[mcp-wire-tap] ← res#2 tools/call [OK] (5120 tok, 19.8 KB) in 81.4ms [HIGH-TOKEN]
```

## Programmatic API

```ts
import { JsonRpcFramer, WireTapTracker, estimateTokens } from "mcp-token-tap";

const tracker = new WireTapTracker();
tracker.recordFrame("client->server", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
```

## License

[MIT](LICENSE) © 2026 WALID1618Y
