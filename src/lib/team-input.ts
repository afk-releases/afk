import { NextResponse } from "next/server";
import { TEAM_NAME_MAX, TEAM_NOTE_MAX, TEAM_PEOPLE_MAX, TEAM_PERSON_MAX, type TeamPerson } from "./domain/teams";
import { TeamRefused } from "./store/teams";

/**
 * What a write to a client's teams says in its body (AFK-14294), read
 * whole or refused: each reader throws `BodyRefused` with words for the
 * person who pressed, which `refusedAnswer` turns into the route's 400, as
 * it does the store's `TeamRefused`.
 */

/** A body afk won't take, with why in the person's words. */
export class BodyRefused extends Error {}

function refuse(words: string): never {
  throw new BodyRefused(words);
}

/** A route's answer to a refused body or a refused team write: 400 with afk's words. Anything else is thrown on. */
export function refusedAnswer(e: unknown): Response {
  if (e instanceof BodyRefused || e instanceof TeamRefused) return NextResponse.json({ error: e.message }, { status: 400 });
  throw e;
}

/** A body's text field, trimmed: "" where an optional one is absent. */
function text(v: unknown, what: string, max: number, required: boolean): string {
  if (v === undefined || v === null) return required ? refuse(`${what} is needed.`) : "";
  if (typeof v !== "string") refuse(`${what} must be words.`);
  const t = v.trim();
  if (required && !t) refuse(`${what} is needed.`);
  if (t.length > max) refuse(`${what} is at most ${max} characters.`);
  return t;
}

/** A team's name from a body. */
export function readTeamName(v: unknown): string {
  return text(v, "A team's name", TEAM_NAME_MAX, true);
}

/** One of a team's people from a body's row: a name and a role, or null for a blank row. */
function readPerson(row: unknown): TeamPerson | null {
  if (!row || typeof row !== "object") refuse("Each of a team's people is a name and a role.");
  const fields = row as Record<string, unknown>;
  const name = text(fields.name, "A person's name", TEAM_PERSON_MAX, false);
  const role = text(fields.role, "A person's role", TEAM_PERSON_MAX, false);
  if (!name && !role) return null;
  return name ? { name, role } : refuse("Each of a team's people needs a name.");
}

/** A team's people from a body: each a name and a role, blank rows dropped. Nothing else is kept, since afk never contacts them. */
export function readTeamPeople(v: unknown): TeamPerson[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) refuse("A team's people are a list of names and roles.");
  const people = v.map(readPerson).filter((p): p is TeamPerson => p !== null);
  return people.length > TEAM_PEOPLE_MAX ? refuse(`A team keeps at most ${TEAM_PEOPLE_MAX} people.`) : people;
}

/** A note on how a team works, from a body. */
export function readTeamNote(v: unknown): string {
  return text(v, "A note", TEAM_NOTE_MAX, true);
}

/** The next conversation's date from a body: an ISO date or time, or null to clear it. */
export function readNextConversation(v: unknown): string | null {
  if (v === null || v === "") return null;
  if (typeof v !== "string" || Number.isNaN(Date.parse(v))) refuse("The next conversation's date isn't a date.");
  return new Date(v).toISOString();
}

/** Ids from a body's list, each a string, each once. */
export function readIds(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) refuse(`${what} is a list of ids.`);
  return [...new Set(v as string[])];
}

/** A person's id naming a team's holder, or null for nobody. */
export function readHolder(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (v === "") return null;
  return typeof v === "string" ? v : refuse("A holder is a person's id, or null for nobody.");
}

/** Someone not in afk yet, from a body (AFK-14304): their name and email address, both needed. */
export function readPending(v: unknown): { name: string; email: string } {
  if (!v || typeof v !== "object") refuse("Name them and give their email address.");
  const o = v as Record<string, unknown>;
  const name = text(o.name, "Their name", TEAM_PERSON_MAX, true);
  const raw = text(o.email, "Their email address", 320, true);
  if (!/^[^\s@]+@[^\s@]+$/.test(raw)) refuse("Their email address isn't one: it reads like name@example.com.");
  return { name, email: raw };
}

/** What a change to a team's record says: its name, people and next conversation's date, each only where the body names it. */
export function readTeamPatch(body: Record<string, unknown>): { name?: string; people?: TeamPerson[]; nextConversationAt?: string | null } {
  return {
    ...("name" in body ? { name: readTeamName(body.name) } : {}),
    ...("people" in body ? { people: readTeamPeople(body.people) } : {}),
    ...("nextConversationAt" in body ? { nextConversationAt: readNextConversation(body.nextConversationAt) } : {}),
  };
}

/** The note a record's read asks for the page before (`?before=<note id>`), or null for the newest page. */
export function notesBefore(req: Request): string | null {
  return new URL(req.url).searchParams.get("before") || null;
}

/** A body as JSON, or an empty one where it isn't. */
export async function bodyOf(req: Request): Promise<Record<string, unknown>> {
  const body = (await req.json().catch(() => null)) as unknown;
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
}
