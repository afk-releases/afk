import type { KnownLine, RequestKind, TodoRequest } from "../domain/requests";
import type { Product } from "../domain/products";
import { bySession, type Todo } from "../domain/todos";
import type { JudgeAsk, JudgeCost } from "../guardrails/research-check";
import { log } from "../log";
import { callerFor, mayRead, type Caller } from "../reach";
import { getClient } from "../store/bound/clients";
import { listConnections } from "../store/bound/connections";
import { getDoc, signedDocFor } from "../store/bound/docs";
import { addTodoNeeds } from "../store/bound/needs";
import { getProduct, getTodo } from "../store/bound/products";
import { recordResearchSpend } from "../store/bound/spend";
import { listTeams, lockTeam, openRequestsOfTeam, openTeamProposalNamed } from "../store/bound/teams";
import { fileHold } from "../store/bound/todo-writes";
import type { StoredRequest } from "../store/requests";
import type { StoredTeam } from "../store/teams";
import { fileUpstream, type UpstreamDeps } from "../upstream/file";
import { judgeRequest, requestJudgeOn, REQUEST_JUDGE_MODEL, type JudgedRequest } from "./judge";
import { recordRequest, sessionName } from "./record";

/**
 * Filing a request (AFK-14295): `file_request`'s work. A session names the
 * team, the kind, the need, why, what we already know with sources, and
 * the work it is for. Before it files: the team's open requests come back
 * first, so the session adds its work to one that already asks the same
 * (`join`), unless it says it read them (`checkedOpen`); a team its client
 * lacks is refused; and the judge (`judge.ts`) reads the request. It sits
 * on the list of the product the first work is on, and each work needs it.
 * A request about an unmanaged product the team runs, which has a tracker,
 * also goes into that tracker as a linked issue does (`fileUpstream`),
 * through its four gates, and filing it raised it.
 */

export interface RequestInput {
  team: string;
  kind: RequestKind;
  title: string;
  need: string;
  why: string;
  known: KnownLine[];
  /** The refs of the waiting work. */
  for: string[];
  neededBy?: { date: string; source: string };
  /** The unmanaged product the request is about, by its name, slug or id. */
  about?: string;
  /** An open request of the team's to add the work to, rather than filing. */
  join?: string;
  /** The session read the team's open requests, and none asks the same. */
  checkedOpen?: boolean;
  sessionId: string | null | undefined;
  ownProductId?: string;
  /**
   * The open Ask a filing session writes for (AFK-14300), by id: the one
   * hold `for` may name, since the Ask, not its waiting work, waits on what
   * it files. Only the filing mode's tool sets it.
   */
  forAsk?: string;
}

/** What a caller can swap: the judges and the spend, in tests. */
export interface RequestDeps {
  judge?: JudgeAsk;
  onSpend?: (c: JudgeCost) => void;
  upstream?: UpstreamDeps;
}

/** An open request as the answer lists it. */
interface OpenListed {
  ref: string;
  title: string;
  kind: RequestKind;
  need: string;
}

export type RequestFiled =
  | { filed: true; request: { ref: string; id: string; productId: string }; team: string; work: string[]; raised: { ref: string; key: string; url: string } | null }
  | { filed: false; joined: { ref: string; id: string; productId: string }; team: string; work: string[] }
  | { filed: false; open: OpenListed[]; team: string };

/** A refusal: the words go to the session as they are. */
export class RequestRefused extends Error {}

/** The judge's refusal, with its reason as a person reads it (AFK-14300): the box of an Ask afk wrote the request for gives it. */
export class JudgeRefused extends RequestRefused {
  constructor(
    message: string,
    readonly said: string,
  ) {
    super(message);
  }
}

/** Whether a todo is work a request may be for: no hold, or the Ask a filing session writes for (AFK-14300). */
function isWork(todo: Todo, forAsk: string | undefined): boolean {
  if (todo.hold === null) return true;
  return todo.hold === "ask" && todo.id === forAsk;
}

/** One work the request is for, as `for` names it: open, no hold but the Ask a filing session writes for, and readable by the caller. */
async function workNamed(caller: Caller, ref: string, forAsk: string | undefined): Promise<Todo> {
  const todo = await getTodo(ref);
  const readable = todo ? await mayRead(caller, { productId: todo.productId }, { what: `todo ${ref}` }) : false;
  if (!todo || !readable) throw new RequestRefused(`no todo ${ref} — \`for\` takes the refs of the work that waits on the request`);
  if (todo.state !== "open") throw new RequestRefused(`${todo.ref} is closed, and only open work waits on a request`);
  if (!isWork(todo, forAsk)) throw new RequestRefused(`${todo.ref} is itself a hold, not work: name the work that waits on it`);
  return todo;
}

/** The work the request is for, each named as `workNamed` takes it, and all on one client's products. */
async function worksOf(caller: Caller, refs: readonly string[], forAsk?: string): Promise<{ works: Todo[]; product: Product }> {
  if (refs.length === 0) throw new RequestRefused("name the work the request is for in `for`: a request no open work needs closes by itself");
  const works: Todo[] = [];
  for (const ref of refs) works.push(await workNamed(caller, ref, forAsk));
  const product = await getProduct(works[0].productId);
  if (!product) throw new RequestRefused(`no product for ${works[0].ref}`);
  for (const w of works.slice(1)) {
    if ((await getProduct(w.productId))?.clientId !== product.clientId) throw new RequestRefused(`${w.ref} is on another client's product: a request goes to one client's team, so file one for each client`);
  }
  return { works, product };
}

/**
 * The client's team the name names, or the refusal naming the teams it has
 * and saying what to do: propose the team for a person to add (AFK-14771),
 * or, where it is proposed already and waits on a person's press
 * (`proposed`), wait for it; `rule` says what afk does only for a team it
 * knows.
 */
export function teamNamed(teams: StoredTeam[], name: string, client: string, { rule = "afk files a request only to a team it knows", proposed = false }: { rule?: string; proposed?: boolean } = {}): StoredTeam {
  const team = teams.find((t) => t.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (team) return team;
  const have = teams.length > 0 ? `Its teams: ${teams.map((t) => t.name).join(", ")}.` : "It has no teams yet.";
  const next = proposed
    ? `${name.trim()} is proposed already, and waits in the Inbox as a New team item for a person to add: name it again once it is added, and propose it no more.`
    : "Propose the team with ask_questions' `teams` for a person to add, never add it yourself.";
  throw new RequestRefused(`${name} is not a team of ${client}, and ${rule}. ${have} ${next}`);
}

/** Whether a team of this name is proposed at the client and waits on a person's press (AFK-14771). */
export async function proposedTeam(clientId: string, name: string): Promise<boolean> {
  return (await openTeamProposalNamed(clientId, name)) !== null;
}

/** The unmanaged product `about` names, which the team must run. */
function aboutOf(team: StoredTeam, about: string): StoredTeam["products"][number] {
  const want = about.trim().toLowerCase();
  const product = team.products.find((p) => p.id === about || p.slug.toLowerCase() === want || p.name.toLowerCase() === want);
  if (!product) {
    const runs = team.products.length > 0 ? `it runs ${team.products.map((p) => p.name).join(", ")}` : "it runs no product afk knows";
    throw new RequestRefused(`${team.name} doesn't run ${about}: ${runs}. Leave \`about\` out, or name one of those`);
  }
  return product;
}

/** The request's body as its todo keeps it, which search_todos and read_todo read. */
export function requestBody(r: Pick<RequestInput, "need" | "why" | "known" | "neededBy">): string {
  const known = r.known.length > 0 ? r.known.map((k) => `- ${k.line.trim()} (from ${k.source.trim()})`).join("\n") : "- Nothing yet.";
  const by = r.neededBy ? `\n\n**Needed by** ${r.neededBy.date}, a date the team set (${r.neededBy.source.trim()}).` : "";
  return `**What we need:** ${r.need.trim()}\n\n**Why:** ${r.why.trim()}\n\n**What we already know:**\n${known}${by}`;
}

/** The judge's real call, its spend booked to the filing session. */
async function judgeAsk(sessionId: string, productId: string, deps: RequestDeps): Promise<{ ask: JudgeAsk; onSpend: (c: JudgeCost) => void }> {
  if (deps.judge) return { ask: deps.judge, onSpend: deps.onSpend ?? (() => {}) };
  const { ownCallAccount } = await import("../session-pick");
  const account = await ownCallAccount(sessionId);
  if (!account) throw new RequestRefused("afk's judge has no account to run on just now, so nothing was filed: try again shortly.");
  return {
    ask: requestJudgeOn(account, REQUEST_JUDGE_MODEL),
    onSpend: (c) =>
      void recordResearchSpend({ sessionId, productId, accountId: account.id, label: "request judge", cumUsd: c.cumUsd, modelUsage: c.modelUsage, model: c.model }).catch((e) =>
        log.error("requests", `judge spend for ${sessionId}: ${(e as Error).message}`),
      ),
  };
}

/** The tracker an unmanaged product has, and its agreement's text, where it has both: else the request isn't the tracker's. */
async function trackerOf(productId: string): Promise<{ agreement: string } | null> {
  const connections = await listConnections(productId);
  if (!connections.some((c) => c.kind === "tracker")) return null;
  const meta = await signedDocFor(productId, "ops_manager");
  const doc = meta ? await getDoc(meta.id) : null;
  return { agreement: doc?.content ?? "" };
}

const listed = (r: StoredRequest): OpenListed => ({ ref: r.ref, title: r.title, kind: r.request.kind, need: r.request.need });

/** Everything a filing reads before it decides: who files, the work, the team and its open requests. */
interface Filing {
  input: RequestInput;
  sessionId: string;
  by: string;
  works: Todo[];
  product: Product;
  teams: StoredTeam[];
  team: StoredTeam;
  open: StoredRequest[];
}

async function filingOf(input: RequestInput): Promise<Filing> {
  const sessionId = input.sessionId;
  if (!sessionId) throw new RequestRefused("only a session files a request");
  const caller = await callerFor(sessionId, input.ownProductId);
  const { works, product } = await worksOf(caller, input.for, input.forAsk);
  if (caller.kind === "session" && !caller.edit.has(product.id)) throw new RequestRefused(`this session files nothing on ${product.name}, the product ${works[0].ref} is on`);
  const teams = await listTeams(product.clientId);
  const known = teams.some((t) => t.name.trim().toLowerCase() === input.team.trim().toLowerCase());
  const team = teamNamed(teams, input.team, (await clientName(product)) ?? "this client", { proposed: !known && (await proposedTeam(product.clientId, input.team)) });
  return { input, sessionId, by: await sessionName(sessionId), works, product, teams, team, open: await openRequestsOfTeam(team.id) };
}

const refsOf = (works: readonly Todo[]): string[] => works.map((w) => w.ref);

/** Add each work's need on the open request `join` names, with no judge. */
async function joinOpen(f: Filing, join: string): Promise<RequestFiled> {
  const joined = f.open.find((r) => r.ref.toLowerCase() === join.trim().toLowerCase() || r.id === join);
  if (!joined) throw new RequestRefused(`${join} is not an open request of ${f.team.name}'s: its open ones are ${f.open.map((r) => r.ref).join(", ") || "none"}`);
  for (const w of f.works) await addTodoNeeds(bySession(f.sessionId), w.id, [joined.id]);
  await recordRequest({ productId: joined.productId, on: joined.ref, by: { name: f.by }, what: `Added ${refsOf(f.works).join(", ")} to ${joined.ref}, a request to ${f.team.name}` });
  return { filed: false, joined: { ref: joined.ref, id: joined.id, productId: joined.productId }, team: f.team.name, work: refsOf(f.works) };
}

/** What the judge reads of the filing: the request, its team, the client's other teams, and the agreement on the tracker route. */
function judgedOf(f: Filing, tracker: { product: string; agreement: string } | null): JudgedRequest {
  const productsOf = (t: StoredTeam) => t.products.map((p) => p.name);
  return {
    title: f.input.title.trim(),
    kind: f.input.kind,
    need: f.input.need.trim(),
    why: f.input.why.trim(),
    known: f.input.known,
    team: { name: f.team.name, roles: f.team.people.map((p) => p.role).filter(Boolean), products: productsOf(f.team) },
    others: f.teams.filter((t) => t.id !== f.team.id).map((t) => ({ name: t.name, products: productsOf(t) })),
    tracker,
  };
}

/** Ask the judge, and refuse what it refuses, with Audit's row and the reason to the session. */
async function judgeOrRefuse(f: Filing, judged: JudgedRequest, deps: RequestDeps): Promise<void> {
  const { ask, onSpend } = await judgeAsk(f.sessionId, f.product.id, deps);
  const verdict = await judgeRequest(judged, ask, onSpend);
  if (verdict.ok) return;
  const said = `${verdict.reason ? `${verdict.reason}: ` : ""}${verdict.why}`;
  await recordRequest({ productId: f.product.id, on: f.works[0].ref, by: { name: f.by }, what: `The judge refused a request to ${f.team.name}, "${judged.title}": ${said}` });
  throw new JudgeRefused(`afk's judge refused this request, so nothing was filed. ${said} A request says what the work needs from ${f.team.name} and why, never the means; asks only what that team alone gives; and never what a document or the code already answers. A form their process requires is an Ask, not a request.`, said);
}

/** File it in the tracker of the product it is about, as `add_todo` files an issue there, once its team is still there: the linked todo that raised it. */
async function raiseInTracker(f: Filing, about: { id: string; name: string }, deps: RequestDeps): Promise<{ ref: string; key: string; url: string; id: string }> {
  await refuseRemovedTeam(f);
  const up = await fileUpstream({ productId: about.id, title: f.input.title.trim(), body: `${f.input.need.trim()}\n\nWhy: ${f.input.why.trim()}`, forRef: f.works[0].ref, sessionId: f.sessionId, ownProductId: f.input.ownProductId }, deps.upstream ?? {});
  if (!up.filed) throw new RequestRefused(`${about.name}'s tracker took nothing: ${"question" in up ? "the filing went to a person's card instead" : "it waits on a person's card"}. File the request without \`about\`, and its holder raises it.`);
  return { ref: up.todo.ref, key: up.issue.key, url: up.issue.url, id: up.todo.id };
}

/** The request's own part, as its todo keeps it. */
function requestOf(f: Filing, about: string | null, linkedTodoId: string | null): TodoRequest {
  const { input } = f;
  return {
    teamId: f.team.id,
    kind: input.kind,
    need: input.need.trim(),
    why: input.why.trim(),
    known: input.known.map((k) => ({ line: k.line.trim(), source: k.source.trim() })),
    neededBy: input.neededBy ? { date: input.neededBy.date, source: input.neededBy.source.trim() } : null,
    about,
    linkedTodoId,
    closed: null,
  };
}

/** The unmanaged product the request is about, where it names one, and its tracker's agreement, where it has a tracker. */
async function routeOf(f: Filing): Promise<{ about: { id: string; name: string } | null; tracker: { product: string; agreement: string } | null }> {
  if (!f.input.about) return { about: null, tracker: null };
  const about = aboutOf(f.team, f.input.about);
  const tracker = await trackerOf(about.id);
  return { about, tracker: tracker && { product: about.name, agreement: tracker.agreement } };
}

/**
 * Refuse a filing whose team went while it was read and judged (AFK-14415):
 * run before a tracker raise, and again inside the request's insert, where
 * `lockTeam` holds the row so a removal waits for the insert and then
 * refuses on the open request.
 */
async function refuseRemovedTeam(f: Filing): Promise<void> {
  if (!(await lockTeam(f.team.id))) throw new RequestRefused(`${f.team.name} was removed while this request was being filed, so nothing was filed. Ask a person which team the work waits on now (ask_questions).`);
}

/** File a request, add work to an open one, or hand back the team's open requests to read first. */
export async function fileRequest(input: RequestInput, deps: RequestDeps = {}): Promise<RequestFiled> {
  const f = await filingOf(input);
  if (input.join) return await joinOpen(f, input.join);
  if (f.open.length > 0 && input.checkedOpen !== true) return { filed: false, open: f.open.map(listed), team: f.team.name };
  const { about, tracker } = await routeOf(f);
  await judgeOrRefuse(f, judgedOf(f, tracker), deps);
  const raised = about && tracker ? await raiseInTracker(f, about, deps) : null;
  const { hold } = await fileHold({
    productId: f.product.id,
    hold: "request",
    title: input.title.trim(),
    body: requestBody(input),
    action: null,
    check: null,
    request: requestOf(f, about?.id ?? null, raised?.id ?? null),
    filedBy: { creator: "agent", sessionId: f.sessionId },
    forTodos: refsOf(f.works),
    forAsk: input.forAsk,
    before: () => refuseRemovedTeam(f),
  });
  return await filed(f, hold, raised);
}

/** Audit's row for a filing, and what the tool tells the session. */
async function filed(f: Filing, hold: Todo, raised: { ref: string; key: string; url: string } | null): Promise<RequestFiled> {
  const where = raised ? `, raised in their tracker as ${raised.key}` : "";
  await recordRequest({ productId: f.product.id, on: hold.ref, by: { name: f.by }, what: `Filed ${hold.ref} with ${f.team.name}, for ${refsOf(f.works).join(", ")}${where}` });
  return { filed: true, request: { ref: hold.ref, id: hold.id, productId: f.product.id }, team: f.team.name, work: refsOf(f.works), raised: raised && { ref: raised.ref, key: raised.key, url: raised.url } };
}

/** The client's name, for a refusal. */
async function clientName(product: Product): Promise<string | null> {
  return (await getClient(product.clientId))?.name ?? null;
}
