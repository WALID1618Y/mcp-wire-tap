import { estimateTokens, formatBytes, renderBar } from "./tokens.ts";

export type Direction = "client->server" | "server->client";

export interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown };
}

export interface TracedCall {
  readonly id: string | number;
  readonly method: string;
  readonly detail?: string;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly requestTokens: number;
  readonly responseTokens: number;
  readonly durationMs: number;
  readonly isError: boolean;
  readonly errorMessage?: string;
}

export interface ToolSchemaAudit {
  readonly name: string;
  readonly descriptionLength: number;
  readonly bytes: number;
  readonly tokens: number;
}

export interface TraceEventRecord {
  readonly timestamp: string;
  readonly direction: Direction;
  readonly kind: "request" | "response" | "notification" | "invalid";
  readonly id?: string | number | null;
  readonly method?: string;
  readonly bytes: number;
  readonly tokens: number;
  readonly durationMs?: number;
  readonly isError?: boolean;
  readonly rawError?: string;
}

export interface WireTapSummary {
  readonly totalRequests: number;
  readonly totalResponses: number;
  readonly totalNotifications: number;
  readonly totalErrors: number;
  readonly invalidFrames: number;
  readonly totalBytes: number;
  readonly totalTokens: number;
  readonly toolsCount: number;
  readonly toolsSchemaTokens: number;
  readonly toolAudits: ReadonlyArray<ToolSchemaAudit>;
  readonly completedCalls: ReadonlyArray<TracedCall>;
}

/**
 * Stateful stream framer supporting both newline-delimited JSON-RPC and
 * `Content-Length: <n>` framed stdio streams.
 */
export class JsonRpcFramer {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): ReadonlyArray<string> {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: string[] = [];

    while (this.buffer.length > 0) {
      const asAsciiStart = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString("ascii");
      if (/^Content-Length:\s*\d+/i.test(asAsciiStart)) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          break;
        }
        const header = this.buffer.subarray(0, headerEnd).toString("ascii");
        const lenMatch = /Content-Length:\s*(\d+)/i.exec(header);
        if (!lenMatch) {
          this.buffer = this.buffer.subarray(headerEnd + 4);
          continue;
        }
        const bodyLen = Number(lenMatch[1]);
        const bodyStart = headerEnd + 4;
        if (this.buffer.length < bodyStart + bodyLen) {
          break;
        }
        frames.push(this.buffer.subarray(bodyStart, bodyStart + bodyLen).toString("utf8").trim());
        this.buffer = this.buffer.subarray(bodyStart + bodyLen);
        continue;
      }

      const newlineIdx = this.buffer.indexOf(0x0a);
      if (newlineIdx === -1) {
        break;
      }
      const line = this.buffer.subarray(0, newlineIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(newlineIdx + 1);
      if (line.length > 0) {
        frames.push(line);
      }
    }

    return frames;
  }

  flushTrailing(): ReadonlyArray<string> {
    const rest = this.buffer.toString("utf8").trim();
    this.buffer = Buffer.alloc(0);
    return rest.length > 0 ? [rest] : [];
  }
}

interface PendingRequest {
  readonly id: string | number;
  readonly method: string;
  readonly detail?: string;
  readonly startedAt: number;
  readonly bytes: number;
  readonly tokens: number;
}

function extractCallDetail(msg: JsonRpcMessage): string | undefined {
  if (
    msg.method === "tools/call" &&
    typeof msg.params === "object" &&
    msg.params !== null &&
    "name" in msg.params &&
    typeof (msg.params as { name: unknown }).name === "string"
  ) {
    return (msg.params as { name: string }).name;
  }
  if (
    (msg.method === "resources/read" || msg.method === "prompts/get") &&
    typeof msg.params === "object" &&
    msg.params !== null
  ) {
    const rec = msg.params as Record<string, unknown>;
    if (typeof rec.uri === "string") {
      return rec.uri;
    }
    if (typeof rec.name === "string") {
      return rec.name;
    }
  }
  return undefined;
}

/**
 * Inspects decoded `tools/list` result objects to quantify per-tool schema token overhead.
 */
export function auditToolsList(result: unknown): ReadonlyArray<ToolSchemaAudit> {
  if (typeof result !== "object" || result === null || !("tools" in result)) {
    return [];
  }
  const tools = (result as { tools: unknown }).tools;
  if (!Array.isArray(tools)) {
    return [];
  }

  const audits: ToolSchemaAudit[] = [];
  for (const tool of tools) {
    if (typeof tool !== "object" || tool === null) {
      continue;
    }
    const rec = tool as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name : "<unnamed>";
    const desc = typeof rec.description === "string" ? rec.description : "";
    const json = JSON.stringify(tool);
    audits.push({
      name,
      descriptionLength: desc.length,
      bytes: Buffer.byteLength(json, "utf8"),
      tokens: estimateTokens(json),
    });
  }

  return audits.sort((a, b) => b.tokens - a.tokens);
}

/**
 * Correlates MCP requests, responses, notifications, latencies, and token counts over a session.
 */
export class WireTapTracker {
  private readonly pendingByDirection = new Map<string, PendingRequest>();
  private readonly completedCalls: TracedCall[] = [];
  private toolAudits: ReadonlyArray<ToolSchemaAudit> = [];
  private totalRequests = 0;
  private totalResponses = 0;
  private totalNotifications = 0;
  private totalErrors = 0;
  private invalidFrames = 0;
  private totalBytes = 0;
  private totalTokens = 0;
  private readonly now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  recordFrame(direction: Direction, rawFrame: string): TraceEventRecord {
    const bytes = Buffer.byteLength(rawFrame, "utf8");
    const tokens = estimateTokens(rawFrame);
    this.totalBytes += bytes;
    this.totalTokens += tokens;

    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(rawFrame) as JsonRpcMessage;
      if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
        throw new Error("Expected JSON-RPC object");
      }
    } catch (error) {
      this.invalidFrames += 1;
      return {
        timestamp: new Date().toISOString(),
        direction,
        kind: "invalid",
        bytes,
        tokens,
        rawError: error instanceof Error ? error.message : String(error),
      };
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const isRequest = typeof msg.method === "string" && hasId;
    const isNotification = typeof msg.method === "string" && !hasId;

    if (isRequest) {
      this.totalRequests += 1;
      const detail = extractCallDetail(msg);
      const pendingKey = `${direction}:${String(msg.id)}`;
      this.pendingByDirection.set(pendingKey, {
        id: msg.id!,
        method: msg.method!,
        ...(detail !== undefined ? { detail } : {}),
        startedAt: this.now(),
        bytes,
        tokens,
      });
      return {
        timestamp: new Date().toISOString(),
        direction,
        kind: "request",
        id: msg.id!,
        method: msg.method!,
        bytes,
        tokens,
      };
    }

    if (isNotification) {
      this.totalNotifications += 1;
      return {
        timestamp: new Date().toISOString(),
        direction,
        kind: "notification",
        method: msg.method!,
        bytes,
        tokens,
      };
    }

    // Response matches pending request from the opposite direction.
    this.totalResponses += 1;
    const reverseDir: Direction = direction === "server->client" ? "client->server" : "server->client";
    const pendingKey = `${reverseDir}:${String(msg.id)}`;
    const pending = hasId ? this.pendingByDirection.get(pendingKey) : undefined;
    if (pending) {
      this.pendingByDirection.delete(pendingKey);
    }

    const isError = msg.error !== undefined;
    if (isError) {
      this.totalErrors += 1;
    }

    if (!isError && pending?.method === "tools/list") {
      this.toolAudits = auditToolsList(msg.result);
    }

    const durationMs = pending ? Math.max(0, this.now() - pending.startedAt) : 0;
    if (pending) {
      this.completedCalls.push({
        id: pending.id,
        method: pending.method,
        ...(pending.detail !== undefined ? { detail: pending.detail } : {}),
        requestBytes: pending.bytes,
        responseBytes: bytes,
        requestTokens: pending.tokens,
        responseTokens: tokens,
        durationMs,
        isError,
        ...(isError && msg.error?.message !== undefined ? { errorMessage: msg.error.message } : {}),
      });
    }

    return {
      timestamp: new Date().toISOString(),
      direction,
      kind: "response",
      id: msg.id ?? null,
      ...(pending !== undefined ? { method: pending.method } : {}),
      bytes,
      tokens,
      ...(pending !== undefined ? { durationMs } : {}),
      isError,
    };
  }

  summary(): WireTapSummary {
    const toolsSchemaTokens = this.toolAudits.reduce((sum, t) => sum + t.tokens, 0);
    return {
      totalRequests: this.totalRequests,
      totalResponses: this.totalResponses,
      totalNotifications: this.totalNotifications,
      totalErrors: this.totalErrors,
      invalidFrames: this.invalidFrames,
      totalBytes: this.totalBytes,
      totalTokens: this.totalTokens,
      toolsCount: this.toolAudits.length,
      toolsSchemaTokens,
      toolAudits: this.toolAudits,
      completedCalls: [...this.completedCalls],
    };
  }
}

/**
 * Formats a concise terminal report of `tools/list` schema token usage.
 */
export function formatInspectReport(
  audits: ReadonlyArray<ToolSchemaAudit>,
  durationMs: number,
): string {
  const totalTokens = audits.reduce((sum, t) => sum + t.tokens, 0);
  const totalBytes = audits.reduce((sum, t) => sum + t.bytes, 0);
  const maxTokens = audits[0]?.tokens ?? 0;

  const lines: string[] = [
    `mcp-wire-tap inspect — ${audits.length} tools | ~${totalTokens.toLocaleString("en-US")} est. context tokens (${formatBytes(totalBytes)}) | ${durationMs.toFixed(0)}ms`,
    "",
  ];

  if (audits.length === 0) {
    lines.push("No tools returned by server.");
    return lines.join("\n");
  }

  const maxNameLen = Math.min(34, Math.max(8, ...audits.map((a) => a.name.length)));
  for (const audit of audits) {
    const label = audit.name.length > maxNameLen ? `${audit.name.slice(0, maxNameLen - 1)}…` : audit.name.padEnd(maxNameLen);
    const bar = renderBar(audit.tokens, maxTokens, 16);
    const pct = totalTokens > 0 ? ((audit.tokens / totalTokens) * 100).toFixed(1).padStart(5) : "  0.0";
    lines.push(
      `  ${label}  ${bar}  ${String(audit.tokens).padStart(5)} tok (${pct}%)  ${formatBytes(audit.bytes)}`,
    );
  }

  return lines.join("\n");
}

/**
 * Formats a session summary after proxying MCP traffic.
 */
export function formatSessionSummary(summary: WireTapSummary): string {
  const lines: string[] = [
    "",
    "── mcp-wire-tap session summary ──────────────────────────────",
    `Requests: ${summary.totalRequests} | Responses: ${summary.totalResponses} | Notifications: ${summary.totalNotifications} | Errors: ${summary.totalErrors}`,
    `Total Wire Payload: ${formatBytes(summary.totalBytes)} (~${summary.totalTokens.toLocaleString("en-US")} est. tokens)`,
  ];

  if (summary.toolsCount > 0) {
    lines.push(
      `tools/list Schema Footprint: ${summary.toolsCount} tools (~${summary.toolsSchemaTokens.toLocaleString("en-US")} est. tokens)`,
    );
  }

  if (summary.completedCalls.length > 0) {
    const topCalls = [...summary.completedCalls]
      .sort((a, b) => b.responseTokens + b.requestTokens - (a.responseTokens + a.requestTokens))
      .slice(0, 5);
    lines.push("Top calls by token footprint:");
    for (const call of topCalls) {
      const target = call.detail ? `${call.method}(${call.detail})` : call.method;
      const total = call.requestTokens + call.responseTokens;
      const status = call.isError ? "ERR" : "OK";
      lines.push(
        `  [${status}] ${target} — ~${total.toLocaleString("en-US")} tok (req ${call.requestTokens}, res ${call.responseTokens}) in ${call.durationMs.toFixed(1)}ms`,
      );
    }
  }

  return lines.join("\n");
}
