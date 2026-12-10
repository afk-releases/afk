import { headingsOf, sectionOf } from "./policies";
import { sameProposal } from "./stored-card";
import type { DeclaredToolSpec } from "./domain/declared-tools";
import type { LicensedTool, PolicyAmendment } from "./domain/policy-amendments";
import { declaredToolSchema } from "./declared-tools";
import { isProofSessionPerson } from "./proof-session";
import { licensingAmendments } from "./store/bound/amendments";
import { getDoc, signedDocFor } from "./store/bound/docs";
import { getDocVersion } from "./store/bound/doc-versions";
import { toolWrittenSince } from "./store/bound/tools";

/**
 * A person's Accept of an amendment that carries a tool declaration covers
 * one later `set_tool` for it (AFK-13479), on the Security standard's *Card
 * answers* terms (AFK-13484): this module decides whether a call meets
 * them, from stored records alone, and `set_tool` acts on its answer. Any
 * call it finds no licence for gets its own Question, as every declaration
 * did before.
 */

/** How long an Accept covers the declaration it licenses: 14 days, for the tool's code to reach the server. */
export const TOOL_ACCEPT_MS = 14 * 24 * 3_600_000;

/** The `set_tool` call a licence is read for: its product, the declaration as the call parsed it, and who calls. */
export interface LicenceCall {
  productId: string;
  name: string;
  spec: DeclaredToolSpec;
  sessionId: string;
  /** The calling session's job; null where it is gone. */
  job: string | null;
}

/** What the licence reads beyond the amendment's own record. */
export interface LicenceWorld {
  /** The product's accepted, unspent amendments licensing a tool of this name, answered at or after `since`, newest first. */
  candidates: (productId: string, name: string, since: string) => Promise<PolicyAmendment[]>;
  /** Whether this person is a fixture identity (Proof session's), whose yes is never reused. */
  fixture: (personId: string) => Promise<boolean>;
  /** The text the amendment's Accept wrote, and its document's accepted text now; null where either can't be read. */
  texts: (a: PolicyAmendment) => Promise<{ written: string; now: string } | null>;
  /** Whether a declaration of this name was set, changed or removed on the product at or after `since`. */
  writtenSince: (productId: string, name: string, since: string) => Promise<boolean>;
  /** A stored declaration read as `set_tool` reads its spec, or null where it doesn't parse. */
  parse: (spec: unknown) => DeclaredToolSpec | null;
  now: () => number;
}

/**
 * The amendment whose Accept licenses exactly this call, newest first, or
 * null where none does: the call then gets its own Question.
 */
export async function licensingAmendment(call: LicenceCall, world: LicenceWorld): Promise<PolicyAmendment | null> {
  const since = new Date(world.now() - TOOL_ACCEPT_MS).toISOString();
  for (const a of await world.candidates(call.productId, call.name, since)) {
    if (recordBar(a, call, world)) continue;
    if (await storedBar(a, call, world)) continue;
    return a;
  }
  return null;
}

/**
 * Why the amendment's own record rules this call out, or null: no person's
 * Accept, past 14 days, a caller who is neither the ops manager nor its
 * filer, or a declaration that doesn't match the call word for word.
 */
export function recordBar(a: PolicyAmendment, call: LicenceCall, world: Pick<LicenceWorld, "parse" | "now">): string | null {
  if (![a.outcome === "accepted", a.answeredBy, a.answeredAt, a.wrote !== null].every(Boolean)) return "no person's Accept wrote it";
  if (world.now() - Date.parse(a.answeredAt!) >= TOOL_ACCEPT_MS) return "its Accept is 14 days old or more";
  if (call.job !== "ops_manager" && call.sessionId !== a.sessionId) return "the caller is neither the ops manager nor the session that filed it";
  return matches(a.tool, call, world) ? null : "the call's declaration is not the one it carries";
}

/** Whether the declaration it carries is the call's, word for word, each spec read as `set_tool` reads one. */
function matches(tool: LicensedTool | null, call: LicenceCall, world: Pick<LicenceWorld, "parse">): boolean {
  if (!tool || tool.name !== call.name) return false;
  const stored = world.parse(tool.spec);
  return stored !== null && sameProposal(stored, call.spec);
}

/**
 * Why what is stored since the Accept rules this call out, or null: the
 * Accept is a fixture identity's, the section it changed has changed, or a
 * declaration of the name was written since.
 */
async function storedBar(a: PolicyAmendment, call: LicenceCall, world: LicenceWorld): Promise<string | null> {
  if (await world.fixture(a.answeredBy!.id)) return "its Accept is a fixture identity's";
  const texts = await world.texts(a);
  if (!texts || !sectionStands(texts.written, texts.now, a)) return "the section it changed has changed since";
  return (await world.writtenSince(call.productId, call.name, a.answeredAt!)) ? `a declaration of ${call.name} was written since its Accept` : null;
}

/**
 * Whether the section an amendment changed reads now as its Accept wrote
 * it: the section under the heading nearest above its new text, or the
 * whole document for a rewrite, a first draft, or text with no heading
 * above it or none left to find.
 */
export function sectionStands(written: string, now: string, a: Pick<PolicyAmendment, "newString" | "creates" | "rewrites">): boolean {
  const heading = a.creates || a.rewrites !== null ? null : headingAbove(written, a.newString);
  if (!heading) return written === now;
  const then = sectionText(written, heading);
  return then !== null && then === sectionText(now, heading);
}

/** A section's text by its heading, or null where the heading names none, or several that differ. */
function sectionText(content: string, heading: string): string | null {
  const s = sectionOf(content, heading);
  return s && "text" in s ? s.text : null;
}

/** The heading nearest above where `text` first stands in `content`, or null where it has none above it or isn't there. */
function headingAbove(content: string, text: string): string | null {
  const at = text ? content.indexOf(text) : -1;
  if (at < 0) return null;
  const line = content.slice(0, at).split("\n").length - 1;
  return headingsOf(content).filter((h) => h.line <= line).at(-1)?.text ?? null;
}

/** The licence's world on afk's own store: the amendments, people, documents and declarations as they stand. */
export function platformLicenceWorld(): LicenceWorld {
  return {
    candidates: licensingAmendments,
    fixture: isProofSessionPerson,
    texts: writtenAndNow,
    writtenSince: toolWrittenSince,
    parse: (spec) => {
      const parsed = declaredToolSchema.safeParse(spec);
      return parsed.success ? (parsed.data as DeclaredToolSpec) : null;
    },
    now: Date.now,
  };
}

/** The text an amendment's Accept wrote, and its document's text now, or null where the version or the document is gone. */
async function writtenAndNow(a: PolicyAmendment): Promise<{ written: string; now: string } | null> {
  const doc = await signedDocFor(a.productId, a.document);
  if (!doc || a.wrote === null) return null;
  const [written, now] = await Promise.all([getDocVersion(doc.id, a.wrote), getDoc(doc.id)]);
  return written && now ? { written: written.content, now: now.content } : null;
}
