/**
 * An SDK message as `session_events` stores it (AFK-3673): each tool picture
 * once. The SDK hands a tool's result over twice, as the `tool_result` blocks
 * of `message.content` and again as `tool_use_result`, so a picture's base64
 * would be stored twice. Where `tool_use_result` repeats a picture that
 * `message.content` already holds, the stored copy keeps what the picture is
 * and drops its data:
 *
 * - an MCP tool's result, an array of blocks: an `image` block keeps `type`,
 *   `source.type` and `source.media_type`, and loses `source.data`;
 * - the built-in Read tool on an image, `{type: "image", file: {...}}`: the
 *   `file` keeps every key but `base64`.
 *
 * Everything else, text blocks and an Agent call's `resolvedModel` and
 * `usage` among it, is stored as it arrives, and a picture `message.content`
 * doesn't hold stays whole. Nothing in afk reads `tool_use_result`; the fold
 * and adopt read `message.content`, so they read a row stored either way,
 * and rows stored before this whole.
 *
 * Returns the message itself where there is nothing to drop, and a copy
 * otherwise: the event handed to live viewers is never changed.
 */
export function storedSdkMessage(message: unknown): unknown {
  if (!isRecord(message) || !("tool_use_result" in message)) return message;
  const result = message.tool_use_result;
  if (!Array.isArray(result) && !isRecord(result)) return message;
  const held = picturesHeld(message);
  if (held.size === 0) return message;
  const stored = withoutHeld(result, held);
  return stored === result ? message : { ...message, tool_use_result: stored };
}

/** The base64 data of every picture in the message's `tool_result` blocks. */
function picturesHeld(message: Record<string, unknown>): Set<string> {
  const held = new Set<string>();
  const inner = message.message;
  const content = isRecord(inner) ? inner.content : undefined;
  if (!Array.isArray(content)) return held;
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_result" || !Array.isArray(block.content)) continue;
    for (const part of block.content) {
      const data = imageData(part);
      if (data !== null) held.add(data);
    }
  }
  return held;
}

function withoutHeld(result: unknown[] | Record<string, unknown>, held: Set<string>): unknown {
  if (Array.isArray(result)) {
    let changed = false;
    const blocks = result.map((block) => {
      const data = imageData(block);
      if (data === null || !held.has(data)) return block;
      changed = true;
      const { data: _, ...source } = (block as { source: Record<string, unknown> }).source;
      return { ...(block as Record<string, unknown>), source };
    });
    return changed ? blocks : result;
  }
  const file = result.file;
  if (result.type !== "image" || !isRecord(file) || typeof file.base64 !== "string" || !held.has(file.base64)) {
    return result;
  }
  const { base64: _, ...kept } = file;
  return { ...result, file: kept };
}

/** An `image` block's base64 data, or null for any other block. */
function imageData(block: unknown): string | null {
  if (!isRecord(block) || block.type !== "image" || !isRecord(block.source)) return null;
  const { type, data } = block.source;
  return type === "base64" && typeof data === "string" ? data : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
