import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { attachmentBlock, type AttachmentBlock } from "./attachments";
import type { Actor } from "./domain/jobs";
import type { AttachmentRef } from "./domain/session-events";
import type { Speaker } from "./speaker";
import type { HeldMessage } from "./store/held-messages";
import { getSessionAttachment, sessionEventAt } from "./store/bound/sessions";

/**
 * What the CLI hears of a person's held messages (AFK-13833), read back from
 * the store when they go: each one's `user_input` event holds its words,
 * person and attachments' refs, and `session_attachments` their bytes.
 */

/** One block of a user message's content, as the CLI takes it. */
export type SDKUserContent = AttachmentBlock | { type: "text"; text: string };

/** The held messages claimed to go, as the CLI hears them and as the turn they open records them. */
export interface HeldContent {
  content: SDKUserContent[];
  /** Each message's words, oldest first, for the turn's record. */
  texts: string[];
  /** The newest message's speaker as the CLI hears them, and their person. */
  said: Speaker | null;
  speaker: Actor | null;
  claimed: HeldMessage[];
}

/** A held message's `user_input` as stored: its words, person and attachments. */
export interface HeldTyped {
  text: string;
  person: Actor | null;
  attachments: AttachmentRef[];
}

const isActor = (v: unknown): v is Actor =>
  typeof v === "object" && v !== null && typeof (v as Actor).id === "string" && typeof (v as Actor).name === "string";

/** The `user_input` at `seq` on this session, as a held message reads it; empty words where its month was dropped. */
export async function heldTyped(sessionId: string, seq: number): Promise<HeldTyped> {
  const event = await sessionEventAt(sessionId, seq);
  const p = (event?.payload ?? {}) as { text?: unknown; person?: unknown; attachments?: unknown };
  return { text: typeof p.text === "string" ? p.text : "", person: personOf(p.person), attachments: refsOf(p.attachments) };
}

/** The person a payload names, or null. */
function personOf(v: unknown): Actor | null {
  return isActor(v) ? { id: v.id, name: v.name } : null;
}

/** The attachments' refs a payload lists, or none. */
function refsOf(v: unknown): AttachmentRef[] {
  return Array.isArray(v) ? (v as AttachmentRef[]) : [];
}

/** The blocks a held message's stored attachments become, in their order; one whose bytes are gone becomes none. */
export async function heldBlocks(sessionId: string, refs: readonly AttachmentRef[]): Promise<AttachmentBlock[]> {
  const blocks: AttachmentBlock[] = [];
  for (const ref of refs) {
    const stored = await getSessionAttachment(sessionId, ref.id);
    // An Office file's text read at send goes as it was read (AFK-14763), never read again.
    const block = stored ? attachmentBlock({ name: stored.name, mediaType: stored.mediaType, data: stored.bytes.toString("base64"), text: stored.text }) : null;
    if (block) blocks.push(block);
  }
  return blocks;
}

/**
 * The first message on a starting session's input with the held messages'
 * content after its own, or a message of that content alone where the input
 * holds none: only the first message a CLI takes keeps its document blocks.
 */
export function withHeldFirst(first: SDKUserMessage | undefined, content: SDKUserContent[]): SDKUserMessage {
  if (!first) return { type: "user", message: { role: "user", content }, parent_tool_use_id: null } as SDKUserMessage;
  const own = first.message.content;
  const before = typeof own === "string" ? [{ type: "text" as const, text: own }] : own;
  return { ...first, message: { ...first.message, content: [...before, ...content] } } as SDKUserMessage;
}
