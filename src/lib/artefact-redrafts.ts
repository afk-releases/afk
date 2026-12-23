import type { ClockSpec } from "./clock";
import { sourceChanged, type ArtefactSource } from "./domain/documents";
import { BY_PLATFORM } from "./domain/todos";
import { artefactsKept, publishedArtefacts, redraftTodos } from "./store/bound/artefact-publishes";
import { artefactSourcesOf } from "./store/bound/doc-versions";
import { setTodoAcceptance } from "./store/bound/products";
import { appendTodoBody, createTodo, setTodoState } from "./store/bound/todo-writes";
import type { PublishedArtefact, RedraftTodo } from "./store/artefact-publishes";
import { log } from "./log";

/**
 * afk's artefact check (AFK-14943): a published artefact whose sources have
 * moved on since gets a todo on its product to redraft it, in upkeep.
 *
 * - A source is owed where the published version drew on it, the newest
 *   version still names it, and it has moved past the version the newest
 *   drew on, or been deleted. So a version written from the current
 *   sources, published or not, owes nothing.
 * - Each artefact keeps one redraft todo open at most, found by its
 *   `- **Artefact:**` line, never its title. A further move adds a dated
 *   line to it; once nothing is owed it closes as done, and where the
 *   artefact was deleted, as won't do.
 * - A redraft todo a person closed holds: a new one is filed only once a
 *   source moves past every version the newest one names.
 *
 * An artefact never published gets the Docs page's mark alone
 * (`sourcesChanged` on the Docs route). The check runs on a clock rather
 * than at each write: a tree write would have to search every artefact
 * version's sources for its id, while the published artefacts are a handful.
 */

/** Who closes a redraft todo the check closes. */
export const REDRAFT_CLOSER = "afk's artefact check";

/** How often the check runs: a redraft is no hurry, and a tick costs a few statements an artefact published. */
export const ARTEFACT_CHECK_MS = 5 * 60 * 1000;

/** The line a redraft todo names its artefact by. */
export function redraftLine(artefactId: string): string {
  return `- **Artefact:** ${artefactId}`;
}

/** A source an artefact's redraft owes: the version the published version drew on, and its version now, or null where it was deleted since. */
export interface OwedSource {
  id: string;
  title: string;
  drew: number;
  now: number | null;
}

/** The sources a published artefact owes a redraft, in the order its published version names them. */
export function owedSources(published: ArtefactSource[], newest: ArtefactSource[]): OwedSource[] {
  const out: OwedSource[] = [];
  for (const p of published) {
    const n = newest.find((s) => s.id === p.id);
    if (!n) continue;
    // Changed since both the published version and the newest drew on it: `now` is the same on both.
    if (sourceChanged(n) && sourceChanged(p)) out.push({ id: p.id, title: n.title, drew: p.version, now: n.now });
  }
  return out;
}

/** What a todo's body already says of a source: the newest version it names it at, and whether it says it was deleted. */
export function reportedOf(body: string, sourceId: string): { version: number | null; deleted: boolean } {
  let version: number | null = null;
  let deleted = false;
  for (const line of body.split("\n")) {
    if (!line.includes(`(doc:${sourceId})`)) continue;
    for (const m of line.matchAll(/(?:now at|to) version (\d+)/g)) version = Math.max(version ?? 0, Number(m[1]));
    if (line.includes("was deleted since")) deleted = true;
  }
  return { version, deleted };
}

/** The owed sources a todo's body doesn't yet name at their version now. */
export function freshSources(owed: OwedSource[], body: string): OwedSource[] {
  return owed.filter((s) => {
    const said = reportedOf(body, s.id);
    return s.now === null ? !said.deleted : said.version === null || s.now > said.version;
  });
}

const linked = (title: string, id: string) => `[${title.replace(/([[\]])/g, "\\$1")}](doc:${id})`;

function utcMinute(d: Date): string {
  return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

/** A source's sentence as the todo first names it. */
function sourceSentence(a: PublishedArtefact, s: OwedSource): string {
  const now = s.now === null ? "That source was deleted since." : `That source is now at version ${s.now}.`;
  return `${linked(a.title, a.documentId)} was published as version ${a.version}, which drew on ${linked(s.title, s.id)} version ${s.drew}. ${now}`;
}

/** A source's dated line on an open redraft todo: again where the body names it already, else as first named. */
export function datedLine(a: PublishedArtefact, s: OwedSource, body: string, at: Date): string {
  const named = body.split("\n").some((l) => l.includes(`(doc:${s.id})`));
  const said = !named
    ? sourceSentence(a, s)
    : s.now === null
      ? `${linked(s.title, s.id)} was deleted since.`
      : `${linked(s.title, s.id)} moved again, to version ${s.now}.`;
  return `- ${utcMinute(at)}: ${said}`;
}

/** A redraft todo's title, body and criteria. */
export function redraftFiling(a: PublishedArtefact, owed: OwedSource[]): { title: string; body: string; criteria: string } {
  return {
    title: `Redraft ${a.title}: its sources changed`,
    body: [
      `Filed by afk's artefact check (AFK-14943): ${linked(a.title, a.documentId)} was published as version ${a.version}, and sources it drew on have changed since. Its next version is written from the sources as they stand now, naming them in \`sources\`, for a person to publish.`,
      "",
      redraftLine(a.documentId),
      "",
      "**Done when** a version of the artefact draws on each source below at its version now, or no longer names it: afk's artefact check then closes this todo. A further change to a source while it is open adds a dated line here.",
      "",
      "**Sources**",
      ...owed.map((s) => `- ${sourceSentence(a, s)}`),
    ].join("\n"),
    criteria: `1. A version of ${linked(a.title, a.documentId)} draws on each changed source's current version, or no longer names it, and afk's artefact check closes this todo.`,
  };
}

/** What one tick did, for its log line and its tests. */
export interface CheckResult {
  filed: string[];
  added: string[];
  closed: string[];
}

/** One published artefact as a tick settles it: its newest version's sources, and its newest redraft todo, open or closed. */
interface Settling {
  artefact: PublishedArtefact;
  newest: ArtefactSource[];
  todo: RedraftTodo | undefined;
}

/** Settle one published artefact's redraft todo against what it owes now. */
async function settle({ artefact: a, newest, todo }: Settling, now: Date, out: CheckResult): Promise<void> {
  const published = (await artefactSourcesOf([a.documentId], a.version)).get(a.documentId) ?? [];
  const owed = owedSources(published, newest);
  if (todo?.open && owed.length === 0) {
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done", REDRAFT_CLOSER);
    out.closed.push(todo.ref);
    return;
  }
  const fresh = freshSources(owed, todo?.body ?? "");
  if (fresh.length === 0) return;
  if (todo?.open) {
    await appendTodoBody(BY_PLATFORM, todo.id, fresh.map((s) => datedLine(a, s, todo.body, now)).join("\n"));
    out.added.push(todo.ref);
    return;
  }
  const filing = redraftFiling(a, owed);
  const made = await createTodo(a.productId, filing.title, { creator: "agent", part: "artefact_check" }, filing.body);
  await setTodoAcceptance(BY_PLATFORM, made.id, filing.criteria);
  out.filed.push(made.ref);
}

/** The artefact an open redraft todo names by its `- **Artefact:**` line. */
function artefactNamed(todo: RedraftTodo): string | undefined {
  return todo.body.split("\n").find((l) => l.startsWith(redraftLine("")))?.slice(redraftLine("").length).trim() || undefined;
}

/** Close as won't do each open redraft todo whose artefact, not among `published`, was deleted. */
async function closeDeleted(todos: RedraftTodo[], published: Set<string>, out: CheckResult): Promise<void> {
  const named = new Map(todos.filter((t) => t.open).map((t) => [artefactNamed(t), t] as const).filter((e): e is [string, RedraftTodo] => !!e[0] && !published.has(e[0])));
  const kept = await artefactsKept([...named.keys()]);
  for (const [id, t] of named) {
    if (kept.has(id)) continue;
    await setTodoState(BY_PLATFORM, t.id, "closed", "wont_do", REDRAFT_CLOSER);
    out.closed.push(t.ref);
  }
}

/**
 * One run of the check: each published artefact's redraft todo filed, added
 * to or closed, then each open one whose artefact was deleted closed. One
 * artefact failing leaves the others to run, and the next tick tries again.
 */
export async function checkArtefacts(now: Date = new Date()): Promise<CheckResult> {
  const out: CheckResult = { filed: [], added: [], closed: [] };
  const published = await publishedArtefacts();
  const ids = published.map((a) => a.documentId);
  const [newest, todos] = await Promise.all([artefactSourcesOf(ids), redraftTodos([...new Set(published.map((a) => a.productId))])]);
  // Newest first, so an artefact's open one, the newest it has, is found before any it closed.
  const todoOf = (id: string) => todos.find((t) => t.body.split("\n").includes(redraftLine(id)));
  for (const a of published) {
    await settle({ artefact: a, newest: newest.get(a.documentId) ?? [], todo: todoOf(a.documentId) }, now, out).catch((e) => {
      log.warn("artefact-check", `${a.documentId}'s redraft wasn't settled`, e);
    });
  }
  await closeDeleted(todos, new Set(ids), out);
  return out;
}

/** The check's clock: somewhere in the boot jitter, then every five minutes. */
export const artefactCheckClock: ClockSpec = {
  name: "artefact check",
  everyMs: ARTEFACT_CHECK_MS,
  tick: async () => {
    const r = await checkArtefacts();
    const said = [r.filed.length && `filed ${r.filed.join(", ")}`, r.added.length && `added to ${r.added.join(", ")}`, r.closed.length && `closed ${r.closed.join(", ")}`].filter(Boolean);
    if (said.length > 0) log.info("artefact-check", `artefact check: ${said.join("; ")}`);
  },
};
