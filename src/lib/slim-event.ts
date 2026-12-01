import type { SessionEvent } from "./domain/chrome-status";

/**
 * A stored or live event as a browser is sent it (AFK-3672): without the
 * bytes of any picture. A `read_design` result holds its stills as base64
 * image blocks, megabytes each, and the SDK hands them over twice, in the
 * `tool_result` blocks of `message.content` and again as `tool_use_result`.
 * The browser reads neither: `resultText` shows every image block as
 * `[image]`, and nothing in afk reads `tool_use_result`. One such event made
 * a phone's first frame 8.4 MB, and the transcript never opened.
 *
 * So an `sdk` event loses `tool_use_result`, and each image block in
 * `message.content`, inside a `tool_result` or not, keeps `type`,
 * `source.type` and `source.media_type` and loses `source.data`. Every other
 * event, and an `sdk` event holding neither, is returned as it is.
 *
 * The stream's delta, its relay and the kept fold all read events through
 * this, so a snapshot and a delta of one session fold the same items.
 * Slimming comes before redaction, which then never reads the base64.
 */
export function slimEvent(event: SessionEvent): SessionEvent {
  if (event.type !== "sdk" || !isRecord(event.payload)) return event;
  const payload = event.payload;
  const inner = payload.message;
  const content = isRecord(inner) && Array.isArray(inner.content) ? slimBlocks(inner.content) : null;
  const dropResult = "tool_use_result" in payload;
  if (!dropResult && content === null) return event;
  const { tool_use_result: _, ...rest } = payload;
  const slim: Record<string, unknown> = dropResult ? rest : { ...payload };
  if (content !== null) slim.message = { ...(inner as Record<string, unknown>), content };
  return { ...event, payload: slim };
}

export function slimEvents(events: SessionEvent[]): SessionEvent[] {
  return events.map(slimEvent);
}

/** The blocks with every picture's data dropped, or null where none had any. */
function slimBlocks(blocks: unknown[]): unknown[] | null {
  let changed = false;
  const out = blocks.map((block) => {
    if (!isRecord(block)) return block;
    if (block.type === "image" && isRecord(block.source) && "data" in block.source) {
      changed = true;
      const { data: _, ...source } = block.source;
      return { ...block, source };
    }
    if (block.type === "tool_result" && Array.isArray(block.content)) {
      const content = slimBlocks(block.content);
      if (content === null) return block;
      changed = true;
      return { ...block, content };
    }
    return block;
  });
  return changed ? out : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
