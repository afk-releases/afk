import { pressBoundMs } from "../press-bound";
import { format } from "date-fns/format";
import { conversationFirstMessage, conversationTitle, teamsWords } from "../conversation-words";
import { HOW_LABEL, HOW_WORDS, RAISE_HOWS, REQUEST_LIMITS, type ConversationHow } from "../domain/requests";
import type { Actor } from "../domain/jobs";
import { may, type Sight } from "../sight";
import { createDoc, deleteDoc } from "../store/bound/docs";
import { fileConversation, getConversation, getTeam } from "../store/bound/teams";
import { sizeWords } from "../wiki-attachments/limits";
import { kindOf, typeWords, type AttachmentKind } from "../wiki-attachments/text";
import { PressRefused, readHow, readWhen } from "./team-press";

/**
 * Filing a conversation (AFK-14297, part D of AFK-14150's plan): a
 * person pastes or attaches a conversation's transcript or notes, on the
 * record or the Inbox item of a team they hold, or of any team where they
 * steer at the client. afk keeps it as a client document under
 * `conversations/` (the Security standard's *Conversation transcripts*),
 * files the conversation, and starts a `conversation` session that reads it.
 * afk never pulls a transcript from anywhere: it reaches afk only so.
 */

/**
 * The longest transcript or notes afk keeps, pasted or read from a file:
 * what its reader reads before it records, a page at a time. A working
 * day of speech, eight hours at about 150 words a minute and 6 characters
 * a word, runs to about 430,000 characters, so 400,000 holds any one
 * meeting, and the reader reads it in ten pages (`CONVERSATION_PAGE`).
 */
export const TRANSCRIPT_MAX = 400_000;

/**
 * The largest file afk reads a transcript from: the request body carries
 * it in base64, a third larger, and the parse must end inside
 * `FILE_PARSE_MS`. 400,000 characters of text make a Word file or PDF of
 * well under 2 MiB; 10 MiB leaves room for one with its pictures kept.
 */
export const TRANSCRIPT_FILE_MAX = 10 * 2 ** 20;

/** The longest title a filing takes: a request's own (`REQUEST_LIMITS.title`), since it heads a row on the record and the transcript's document. */
export const CONVERSATION_TITLE_MAX = REQUEST_LIMITS.title;

/** The folder in the client's tree that keeps transcripts. */
export const CONVERSATIONS_FOLDER = "conversations";

const refuse = (words: string, status: 400 | 403 | 404 | 409 = 400): never => {
  throw new PressRefused(words, status);
};

/** What a filing's body says. */
export interface FilingBody {
  at?: unknown;
  how?: unknown;
  teams?: unknown;
  title?: unknown;
  text?: unknown;
  file?: unknown;
}

/** The team ids a filing names, the team it is filed from first. */
function idsOf(from: string, v: unknown): string[] {
  const named = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return [...new Set([from, ...named])];
}

/** Who files: the person, and what their roles reach. */
export interface Filer {
  by: Actor | null;
  sight: Sight;
}

/** Whether the filer may name a team beside the one filed from: one they hold, or any where they steer at its client. */
function mayName(team: { id: string; clientId: string; holder: Actor | null }, filer: Filer): boolean {
  if (may(filer.sight, "steer", { kind: "client", id: team.clientId })) return true;
  return team.holder !== null && team.holder.id === filer.by?.id;
}

/** The teams a filing names: the team it is filed from among them, each of its client, and each other one the filer may name. */
async function teamsOf(from: NonNullable<Awaited<ReturnType<typeof getTeam>>>, v: unknown, filer: Filer) {
  const teams = [from];
  for (const id of idsOf(from.id, v).slice(1)) {
    const team = await getTeam(id);
    if (team?.clientId !== from.clientId) return refuse("One of those teams isn't one of this client's.");
    if (!mayName(team, filer)) refuse(`You can file a conversation with ${team.name} only where you hold it, or steer at its client.`, 403);
    teams.push(team);
  }
  return teams;
}

/** The text of a filing: pasted, or read from the file it attaches. */
async function textOf(body: FilingBody): Promise<string> {
  const file = body.file as { name?: unknown; type?: unknown; data?: unknown } | undefined;
  const text = file ? await fileText(file) : typeof body.text === "string" ? body.text : "";
  if (!text.trim()) refuse("Paste the transcript or notes, or attach a file.");
  return text.length > TRANSCRIPT_MAX ? refuse(`A transcript is at most ${TRANSCRIPT_MAX.toLocaleString("en-GB")} characters.`) : text;
}

/** The kinds of file afk reads a transcript from. */
const TRANSCRIPT_KINDS: readonly AttachmentKind[] = ["text", "docx", "pdf"];

/** An attached file's name, the kind afk reads it as, and its bytes, refused where afk reads no transcript from it. */
function fileOf(file: { name?: unknown; type?: unknown; data?: unknown }): { name: string; kind: AttachmentKind; bytes: Buffer } {
  const name = typeof file.name === "string" && file.name.trim() ? file.name.trim().slice(0, 200) : "the file";
  const type = typeof file.type === "string" ? file.type : "";
  const kind = kindOf(name, type);
  if (!kind || !TRANSCRIPT_KINDS.includes(kind)) return refuse(`${typeWords(name, type).replace("as text.", "as a transcript.")} Attach text, Word or PDF.`);
  const bytes = typeof file.data === "string" ? Buffer.from(file.data, "base64") : refuse(`${name} came with nothing in it.`);
  if (bytes.byteLength > TRANSCRIPT_FILE_MAX) refuse(sizeWords(name, bytes.byteLength));
  return { name, kind, bytes };
}

/**
 * How long a filing waits for one of the server's two attachment slots
 * (Verification standard 2.33): a person's press, where an agent's wiki read
 * waits a minute. Beside `FILE_PARSE_MS` it leaves about 4 s of the door's
 * 15 s cut for the document's and the conversation's writes and the
 * reader's start. Past it the filing is refused in words, with nothing
 * written.
 */
export const FILE_SLOT_MS = 3_000;

/**
 * How long afk reads an attached file before refusing it: the wiki tools'
 * worker, capped at 8 s for a person's press where an agent's read takes
 * 20 s. A transcript's Word file or PDF of a meeting's length parses in
 * well under a second; one that runs past this is refused in words, and
 * the person pastes its text instead.
 */
export const FILE_PARSE_MS = 8_000;

/** The two, read per call so a test shortens them (`AFK_FILE_SLOT_MS`, `AFK_FILE_PARSE_MS`). */
const fileSlotMs = (): number => pressBoundMs("AFK_FILE_SLOT_MS", FILE_SLOT_MS);
const fileParseMs = (): number => pressBoundMs("AFK_FILE_PARSE_MS", FILE_PARSE_MS);

/** A file's text, read as the wiki tools read an attachment: text, Word or PDF, inside the press's bounds. */
async function fileText(attached: { name?: unknown; type?: unknown; data?: unknown }): Promise<string> {
  const { name, kind, bytes } = fileOf(attached);
  const { inSlot, readAttachmentText } = await import("../wiki-attachments/read");
  try {
    const read = await inSlot(() => readAttachmentText({ bytes: new Uint8Array(bytes), kind, file: name, from: 0, most: TRANSCRIPT_MAX + 1 }, fileParseMs()), fileSlotMs());
    return read.text;
  } catch (e) {
    return refuse(e instanceof Error ? e.message : `afk couldn't read ${name}.`);
  }
}

/** A filing's title, where it gives one. */
function titleOf(v: unknown): string | null {
  const title = typeof v === "string" ? v.trim() : "";
  if (title.length > CONVERSATION_TITLE_MAX) refuse(`A title is at most ${CONVERSATION_TITLE_MAX} characters.`);
  return title || null;
}

/** A transcript document's title: "16 Dec 2026 meeting with Payments platform: Weekly sync". */
export function transcriptTitle(at: string, how: ConversationHow, teams: readonly { name: string }[], title: string | null): string {
  const head = `${format(new Date(at), "d MMM yyyy")} ${HOW_LABEL[how].toLowerCase()} with ${teamsWords(teams.map((t) => t.name))}`;
  return title ? `${head}: ${title}` : head;
}

/** Starts a conversation's reader, as `sessionStarts` does, handed in so this module names no session code. */
export type StartReader = (conversation: { id: string; clientId: string; title: string; firstMessage: string }, from: string | null) => Promise<string | null>;

/**
 * File a conversation from a team's record or Inbox item: its transcript
 * kept as a client document under `conversations/`, the conversation filed
 * with the teams there, and its reader started. Audit's rows come with what
 * the reader records, on each request it moves. Refused in the
 * person's words where any part of the body is wrong; a filing whose
 * conversation can't be written takes its document back.
 */
export async function fileConversationFrom(teamId: string, body: FilingBody, filer: Filer, start: StartReader): Promise<{ conversation: string; reading: boolean }> {
  const { by } = filer;
  const from = (await getTeam(teamId)) ?? refuse("That team isn't there.", 404);
  const at = readWhen(body.at);
  const how = readHow(body.how, RAISE_HOWS);
  const title = titleOf(body.title);
  const teams = await teamsOf(from, body.teams, filer);
  const text = await textOf(body);
  const doc = await createDoc({ clientId: from.clientId }, transcriptTitle(at, how, teams, title), text, CONVERSATIONS_FOLDER, null, { description: `What was said ${HOW_WORDS[how]} with ${teamsWords(teams.map((t) => t.name))}, filed by ${by?.name ?? "someone"}` });
  let filed: Awaited<ReturnType<typeof fileConversation>>;
  try {
    filed = await fileConversation({ clientId: from.clientId, at, how, title, transcriptDocId: doc.id, teamIds: teams.map((t) => t.id), by });
  } catch (e) {
    await deleteDoc(doc.id);
    throw e;
  }
  if ("gone" in filed) {
    // A team removed since it was read: nothing filed, so the transcript goes too, and no reader starts (AFK-14467).
    const { gone } = filed;
    await deleteDoc(doc.id);
    return refuse(`${teams.find((t) => t.id === gone)!.name} was removed while this conversation was being filed, so nothing was filed.`, 409);
  }
  return { conversation: filed.id, reading: (await readAgain(filed.id, start)) !== null };
}

/** Whether a conversation's reader is still live. */
async function readerLive(sessionId: string): Promise<boolean> {
  const { getSession } = await import("../store/bound/sessions");
  const { isLiveStatus } = await import("../domain/sessions");
  const s = await getSession(sessionId);
  return s !== null && s !== undefined && isLiveStatus(s.status);
}

/**
 * Start a reader on a filed conversation not read yet (AFK-14297): at its
 * filing, and on Read it again, where its reader has ended without
 * recording. Null where it has been read, or another reader took it first.
 */
export async function readAgain(conversationId: string, start: StartReader): Promise<string | null> {
  const c = await getConversation(conversationId);
  if (!c || c.transcriptDocId === null) return refuse("That conversation isn't one filed for afk to read.", 404);
  if (c.readAt) return refuse("afk has read this conversation already: correct what it recorded on the team's item.", 409);
  if (c.readerSessionId && (await readerLive(c.readerSessionId))) return refuse("afk is reading this conversation now.", 409);
  return await start({ id: c.id, clientId: c.clientId, title: conversationTitle(c), firstMessage: conversationFirstMessage(c) }, c.readerSessionId);
}
