#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { formatBytes } from "./tokens.ts";
import {
  formatInspectReport,
  formatSessionSummary,
  JsonRpcFramer,
  WireTapTracker,
  type TraceEventRecord,
} from "./wire.ts";

const HELP_TEXT = `mcp-wire-tap — Trace MCP stdio traffic & audit LLM context token burn

Usage:
  mcp-wire-tap [options] -- <command> [args...]
  mcp-wire-tap inspect [options] -- <command> [args...]

Commands:
  inspect                Initialize server, fetch tools/list, and print schema token audit
  (default)              Transparently proxy stdio while logging latency & token counts to stderr

Options:
  --log <path>           Append JSONL trace events to a file
  --warn-tokens <n>      Highlight responses/tools above <n> estimated tokens (default: 4000)
  --max-tokens <n>       Exit with code 1 if total schema/session tokens exceed <n>
  --format <fmt>         Output format for inspect: text | json (default: text)
  --quiet                Suppress per-frame stderr logs (keep end-of-session summary)
  --timeout <ms>         Handshake timeout in ms for inspect mode (default: 10000)
  -h, --help             Show this help message
`;

export interface ParsedCliOptions {
  readonly mode: "proxy" | "inspect" | "help";
  readonly logPath?: string;
  readonly warnTokens: number;
  readonly maxTokens?: number;
  readonly format: "text" | "json";
  readonly quiet: boolean;
  readonly timeoutMs: number;
  readonly command?: string;
  readonly args: ReadonlyArray<string>;
}

export function parseCliArgs(argv: ReadonlyArray<string>): ParsedCliOptions {
  const dashDashIdx = argv.indexOf("--");
  const optionTokens = dashDashIdx === -1 ? argv : argv.slice(0, dashDashIdx);
  const targetTokens = dashDashIdx === -1 ? [] : argv.slice(dashDashIdx + 1);

  let mode: "proxy" | "inspect" | "help" = "proxy";
  let logPath: string | undefined;
  let warnTokens = 4000;
  let maxTokens: number | undefined;
  let format: "text" | "json" = "text";
  let quiet = false;
  let timeoutMs = 10_000;

  for (let i = 0; i < optionTokens.length; i += 1) {
    const token = optionTokens[i]!;
    if (token === "-h" || token === "--help") {
      return { mode: "help", warnTokens, format, quiet, timeoutMs, args: [] };
    }
    if (token === "--quiet") {
      quiet = true;
      continue;
    }
    if (token.startsWith("--")) {
      const rawName = token.slice(2);
      const eqIdx = rawName.indexOf("=");
      const name = eqIdx === -1 ? rawName : rawName.slice(0, eqIdx);
      const nextVal = eqIdx === -1 ? optionTokens[++i] : rawName.slice(eqIdx + 1);
      if (nextVal === undefined) {
        throw new Error(`Flag --${name} requires a value.`);
      }
      if (name === "log") {
        logPath = nextVal;
      } else if (name === "warn-tokens") {
        warnTokens = Number(nextVal);
        if (!Number.isFinite(warnTokens) || warnTokens < 0) {
          throw new Error(`Invalid --warn-tokens value "${nextVal}".`);
        }
      } else if (name === "max-tokens") {
        maxTokens = Number(nextVal);
        if (!Number.isFinite(maxTokens) || maxTokens < 0) {
          throw new Error(`Invalid --max-tokens value "${nextVal}".`);
        }
      } else if (name === "timeout") {
        timeoutMs = Number(nextVal);
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
          throw new Error(`Invalid --timeout value "${nextVal}".`);
        }
      } else if (name === "format") {
        if (nextVal !== "text" && nextVal !== "json") {
          throw new Error(`Unsupported --format "${nextVal}". Use text or json.`);
        }
        format = nextVal;
      } else {
        throw new Error(`Unknown option "--${name}".`);
      }
      continue;
    }
    if (token === "inspect" && mode === "proxy" && dashDashIdx !== -1) {
      mode = "inspect";
      continue;
    }
    if (dashDashIdx === -1 && token === "inspect") {
      mode = "inspect";
      continue;
    }
    // Support running without explicit `--` before command (`mcp-wire-tap node server.js`).
    return {
      mode,
      ...(logPath !== undefined ? { logPath } : {}),
      warnTokens,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      format,
      quiet,
      timeoutMs,
      command: token,
      args: optionTokens.slice(i + 1),
    };
  }

  if (targetTokens.length === 0) {
    return {
      mode: "help",
      ...(logPath !== undefined ? { logPath } : {}),
      warnTokens,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      format,
      quiet,
      timeoutMs,
      args: [],
    };
  }

  return {
    mode,
    ...(logPath !== undefined ? { logPath } : {}),
    warnTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    format,
    quiet,
    timeoutMs,
    command: targetTokens[0]!,
    args: targetTokens.slice(1),
  };
}

function spawnTarget(command: string, args: ReadonlyArray<string>) {
  const needsWinShell =
    process.platform === "win32" &&
    (/\.(?:cmd|bat)$/i.test(command) ||
      (!command.includes("/") && !command.includes("\\") && !command.endsWith(".exe") && command !== "node"));
  return spawn(command, [...args], {
    stdio: ["pipe", "pipe", "pipe"],
    shell: needsWinShell,
  });
}

function formatTraceLine(rec: TraceEventRecord, warnTokens: number): string {
  const arrow = rec.direction === "client->server" ? "→" : "←";
  const warnFlag = rec.tokens >= warnTokens ? " [HIGH-TOKEN]" : "";
  if (rec.kind === "invalid") {
    return `[mcp-wire-tap] ${arrow} INVALID FRAME (${formatBytes(rec.bytes)}): ${rec.rawError ?? "parse error"}`;
  }
  if (rec.kind === "request") {
    return `[mcp-wire-tap] ${arrow} req#${String(rec.id)} ${rec.method} (${rec.tokens} tok, ${formatBytes(rec.bytes)})${warnFlag}`;
  }
  if (rec.kind === "notification") {
    return `[mcp-wire-tap] ${arrow} notify ${rec.method} (${rec.tokens} tok, ${formatBytes(rec.bytes)})${warnFlag}`;
  }
  const status = rec.isError ? "ERR" : "OK";
  const timing = rec.durationMs !== undefined ? ` in ${rec.durationMs.toFixed(1)}ms` : "";
  const label = rec.method ? `${rec.method} ` : "";
  return `[mcp-wire-tap] ${arrow} res#${String(rec.id)} ${label}[${status}] (${rec.tokens} tok, ${formatBytes(rec.bytes)})${timing}${warnFlag}`;
}

export async function runInspect(opts: ParsedCliOptions): Promise<number> {
  const startedAt = performance.now();
  const child = spawnTarget(opts.command!, opts.args);
  const framer = new JsonRpcFramer();
  const tracker = new WireTapTracker();

  return await new Promise<number>((resolveExit) => {
    let settled = false;
    const childStderr: string[] = [];

    const finish = (code: number, errMessage?: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Ignore already-exited child.
      }
      if (errMessage) {
        process.stderr.write(`mcp-wire-tap inspect error: ${errMessage}\n`);
        if (childStderr.length > 0) {
          process.stderr.write(`Server stderr:\n${childStderr.join("")}\n`);
        }
        resolveExit(code);
        return;
      }

      const summary = tracker.summary();
      const durationMs = performance.now() - startedAt;
      if (opts.format === "json") {
        process.stdout.write(
          `${JSON.stringify(
            {
              toolsCount: summary.toolsCount,
              totalTokens: summary.toolsSchemaTokens,
              durationMs: Number(durationMs.toFixed(1)),
              tools: summary.toolAudits,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write(`${formatInspectReport(summary.toolAudits, durationMs)}\n`);
      }

      if (opts.maxTokens !== undefined && summary.toolsSchemaTokens > opts.maxTokens) {
        process.stderr.write(
          `mcp-wire-tap: tools/list schema footprint (~${summary.toolsSchemaTokens} tokens) exceeded --max-tokens (${opts.maxTokens}).\n`,
        );
        resolveExit(1);
        return;
      }
      resolveExit(0);
    };

    const timer = setTimeout(() => {
      finish(2, `Timed out after ${opts.timeoutMs}ms waiting for tools/list response.`);
    }, opts.timeoutMs);

    child.on("error", (err) => finish(2, err.message));
    child.stderr.on("data", (chunk: Buffer) => {
      childStderr.push(chunk.toString("utf8"));
    });
    child.on("exit", (code) => {
      if (!settled) {
        finish(2, `Server exited unexpectedly with code ${code ?? "null"} before completing tools/list.`);
      }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      for (const frame of framer.push(chunk)) {
        const rec = tracker.recordFrame("server->client", frame);
        if (rec.kind === "response" && rec.id === 1) {
          const initializedNotice = `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`;
          const listToolsReq = `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`;
          tracker.recordFrame("client->server", initializedNotice.trim());
          tracker.recordFrame("client->server", listToolsReq.trim());
          child.stdin.write(initializedNotice);
          child.stdin.write(listToolsReq);
        } else if (rec.kind === "response" && rec.id === 2) {
          finish(0);
        }
      }
    });

    const initReq = `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "mcp-wire-tap", version: "0.1.0" },
      },
    })}\n`;
    tracker.recordFrame("client->server", initReq.trim());
    child.stdin.write(initReq);
  });
}

export async function runProxy(opts: ParsedCliOptions): Promise<number> {
  if (opts.logPath !== undefined) {
    writeFileSync(opts.logPath, "", "utf8");
  }

  const child = spawnTarget(opts.command!, opts.args);
  const clientFramer = new JsonRpcFramer();
  const serverFramer = new JsonRpcFramer();
  const tracker = new WireTapTracker();

  const handleFrames = (direction: "client->server" | "server->client", frames: ReadonlyArray<string>) => {
    for (const frame of frames) {
      const rec = tracker.recordFrame(direction, frame);
      if (opts.logPath !== undefined) {
        appendFileSync(opts.logPath, `${JSON.stringify(rec)}\n`, "utf8");
      }
      if (!opts.quiet) {
        process.stderr.write(`${formatTraceLine(rec, opts.warnTokens)}\n`);
      }
    }
  };

  process.stdin.on("data", (chunk: Buffer) => {
    child.stdin.write(chunk);
    handleFrames("client->server", clientFramer.push(chunk));
  });
  process.stdin.on("end", () => {
    handleFrames("client->server", clientFramer.flushTrailing());
    child.stdin.end();
  });

  child.stdout.on("data", (chunk: Buffer) => {
    process.stdout.write(chunk);
    handleFrames("server->client", serverFramer.push(chunk));
  });
  child.stderr.on("data", (chunk: Buffer) => {
    process.stderr.write(chunk);
  });

  return await new Promise<number>((resolveExit) => {
    child.on("error", (err) => {
      process.stderr.write(`mcp-wire-tap: failed to spawn "${opts.command}": ${err.message}\n`);
      resolveExit(2);
    });
    child.on("close", (code) => {
      handleFrames("server->client", serverFramer.flushTrailing());
      const summary = tracker.summary();
      process.stderr.write(`${formatSessionSummary(summary)}\n`);
      if (opts.maxTokens !== undefined && summary.totalTokens > opts.maxTokens) {
        process.stderr.write(
          `mcp-wire-tap: total session tokens (~${summary.totalTokens}) exceeded --max-tokens (${opts.maxTokens}).\n`,
        );
        resolveExit(1);
        return;
      }
      resolveExit(code ?? 0);
    });
  });
}

/**
 * CLI entrypoint returning exit code.
 */
export async function runCli(argv: ReadonlyArray<string>): Promise<number> {
  let opts: ParsedCliOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n\n${HELP_TEXT}`);
    return 2;
  }

  if (opts.mode === "help" || opts.command === undefined) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (opts.mode === "inspect") {
    return runInspect(opts);
  }
  return runProxy(opts);
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
