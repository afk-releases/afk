import type { ClockSpec } from "./clock";
import { pickForSession, spawnedAccountOf } from "./session-pick";
import { getAccount } from "./store/bound/accounts";
import { getTodo, listProducts } from "./store/bound/products";
import { getSession, listSessionEvents } from "./store/bound/sessions";
import { getSetting, setSetting } from "./store/bound/settings";
import { spendTotals } from "./store/bound/spend";
import { createTodo, setTodoState } from "./store/bound/todo-writes";
import { PROOF_SETTING, type ProofCause, type ReleaseProof, type SessionEvent } from "./domain/chrome-status";
import { isScriptedProvider, type Account } from "./domain/clients";
import { type SessionStatus } from "./domain/sessions";
import { type Todo, BY_PLATFORM } from "./domain/todos";
import { makeRules, redactText } from "./redaction";
import { runningVersion } from "./release-train";
import { log } from "./log";
import { providerStopNow } from "./provider-stop";

/**
 * A hub's release proof (AFK-1368), run on staging's hub since afk's
 * integration retired (AFK-5519): a real session runs end to end on the
 * board at the commit it runs, and the soak of that candidate reads how it
 * went.
 *
 * The board proves itself. Its chart sets `AFK_RELEASE_PROOF` (the slug of
 * the proof's own product, under a client whose pool holds a keyed
 * account); once its server boots at a commit it hasn't proved, it files a
 * fresh todo on that product asking only that it be closed done, starts a
 * Do on it, which runs in the board's cell on that key, and judges it:
 * - **passed** once the todo is closed done;
 * - **failed** where the session ends or errs with the todo still open, or
 *   30 minutes go by, each with why;
 * - **skipped**, which the soak reads as couldn't run, where the day's
 *   proofs are spent, its start is refused for 15 minutes, it is still
 *   starting (waiting for room) after 30, or the session ends on the key's
 *   spend cap or a usage limit ({@link couldntRun}): none of those says
 *   anything of the commit. Once a later UTC day begins it is proved again
 *   (AFK-10322), so a skip holds the soak's proof line a day at most, and
 *   its `cause` says where it was the day's count or the key's cap. One on
 *   the key's cap is tried again every hour too (AFK-11646), first Checking
 *   its account where the refusal left it stopped by its provider (the one
 *   its Do spawned on, or where the pick held the Do, those its pool passes
 *   over as stopped, AFK-13262), so a
 *   person's raise of the limit acts within the hour, and a try the key refused
 *   before its session spent anything gives its start back to the day's.
 *
 * It spends real tokens on a capped key, so a commit is proved only once it
 * has run for `AFK_RELEASE_PROOF_QUIET_MIN` minutes (20), and at most
 * `AFK_RELEASE_PROOF_PER_DAY` (8) start in a UTC day; past that, a commit
 * goes unproved and says so.
 *
 * Its `why` is put through afk's redaction patterns before it is kept, since
 * it carries a session's error text.
 *
 * The outcome is kept in the board's setting `release_proof`, so a restart at
 * the same commit carries on rather than starting again. `GET
 * /api/status/soak` reads it for the version the board runs (`soak-read.ts`),
 * afk's soak load prints it as its `afk-soak: proof` line, and the soak's
 * `soak:proof` line on the staging place judges it (`delivery/soak.ts`).
 * Nothing new is reachable from outside.
 */

export { PROOF_SETTING };
const RUN_MS = 30 * 60_000;
const START_MS = 15 * 60_000;
const TICK_MS = 20_000;
/** How often a proof skipped on the key's cap is tried again within its day (AFK-11646). */
export const CAP_RETRY_MS = 60 * 60_000;
export const STARTS_SETTING = "release_proof_starts";

function numberOf(v: string | undefined, fallback: number): number {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** How long a commit runs before it is proved, and how many proofs start in a day. */
export function proofLimits(env: Record<string, string | undefined> = process.env): { quietMs: number; perDay: number } {
  return { quietMs: numberOf(env.AFK_RELEASE_PROOF_QUIET_MIN, 20) * 60_000, perDay: numberOf(env.AFK_RELEASE_PROOF_PER_DAY, 8) };
}

/** The day's starts after one more at `now`, or null where the day's are spent. Kept as ISO times, today's only. */
export function nextStarts(starts: readonly string[], now: Date, perDay: number): string[] | null {
  const day = now.toISOString().slice(0, 10);
  const today = starts.filter((s) => s.slice(0, 10) === day);
  return today.length >= perDay ? null : [...today, now.toISOString()];
}

const RULES = makeRules([]);
/** A why with anything afk's patterns take for a secret replaced. */
export function cleanWhy(why: string | null): string | null {
  return why === null ? null : redactText(why.slice(0, 2000), RULES).text;
}

export const PROOF_BODY = [
  "This todo is this board's release proof (AFK-1368). What it measures is this session itself: that a Do starts in this environment's cell, reaches the model and calls afk's tools, at the commit the environment runs. Your closing it is that measurement, and it claims nothing more.",
  "",
  "So there is nothing to build, check or prove beyond that, and nobody to ask. The product has no repos on purpose. Don't clone, edit, land or ask anything.",
  "",
  "Call `close_todo` on this todo straight away, with outcome `done` and the body `Closed by its own Do: it started, reached the model and called close_todo.`",
].join("\n");

/** The fixture product's slug where this server proves its releases, or null. */
export function proofProduct(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.AFK_RELEASE_PROOF?.trim();
  return v && /^[a-z0-9][a-z0-9-]*$/.test(v) ? v : null;
}

/** Why a session's last turn failed, from its events: the result's errors, an error event, or null. */
export function failureOf(events: readonly SessionEvent[]): string | null {
  let rested: string | null = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const p = (e.payload ?? {}) as { type?: string; is_error?: boolean; errors?: string[]; result?: string; message?: string; line?: string };
    if (e.type === "error" && p.message) return p.message;
    // How the session's last turn rested, in a line (PRF-4 asked the user rather than closing): said where no error is.
    if (e.type === "rest" && rested === null && typeof p.line === "string" && p.line.trim()) rested = p.line.trim();
    if (e.type === "sdk" && p.type === "result") return p.is_error ? (p.errors?.[0] ?? p.result ?? "its turn ended in error") : rested;
  }
  return rested;
}

/**
 * Whether a session's failure says the proof couldn't run rather than that
 * the commit failed it (AFK-5519): the key's spend cap or credit, or a usage
 * or rate limit, as the model's API words them.
 */
export function couldntRun(why: string | null): boolean {
  return !!why && /credit balance|spend(ing)? (limit|cap)|usage limit|rate[ _-]?limit|quota/i.test(why);
}

/**
 * Whether a session's failure says the key reached its spend limit
 * (AFK-10322), which a person raises: the API's words for a workspace's
 * limit or an empty credit balance, never a rate or a plan's usage limit,
 * which pass by themselves.
 */
export function capped(why: string | null): boolean {
  return !!why && /credit balance|spend(ing)? (limit|cap)|API usage limit|regain access on/i.test(why);
}

/**
 * Whether a proof that couldn't run is due to start again at `now`: once a
 * later UTC day has begun than the one it was skipped in (AFK-10322), or,
 * skipped on the key's cap, once {@link CAP_RETRY_MS} has gone by since
 * (AFK-11646).
 */
export function againDue(proof: Pick<ReleaseProof, "state" | "startedAt" | "endedAt" | "cause">, now: Date): boolean {
  if (proof.state !== "skipped") return false;
  const ended = proof.endedAt ?? proof.startedAt;
  return ended.slice(0, 10) < now.toISOString().slice(0, 10) || (proof.cause === "cap" && now.getTime() - Date.parse(ended) >= CAP_RETRY_MS);
}

/** When a skipped proof is due again, in ms: the next UTC day, or within the hour where the key's cap skipped it (AFK-11646). */
export function dueAgainAt(proof: Pick<ReleaseProof, "startedAt" | "endedAt" | "cause">, now: Date): number {
  const day = nextUtcDay(now);
  return proof.cause === "cap" ? Math.min(day, Date.parse(proof.endedAt ?? proof.startedAt) + CAP_RETRY_MS) : day;
}

/** The day's starts with the one made at `at` given back (AFK-11646). */
export function givenBack(starts: readonly string[], at: string): string[] {
  const i = starts.indexOf(at);
  return i < 0 ? [...starts] : [...starts.slice(0, i), ...starts.slice(i + 1)];
}

/** The next UTC day's start after `now`, in ms: when a skipped proof is due again. */
export function nextUtcDay(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

/**
 * The proof's next state, given its todo and its session as they are now.
 * Null where it stands as it is.
 */
export function judge(
  proof: ReleaseProof,
  todo: Pick<Todo, "ref" | "state" | "outcome"> | null,
  session: { status: SessionStatus } | null,
  events: readonly SessionEvent[],
  now: number,
): Pick<ReleaseProof, "state" | "why" | "cause"> | null {
  if (proof.state === "passed" || proof.state === "failed" || proof.state === "skipped") return null;
  const ref = todo?.ref ?? proof.todo ?? "its todo";
  if (todo?.state === "closed") {
    return todo.outcome === "done" ? { state: "passed", why: null } : { state: "failed", why: `the Do closed ${ref} as ${todo.outcome}` };
  }
  if (session && (session.status === "ended" || session.status === "error")) {
    const why = failureOf(events);
    const said = `the Do ${session.status === "error" ? "erred" : "ended"} without closing ${ref}${why ? `: ${why}` : ""}`;
    if (!couldntRun(why)) return { state: "failed", why: said };
    return { state: "skipped", why: said, cause: capped(why) ? "cap" : null };
  }
  if (now - Date.parse(proof.startedAt) > RUN_MS) {
    // Still starting, as while it waits for room in the cell: it never ran, so nothing of the commit is judged (AFK-5519).
    if (!session || session.status === "starting") return { state: "skipped", why: `${ref}'s Do never got past starting within ${RUN_MS / 60_000} minutes, so it couldn't run` };
    return { state: "failed", why: `${ref}'s Do didn't finish within ${RUN_MS / 60_000} minutes (it was ${session.status})` };
  }
  return null;
}

/**
 * Judge the proof's Do on every event of its session the store's read gives:
 * a cut to the last 50 missed an error a long tail of events followed
 * (AFK-8997).
 */
export async function judgeDo(
  proof: ReleaseProof,
  todo: Pick<Todo, "ref" | "state" | "outcome"> | null,
  session: { id: string; status: SessionStatus } | null,
  now: number,
): Promise<Pick<ReleaseProof, "state" | "why" | "cause"> | null> {
  const events = session ? await listSessionEvents(session.id) : [];
  return judge(proof, todo, session, events, now);
}

/**
 * A verdict, given the account its session ran on: a pass on a scripted
 * account (AFK-1369) called no model, so it proves nothing about a real
 * session and is a failure saying so. Integration's default account is the
 * scripted one, so a proof is real only where its product's client holds
 * the keyed account: hub-seed makes the proof's product under a client of
 * its own, Release proof, that does (AFK-1368).
 */
export function onAccount(
  next: Pick<ReleaseProof, "state" | "why" | "cause">,
  account: Pick<Account, "name" | "provider"> | Error | null,
): Pick<ReleaseProof, "state" | "why" | "cause"> {
  if (next.state !== "passed") return next;
  // An unread account can't show a model ran, so it fails rather than stands (AFK-1533).
  if (account instanceof Error) return { state: "failed", why: `the Do's account couldn't be read, so nothing shows a model ran: ${account.message}` };
  if (!account || !isScriptedProvider(account.provider)) return next;
  return { state: "failed", why: `the Do ran on ${account.name}, a scripted account, so no model ran: its client should hold the keyed account (hub-seed gives the Release proof client one)` };
}

async function readProof(): Promise<ReleaseProof | null> {
  const v = await getSetting(PROOF_SETTING);
  if (!v) return null;
  try {
    return JSON.parse(v) as ReleaseProof;
  } catch {
    return null;
  }
}

/** The proof kept, where the soak's read of the board finds it. */
async function keep(given: ReleaseProof): Promise<void> {
  await setSetting(PROOF_SETTING, JSON.stringify({ ...given, why: cleanWhy(given.why) }));
}

/**
 * The todo of a proof a new one replaces before it finished: a newer commit's
 * mid-run (FIX-33, 20 Oct 2026), or the same commit's again after it couldn't
 * run (AFK-10322). Closed as won't do so the fixture board isn't left with it open.
 */
async function retire(before: ReleaseProof | null, commit: string): Promise<void> {
  if (!before?.todo || (before.state !== "starting" && before.state !== "running" && before.state !== "skipped")) return;
  const todo = await getTodo(before.todo);
  if (todo?.state !== "open") return;
  await setTodoState(BY_PLATFORM, todo.id, "closed", "wont_do", "release proof");
  log.info("release-proof", `${todo.ref} closed, a new proof of afk ${commit.slice(0, 7)} replaces afk ${before.commit.slice(0, 7)}'s before it finished`);
}

/** The proof's todo's title: the work, naming its commit as a person reads one everywhere else, seven characters (AFK-2059, AFK-11295). */
export function proofTitle(commit: string): string {
  return `Prove afk ${commit.slice(0, 7)} runs a session end to end`;
}

async function readStarts(): Promise<string[]> {
  try {
    return JSON.parse((await getSetting(STARTS_SETTING)) ?? "[]") as string[];
  } catch {
    return [];
  }
}

const spentAny = (t: { rows: number; costUsd: number } | undefined) => !!t && t.rows + t.costUsd > 0;

/**
 * A try the key refused on its cap gives its start back to the day's
 * (AFK-11646), but only where staging's ledger shows its session spent
 * nothing: one that ran before the key stopped it stays counted, so
 * `AFK_RELEASE_PROOF_PER_DAY` still bounds what the proofs spend in a day.
 */
async function giveBackOnCap(proof: ReleaseProof, next: Pick<ReleaseProof, "cause">, session: { id: string } | null): Promise<void> {
  if (next.cause !== "cap" || !session) return;
  const [spent] = await spendTotals([{ from: proof.startedAt, to: new Date(Date.now() + 60_000).toISOString() }], { sessionId: session.id });
  if (spentAny(spent)) return;
  await setSetting(STARTS_SETTING, JSON.stringify(givenBack(await readStarts(), proof.startedAt)));
  log.info("release-proof", `${proof.todo ?? "the proof"}'s start was given back: the key refused it on its cap before it spent anything`);
}

async function start(slug: string, commit: string, perDay: number, before: ReleaseProof | null): Promise<ReleaseProof> {
  await retire(before, commit).catch((e) => log.warn("release-proof", `the superseded proof's todo wasn't closed: ${(e as Error).message}`));
  const starts = await readStarts();
  const now = new Date();
  const next = nextStarts(starts, now, perDay);
  if (!next) {
    const skipped: ReleaseProof = {
      commit,
      state: "skipped",
      todo: null,
      sessionId: null,
      why: `today's ${perDay} release proofs are spent (AFK_RELEASE_PROOF_PER_DAY)`,
      startedAt: now.toISOString(),
      endedAt: now.toISOString(),
      cause: "spent",
    };
    await keep(skipped);
    return skipped;
  }
  await setSetting(STARTS_SETTING, JSON.stringify(next));
  const product = (await listProducts("active")).find((p) => p.slug === slug);
  if (!product) throw new Error(`this board has no product ${slug}`);
  const todo = await createTodo(product.id, proofTitle(commit), { creator: "agent", part: "release_proof" }, PROOF_BODY);
  // Started at the time its start was counted at, so a refused try gives back that one (AFK-11646).
  const proof: ReleaseProof = { commit, state: "starting", todo: todo.ref, sessionId: null, why: null, startedAt: now.toISOString(), endedAt: null };
  await keep(proof);
  log.info("release-proof", `${todo.ref} filed for afk ${commit.slice(0, 7)}`);
  return proof;
}

/** Whether the key has room for a proof skipped on its cap, and where it hasn't, why, as the log says it. */
type Room = { room: true } | { room: false; why: string };
const ROOM: Room = { room: true };

/**
 * Whether the key has room for a proof skipped on its cap (AFK-11646): the
 * refused try left its account stopped by its provider, which the board
 * passes over until a Check passes, so where it stands stopped, a Check runs,
 * and only its pass, which lifts the stop, lets the proof start again. A
 * usage limit's refusal fails the Check without stamping anything, so the
 * proof waits another hour. Any other skip, or an account not stopped, has room.
 *
 * Where the refused try's Do was held at the pick, it spawned on nothing
 * (AFK-13262), so the accounts Checked are those its pool's pick passes over
 * now as stopped by their provider; a pick that finds an account has room. A
 * pool held some other way runs no Check and waits the hour, saying what
 * holds it, and so does a read that fails: it never counts as room.
 */
async function keyHasRoom(proof: ReleaseProof): Promise<Room> {
  if (proof.cause !== "cap" || !proof.sessionId) return ROOM;
  const found = await stoppedFor(proof.sessionId).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
  if (found instanceof Error) return { room: false, why: `the key's account couldn't be read: ${found.message}` };
  if (!found) return ROOM;
  if (found.stopped.length === 0) return { room: false, why: `its pool is held with no account stopped by its provider to Check: ${found.held}` };
  return (await anyCheckPasses(found.stopped)) ? ROOM : { room: false, why: "the key's account failed its Check" };
}

/**
 * What holds the refused try's session: null where nothing does, else the
 * accounts stopped by their provider now, which may be none, and the pick's
 * words on what holds its pool. Throws where a read fails.
 */
async function stoppedFor(sessionId: string): Promise<{ stopped: Account[]; held: string } | null> {
  const spawned = await spawnedAccountOf(sessionId);
  if (spawned) return providerStopNow(spawned.providerStop, Date.now()) ? { stopped: [spawned], held: "" } : null;
  // Its scope read here, since the pick's own read falls back to All clients' pool where it fails.
  const { scopeOfSession } = await import("./scope-of");
  const level = await scopeOfSession(sessionId);
  if (!level) throw new Error("its session's scope wasn't found");
  const pick = await pickForSession(sessionId, { level });
  if (pick.account) return null;
  // Every member passed over, since one held on its credential too is passed over under that first.
  const passed = await Promise.all(pick.passed.map((p) => getAccount(p.accountId)));
  return {
    stopped: passed.filter((a): a is Account => !!a && !!providerStopNow(a.providerStop, Date.now())),
    held: pick.passed.map((p) => p.why).join("; ") || "its pool is empty",
  };
}

/** Whether a Check of any of these accounts passes, which lifts its stop; Checked one at a time, stopping at the first pass. */
async function anyCheckPasses(accounts: Account[]): Promise<boolean> {
  const { startAccountCheck } = await import("./account-checks");
  for (const account of accounts) {
    const check = await startAccountCheck(account);
    if (check.state === "done" && check.report.signedIn) return true;
  }
  return false;
}

/** A skipped proof due again: started where the key has room, else kept skipped from now, due again within the hour. */
async function again(slug: string, commit: string, perDay: number, proof: ReleaseProof): Promise<ReleaseProof> {
  const room = await keyHasRoom(proof);
  if (room.room) return await start(slug, commit, perDay, proof);
  const still = { ...proof, endedAt: new Date().toISOString() };
  await keep(still);
  log.info("release-proof", `afk ${commit.slice(0, 7)}'s proof stays skipped: ${room.why}, so it still has no room`);
  return still;
}

/**
 * One step: start the Do where it hasn't started, or start it again where it
 * couldn't run on an earlier UTC day (AFK-10322) or, on the key's cap, an
 * hour ago once a Check finds the key has room (AFK-11646), its Do spawned
 * or held at the pick (AFK-13262), or judge it. Null once it
 * is judged for good; else the time before which no step is needed.
 */
export async function step(slug: string, commit: string, perDay: number): Promise<number | null> {
  let proof = await readProof();
  if (!proof || !commit.startsWith(proof.commit.slice(0, 7)) || !proof.commit.startsWith(commit.slice(0, 7))) proof = await start(slug, commit, perDay, proof);
  else if (againDue(proof, new Date())) proof = await again(slug, commit, perDay, proof);
  if (proof.state === "passed" || proof.state === "failed") return null;
  if (proof.state === "skipped") return dueAgainAt(proof, new Date());
  const todo = proof.todo ? await getTodo(proof.todo) : null;
  if (proof.state === "starting" && todo) {
    const { sessionStarts } = await import("./session-starts");
    try {
      const s = await sessionStarts.startTodoSession(todo.id);
      proof = { ...proof, state: "running", sessionId: s.id };
      await keep(proof);
      log.info("release-proof", `${todo.ref}'s Do started (${s.id})`);
    } catch (e) {
      const why = (e as Error).message;
      if (Date.now() - Date.parse(proof.startedAt) > START_MS) {
        // A start refused says nothing of the commit, so it couldn't run (AFK-5519).
        await keep({ ...proof, state: "skipped", why: `${todo.ref}'s Do couldn't start: ${why}`, endedAt: new Date().toISOString() });
        return nextUtcDay(new Date());
      }
      if (proof.why !== why) await keep({ ...proof, why: `waiting to start: ${why}` });
      return 0;
    }
  }
  const session = proof.sessionId ? await getSession(proof.sessionId) : null;
  const judged = await judgeDo(proof, todo, session, Date.now());
  if (!judged) return 0;
  // The account its Do was spawned on (AFK-2754): what ran, never a pick made now.
  const ran = session
    ? await spawnedAccountOf(session.id).then(
        (a) => a ?? new Error("its session has no spawn account on record"),
        (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
      )
    : null;
  const next = onAccount(judged, ran);
  const ended = { ...proof, ...next, endedAt: new Date().toISOString() };
  await keep(ended);
  log.info("release-proof", `afk ${commit.slice(0, 7)} ${next.state}${next.why ? `: ${next.why}` : ""}`);
  await giveBackOnCap(proof, next, session).catch((e) => log.warn("release-proof", `the refused try's start wasn't given back: ${(e as Error).message}`));
  return next.state === "skipped" ? dueAgainAt(ended, new Date()) : null;
}

let proved = false;

/**
 * The proof's clock, on a hub whose chart names a fixture product to prove
 * releases on: a step every {@link TICK_MS} until its Do is judged, and one
 * that couldn't run again once the next UTC day begins (AFK-10322), or
 * within the hour on the key's cap (AFK-11646). Its
 * first waits until after the board's boot sweeps and the slim cell's join,
 * and only once no newer landing has superseded this commit: one would have
 * redeployed it. A restart at a commit already proved or under way carries on
 * within a minute.
 */
export async function releaseProofClock(): Promise<ClockSpec> {
  const slug = proofProduct();
  const commit = runningVersion();
  const { quietMs, perDay } = proofLimits();
  const p = slug && commit ? await readProof().catch(() => null) : null;
  const known = !!(p && commit && commit.startsWith(p.commit.slice(0, 7)) && p.commit.startsWith(commit.slice(0, 7)));
  let notBefore = Date.now() + (known ? 60_000 : Math.max(60_000, quietMs));
  return {
    name: "release proof",
    everyMs: TICK_MS,
    first: known ? 60_000 : Math.max(60_000, quietMs),
    on: "hub",
    enabled: () => !!slug && !!commit,
    tick: async (at: Date) => {
      // Held here too, against a nudge before `first` (AFK-1368: FIX-35 started 20 s after boot, before the slim cell had joined).
      if (proved || at.getTime() < notBefore) return;
      const next = await step(slug!, commit!, perDay).catch((e) => {
        log.warn("release-proof", `${(e as Error).message}`);
        return 0;
      });
      if (next === null) proved = true;
      else notBefore = Math.max(notBefore, next);
    },
  };
}
