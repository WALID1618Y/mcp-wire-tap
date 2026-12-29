/**
 * Estimates LLM context tokens for text/JSON payloads without external tokenizer binaries.
 *
 * Uses structural chunking (prose words, JSON punctuation, identifiers, and numeric runs)
 * rather than naive `chars / 4`, which undercounts dense JSON punctuation in MCP schemas.
 */
export function estimateTokens(value: unknown): number {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  if (text.length === 0) {
    return 0;
  }

  let tokens = 0;
  const segments = text.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/g);
  if (!segments) {
    return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
  }

  for (const seg of segments) {
    if (/^\s+$/.test(seg)) {
      if (seg.includes("\n")) {
        tokens += Math.ceil(seg.length / 2);
      }
      continue;
    }
    if (/^[A-Za-z0-9_]+$/.test(seg)) {
      tokens += seg.length <= 5 ? 1 : Math.ceil(seg.length / 4);
    } else {
      // Punctuation / brackets / quotes in compact JSON typically map ~1 token per 1-2 symbols.
      tokens += 1;
    }
  }

  return Math.max(1, tokens);
}

/**
 * Formats byte counts cleanly (`512 B`, `4.2 KB`, `1.8 MB`).
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Renders a fixed-width Unicode bar proportional to `value / max`.
 */
export function renderBar(value: number, max: number, width = 18): string {
  if (max <= 0 || value <= 0) {
    return "░".repeat(width);
  }
  const filled = Math.max(1, Math.min(width, Math.round((value / max) * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}
