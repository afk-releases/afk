import { execFile } from "node:child_process";
import { refuseUnmanaged } from "../unmanaged";
import { commandHold, outsideCall } from "../call-via";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import type { ClockSpec } from "../clock";
import { getCell } from "../store/bound/cells";
import { getEnvironment, listEnvironments, touchEnvironment } from "../store/bound/environments";
import { getTodo, listProducts } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { runningVerifications } from "../store/bound/verifications";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";
import type { Todo } from "../domain/todos";
import { JOB_PROFILE } from "../job-profiles";
import { declaredEnvironment, environmentUrl } from "./declared";
import { deployEnvironment, environmentsEnabled, gitDirOf, removeEnvironmentNow, resolveSha } from "./deploy";
import { cellBudgetRoom } from "./cell-budget";
import { callAheadOf, joinLine, leaveLine, placeWords } from "./room-line";
import { takeDownIfStuck, takenDown, takenDownWhy } from "./stuck-sweep";
import { withPoolRoom } from "./pool-room";
import { placeOfClientNow } from "./place";
import { COPY_PREFIX, isCopy, type EnvironmentName } from "./spec";
import { log } from "../log";
import { buildPeakOf } from "../build-memory";
import { readTakenLine, type ImagesAnswer } from "./taken-images";

export { COPY_PREFIX, isCopy };

const exec = promisify(execFile);

/**
 * A pinned copy of a product (AFK-1851, P4 of AFK-1826's plan): the product
 * as it stood at one commit, started for a job and gone once the job is done,
 * so a recording (AFK-1861), a replay before production (AFK-1867) and a Do's
 * proof (AFK-1860) each run on a copy nobody else changes under them.
 *
 * A copy is the product's own declaration with integration's
 *   values, deployed by `deployEnvironment` at that commit as
 *   `do-copy-<sha7>-<hex>`, wherever its environments run. The name is a
 *   Do's own (`do-…`) as far as a cell knows, so every cell's agent takes
 *   it today, fences it as an unlanded branch (a Do's copy may be one), and
 *   counts it in the cell's budget. It can never be a todo's `do-<ref>`,
 *   since a ref has one hyphen. On a hub, afk's own copy is this one, in
 *   integration's virtual cluster (ADR 0090). In a cell Kubernetes places,
 *   it deploys once its disks fit the environments pool beside every other
 *   environment's (AFK-4379, `pool-room.ts`); in one admitted by its
 *   budget, once a place is free. Either way it waits in the cell's line,
 *   ordered by first ask (AFK-5080, `room-line.ts`): a session within its
 *   call, then hearing what holds the room and its place, which it keeps
 *   for a while; a part of afk waits its turn.
 *
 * A copy names who holds it: `session:<id>`, a Do or the Verify of its todo,
 * or `part:<name>`, a part of afk. The copies clock ends one once its holder
 * has ended for good (a Do's todo closed or off Activity, a Verify's round
 * over), or once nothing has used it for `COPY_IDLE_MS`; a rest keeps it.
 * A pinned copy that failed, unless taken down as stuck or emptied, goes `COPY_FAILED_MS` after it failed, so it
 * gives its cell's place back within minutes (AFK-6295): its holder already
 * had the failure's output in the reply that saw it fail, and the holder's
 * next start at the same commit ends it there and then.
 * Every read and start of one is a use. Every copy goes once it has run `COPY_MAX_AGE_MS` from its first deploy, whatever
 * used or redeployed it since (AFK-5508, the Security lead's term on it).
 *
 * **A following copy** (AFK-5508) is a Do's own environment: a cluster copy
 * held by the Do that `follows` its branch, `s/<ref>/<branch>`, redeployed in
 * place at the branch's head each time it moves (`followCopies`), so its
 * name, namespace and URL stay what its first deploy made them, and the
 * driver token and a Mac agent keep their host. One per Do: a call naming
 * another branch re-aims it. It has no idle end; instead it goes once its Do
 * rests or parks on anything but its own Verify or landing (`holderRests`),
 * and at the Do's landing, as `tearDownOwn` ends it. A redeploy by the follow
 * clock is no use of it. A Mac's afk ran a copy of afk as a process of its
 * own, on a board of its own, until AFK-2282 removed the Mac's shape.
 */

/** How long a copy may sit unused before its clock ends it. */
export const COPY_IDLE_MS = 30 * 60_000;
/** How long a pinned copy that failed keeps its place before its clock ends it (AFK-6295). */
export const COPY_FAILED_MS = 5 * 60_000;
/** How long any copy may run from its first deploy (AFK-5508): the sandbox throwaway's 24 h. */
export const COPY_MAX_AGE_MS = 24 * 60 * 60_000;
/** A copy's name: its commit, and four hex so the same commit can be copied twice. */
export function copyName(sha: string, nonce: string = randomBytes(2).toString("hex")): EnvironmentName {
  if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new Error(`not a commit: ${sha}`);
  if (!/^[0-9a-f]{4}$/.test(nonce)) throw new Error(`not a copy's nonce: ${nonce}`);
  return `${COPY_PREFIX}${sha.slice(0, 7)}-${nonce}` as EnvironmentName;
}

export type CopyHolder = `session:${string}` | `part:${string}`;

export function isCopyHolder(h: string): h is CopyHolder {
  return /^(session|part):[A-Za-z0-9._-]{1,100}$/.test(h);
}

export interface PinnedCopy {
  name: string;
  state: "deploying" | "deployed" | "failed";
  url: string;
  sha: string;
  holder: string;
  /** Where it runs. */
  namespace: string | null;
  step?: string;
  output?: string;
  /** The hub image's `afk build memory peak:` line, where its build logged one (AFK-4216). */
  buildPeak?: string;
  /** Each image it runs, by name, once deployed: `…/release/<name>@sha256:…` where it runs its commit's built release (AFK-4392). */
  images?: Record<string, string>;
  /**
   * Of a copy of afk on a hub, once deployed (AFK-4395): each image built
   * from its commit and each taken from a release by that release's digest,
   * with the release's commit, and any neither built nor taken, and why.
   */
  built?: Record<string, string>;
  taken?: Record<string, string>;
  release?: ImagesAnswer["release"];
  neither?: Record<string, string>;
  /** Why afk took this holder's last copy at the commit down, stuck (AFK-4808) or emptied (AFK-13556), told once, as this call starts another. */
  earlier?: string;
  /** The branch a following copy follows (AFK-5508), `s/<ref>/<branch>`. */
  follows?: string;
  next?: string;
}

async function report(product: Product, row: ProductEnvironment): Promise<PinnedCopy> {
  const url = row.namespace === null ? "" : await environmentUrl(product, row.name as EnvironmentName);
  const state = row.state === "deployed" || row.state === "deploying" ? row.state : "failed";
  const peak = buildPeakOf(row.output);
  const base: PinnedCopy = { name: row.name, state, url, sha: row.sha ?? "", holder: row.holder ?? "", namespace: row.namespace, ...(row.follows ? { follows: row.follows } : {}), ...(peak ? { buildPeak: peak } : {}) };
  if (state === "deployed") {
    const answer = readTakenLine(row.output);
    const which = answer ? { built: answer.built, taken: answer.taken, ...(answer.release ? { release: answer.release } : {}), ...(answer.neither ? { neither: answer.neither } : {}) } : {};
    return Object.keys(row.images ?? {}).length > 0 ? { ...base, images: row.images, ...which } : { ...base, ...which };
  }
  if (state === "deploying") return { ...base, ...(row.step ? { step: row.step } : {}), next: "still starting: read it again to keep waiting" };
  return { ...base, output: (row.output ?? "").split("\n").slice(-30).join("\n") };
}

/** A product's copies, as their rows say. */
export async function copiesOf(productId: string): Promise<ProductEnvironment[]> {
  return (await listEnvironments(productId)).filter((e) => isCopy(e.name));
}

async function waitFor(done: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([done.catch(() => {}), new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

/**
 * A place in a cell admitted by its budget, waited for up to `waitMs` in the
 * cell's line (AFK-5080, `room-line.ts`): let in only once the places left
 * outnumber those standing ahead (`callAheadOf`, AFK-10768). Past the wait
 * it throws, naming each holder and its place in line, which `holder` keeps
 * for a while.
 */
async function budgetPlace(cellId: string, budget: number, holder: CopyHolder, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  joinLine(cellId, holder, 1, Date.now());
  let admitted = false;
  try {
    for (;;) {
      const { free, why } = await cellBudgetRoom(cellId, budget);
      const ahead = callAheadOf(cellId, holder, Date.now());
      if (free > ahead.need) {
        admitted = true;
        return;
      }
      const queued = ahead.places > 0 ? `. ${ahead.places} ${ahead.places === 1 ? "ask waits" : "asks wait"} ahead of this one` : "";
      if (Date.now() >= deadline) throw new Error(`${why}${queued}. ${placeWords(ahead.places)}.`);
      await new Promise((r) => setTimeout(r, Math.min(15_000, Math.max(deadline - Date.now(), 0))));
    }
  } finally {
    leaveLine(cellId, holder, admitted, Date.now());
  }
}

/**
 * The holder's pinned copies at `sha`. A deployed one a drain emptied, or
 * stuck past the bound, is taken down first rather than handed back, so the
 * call asking makes it afresh (AFK-13556).
 */
async function pinnedCopiesOf(product: Product, holder: CopyHolder, sha: string): Promise<ProductEnvironment[]> {
  const ours = async () => (await copiesOf(product.id)).filter((e) => e.holder === holder && e.sha === sha && !e.follows);
  const mine = await ours();
  const live = mine.find((e) => e.state === "deployed");
  return live && (await takeDownIfStuck(product, live, Date.now())) ? ours() : mine;
}

/**
 * Start a copy of `product` at `commit` for `holder`, and wait up to `waitMs`
 * for it to answer its health. The same holder asking for the same commit
 * again gets the copy it already has. A part of afk waits up to `roomWaitMs`
 * for room where there is none, a session up to `waitMs`, each in the cell's line (AFK-5080).
 */
export async function startCopy(
  product: Product,
  commit: string,
  holder: CopyHolder,
  opts: { waitMs?: number; roomWaitMs?: number } = {},
): Promise<PinnedCopy> {
  if (!isCopyHolder(holder)) throw new Error(`not a copy's holder: ${holder}`);
  refuseUnmanaged(product, "deploys a copy of it");
  // A call through afk-tool holds no longer than a shell call may (AFK-7504): called again, it carries on waiting.
  const waitMs = commandHold(opts.waitMs ?? 20 * 60_000);
  const roomWaitMs = commandHold(opts.roomWaitMs ?? 60 * 60_000);
  const d = await declaredEnvironment(product);
  if (!d?.spec) throw new Error(`${product.name} has no copy to give: ${d?.error ?? "it declares no environment (.afk/environment.yaml)"}`);
  const sha = await resolveSha(product, d.repo, commit);
  // A following copy is never handed back for a pinned one, even at the same commit.
  const mine = await pinnedCopiesOf(product, holder, sha);
  const held = mine.find((e) => e.state !== "failed");
  // A failed copy is ended as another starts, so one holder at one commit holds one place (AFK-6295); one taken down as stuck (AFK-4808) or emptied is told once, then forgotten.
  const failed = held ? [] : mine;
  const stuck = failed.flatMap((e) => (takenDownWhy(e) ? [{ row: e, why: takenDownWhy(e)! }] : []));
  for (const f of failed) await endCopy(product, f.name).catch((e) => log.warn("environments", `${product.slug} ${f.name} wasn't ended: ${(e as Error).message}`));
  const earlier = stuck.length > 0 ? { earlier: `afk took your last copy at ${sha.slice(0, 7)} (${stuck[0].row.name}) down, since ${stuck[0].why}` } : {};
  if (held) {
    await touchEnvironment(held.id);
    if (held.state === "deploying") await waitFor(pollDeployed(product.id, held.name), waitMs);
    return report(product, (await getEnvironment(product.id, held.name))!);
  }
  // Refused, it still tells why the last one went.
  const fresh = async (): Promise<PinnedCopy> => {
    const name = copyName(sha);
    return { ...(await deployClusterCopy(product, name, sha, holder, { waitMs, roomWaitMs })), ...earlier };
  };
  try {
    return await fresh();
  } catch (e) {
    if (earlier.earlier) throw new Error(`${earlier.earlier}. ${(e as Error).message}`);
    throw e;
  }
}

/**
 * A cluster copy deployed afresh as `name`: admitted to its cell (the
 * environments pool's room, or the cell's budget), its holder's driver token
 * written, and waited on up to `waitMs`.
 */
async function deployClusterCopy(
  product: Product,
  name: EnvironmentName,
  sha: string,
  holder: CopyHolder,
  opts: { waitMs: number; roomWaitMs: number; follows?: string },
): Promise<PinnedCopy> {
  const { waitMs, roomWaitMs } = opts;
  const requestedBy = `copy for ${holder}`;
  // The deploy is its own work, never a calling session's (AFK-7504): only the wait for it is the call's.
  const deploy = () => outsideCall(() => deployEnvironment(product, name, { sha, requestedBy, holder, ...(opts.follows ? { follows: opts.follows } : {}) }));
  if (!environmentsEnabled()) throw new Error("this instance of afk doesn't deploy environments");
  const place = await placeOfClientNow(product.clientId);
  if (place.kind === "none") throw new Error(`${product.name}'s environments run nowhere: ${place.why}`);
  const since = Date.now();
  let deployed: Awaited<ReturnType<typeof deployEnvironment>> | null = null;
  if (place.kind === "cell") {
    const cellId = place.cellId;
    // On a cell placed by Kubernetes the scheduler places a copy as it does a session (AFK-2518), once its disks fit the environments pool (AFK-4379); on admission the budget counts it.
    const { reportedHere } = await import("../cells/sessions");
    // A session waits for room within its call, in the cell's line (AFK-5080), a part of afk its turn.
    const roomWait = holder.startsWith("session:") ? waitMs : roomWaitMs;
    if (reportedHere(cellId)) {
      deployed = await withPoolRoom(cellId, product, name, holder, roomWait, deploy);
    } else {
      const budget = (await getCell(cellId))?.sessionBudget ?? 0;
      await budgetPlace(cellId, budget, holder, roomWait);
    }
  }
  const { done } = deployed ?? (await deploy());
  // Its holder signs in to it through its cell's gateway (AFK-3726): the token is written as it deploys.
  if (holder.startsWith("session:")) {
    const { driveCopy } = await import("../gateway/copy-driver");
    await driveCopy(product.id).catch((e) => log.warn("environments", `${product.slug} ${name}'s driver token: ${(e as Error).message}`));
  }
  // A wait the room took whole still gives the deploy 5 s, or the call's whole wait where that is shorter, as a test's hold is.
  await waitFor(done, Math.max(waitMs - (Date.now() - since), Math.min(5_000, waitMs)));
  return report(product, (await getEnvironment(product.id, name))!);
}

/** The branch on afk's remote a Do's following copy follows: always under its own ref, whatever prefix it was named with. */
export function followedBranch(ref: string, branch: string): string {
  return `s/${ref}/${branch.replace(/^s\/[^/]+\//, "")}`;
}

/** The commit at the head of a branch on afk's remote, or null where it isn't there. */
async function headOf(product: Product, branch: string): Promise<string | null> {
  const d = await declaredEnvironment(product);
  if (!d) return null;
  try {
    return (await exec("git", ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], { cwd: await gitDirOf(product, d.repo) })).stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Start or redeploy the Do's following copy (AFK-5508) at the head of its
 * branch, and wait up to `waitMs` for it. Its first call deploys a copy
 * afresh, admitted as any copy is; a later one at the head it already runs
 * waits on it, and one at a new head, or naming another branch, redeploys it
 * in place. A copy afk took down as stuck is ended and made afresh.
 */
export async function startFollowingCopy(
  product: Product,
  ref: string,
  branch: string,
  holder: `session:${string}`,
  opts: { waitMs?: number; roomWaitMs?: number } = {},
): Promise<PinnedCopy> {
  if (!isCopyHolder(holder)) throw new Error(`not a copy's holder: ${holder}`);
  refuseUnmanaged(product, "deploys a copy of it");
  // A call through afk-tool holds no longer than a shell call may (AFK-7504): called again, it carries on waiting.
  const waitMs = commandHold(opts.waitMs ?? 20 * 60_000);
  const roomWaitMs = commandHold(opts.roomWaitMs ?? 60 * 60_000);
  const d = await declaredEnvironment(product);
  if (!d?.spec) throw new Error(`${product.name} has no copy that follows a branch: ${d?.error ?? "it declares no environment (.afk/environment.yaml)"}`);
  const follows = followedBranch(ref, branch);
  const sha = await headOf(product, follows);
  if (!sha) throw new Error(`no branch ${follows} in ${d.repo.name} on afk's remote: push it there first (git push origin HEAD:${follows})`);
  const mine = (await copiesOf(product.id)).filter((e) => e.holder === holder && e.follows);
  // One per Do: any other is ended as this one is made or re-aimed.
  for (const extra of mine.slice(1)) await endCopy(product, extra.name).catch((e) => log.warn("environments", `${product.slug} ${extra.name} wasn't ended: ${(e as Error).message}`));
  let held: ProductEnvironment | undefined = mine[0];
  const stuck = held ? takenDownWhy(held) : null;
  if (held && stuck) {
    await endCopy(product, held.name);
    held = undefined;
  }
  const earlier = stuck ? { earlier: `afk took your last copy (${mine[0].name}) down, since ${stuck}` } : {};
  if (!held) {
    try {
      return { ...(await deployClusterCopy(product, copyName(sha), sha, holder, { waitMs, roomWaitMs, follows })), ...earlier };
    } catch (e) {
      if (earlier.earlier) throw new Error(`${earlier.earlier}. ${(e as Error).message}`);
      throw e;
    }
  }
  await touchEnvironment(held.id);
  const name = held.name as EnvironmentName;
  if (held.sha === sha && held.follows === follows && held.state === "deploying") {
    await waitFor(pollDeployed(product.id, name), waitMs);
  } else if (held.sha !== sha || held.follows !== follows || held.state !== "deployed") {
    // Redeployed in place: the copy already holds its room, and its driver token its host.
    const { done } = await deployEnvironment(product, name, { sha, requestedBy: `copy for ${holder}`, holder, follows });
    await waitFor(done, waitMs);
  }
  return report(product, (await getEnvironment(product.id, name))!);
}

/**
 * Every following copy whose branch has moved, redeployed at its new head
 * (AFK-5508). One still deploying is left to finish, and its next tick
 * redeploys it where the head moved meanwhile; one afk took down as stuck
 * waits for its Do's next call, which admits it afresh; one whose branch is
 * gone keeps what it runs. The redeploy is no use of the copy, so it keeps
 * nothing alive. The deploy runs on its environment's queue: this waits for
 * none of it.
 */
export async function followCopies(): Promise<number> {
  // A head whose deploy couldn't start is never tried again by the clock: the Do's next push or call is.
  const g = globalThis as unknown as { __afkFollowRefused?: Set<string> };
  const refused = (g.__afkFollowRefused ??= new Set<string>());
  let moved = 0;
  for (const product of await listProducts()) {
    const rows = (await copiesOf(product.id)).filter((e) => e.follows && e.state !== "deploying" && !takenDownWhy(e));
    for (const row of rows) {
      const head = await headOf(product, row.follows!);
      // A Do that rests loses its copy to the copies clock: it is never deployed again meanwhile.
      if (!head || head === row.sha || refused.has(`${row.id}@${head}`) || (await holderRests(row.holder))) continue;
      try {
        const { done } = await deployEnvironment(product, row.name as EnvironmentName, { sha: head, requestedBy: `copy for ${row.holder} following ${row.follows}`, holder: row.holder ?? undefined, follows: row.follows! });
        void done.catch((e) => log.warn("environments", `${product.slug} ${row.name} at ${head.slice(0, 7)}: ${(e as Error).message}`));
        log.info("environments", `${product.slug} ${row.name} follows ${row.follows} to ${head.slice(0, 7)}`);
        moved++;
      } catch (e) {
        refused.add(`${row.id}@${head}`);
        log.warn("environments", `${product.slug} ${row.name} couldn't follow ${row.follows}: ${(e as Error).message}`);
      }
    }
  }
  return moved;
}

/** The follow clock: every minute, a redeploy starts at each followed branch's new head, past any copy still deploying; the copy runs that head only once the redeploy ends. */
export const followClock: ClockSpec = {
  name: "following copies",
  everyMs: 60_000,
  first: 60_000,
  tick: () => followCopies().then(() => {}),
};

/** Settles once a cluster copy deployed by an earlier call is no longer deploying. */
async function pollDeployed(productId: string, name: string): Promise<void> {
  for (;;) {
    const row = await getEnvironment(productId, name as EnvironmentName);
    if (!row || row.state !== "deploying") return;
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/** Where a copy has got to, which counts as a use of it. */
export async function readCopy(product: Product, name: string): Promise<PinnedCopy | null> {
  if (!isCopy(name)) return null;
  const row = await getEnvironment(product.id, name as EnvironmentName);
  if (!row) return null;
  await touchEnvironment(row.id);
  return report(product, row);
}

/** End a copy now: its namespace and its row. Whether there was one. */
export async function endCopy(product: Product, name: string): Promise<boolean> {
  if (!isCopy(name)) throw new Error(`${name} is not a pinned copy`);
  const env = name as EnvironmentName;
  const row = await getEnvironment(product.id, env);
  if (!row) return false;
  // Its Mac agent, where its holder asked for one (AFK-1683), goes with it, and its VM with that.
  if (row.namespace) {
    const { closeEnvironmentAgents } = await import("../mac-service/env-agent");
    const n = await closeEnvironmentAgents(product, env).catch((e) => (log.warn("environments", `${product.slug} ${name}'s Mac agent wasn't stopped: ${(e as Error).message}`), 0));
    if (n > 0) log.info("environments", `${product.slug} ${name}'s Mac agent stopped`);
  }
  await removeEnvironmentNow(product, env);
  log.info("environments", `${product.slug} ${name} ended`);
  return true;
}

/* ---------- the clock ---------- */

/** Whether a copy's holder may still want it: a part always does, until the idle clock says otherwise. */
export async function holderLive(holder: string | null): Promise<boolean> {
  if (!holder) return false;
  if (holder.startsWith("part:")) return true;
  if (!holder.startsWith("session:")) return false;
  const id = holder.slice("session:".length);
  const s = await getSession(id).catch(() => null);
  if (!s) return false;
  if (JOB_PROFILE[s.job]?.family === "verify") return (await runningVerifications()).some((v) => v.sessionId === id);
  if (s.altitude === "todo") {
    const todo = await getTodo(s.attachId).catch(() => null);
    return !!todo && todo.state === "open" && !!todo.onActivityAt;
  }
  return s.status !== "ended";
}

/**
 * Whether a following copy's Do has stopped for more than a moment
 * (AFK-5508): its session has ended, and its todo waits on anything but its
 * own Verify or landing, which are short and often followed by a re-prove. A
 * rest, a park on a card, a role or a todo, and a plain park all count. A
 * holder that isn't a Do's session never rests by this reading. For a full
 * copy (`FULL_COPY_KEEPS`), a wait on one of the Do's own sandbox copies doesn't
 * count either, met or not, so the copies it holds outlast the gap until its
 * revive (AFK-10914); its pinned copies in the cell still end. For a Do's
 * ready full or kind copy (`READY_COPY_KEEPS`), a rest on the clock and a
 * wait on an answer to its own question don't count (AFK-11117), so a run
 * inside the copy outlasts them. A rest on the clock reads as `clock`.
 */
export async function holderRests(holder: string | null, keeps: ReadonlySet<string> = COPY_KEEPS): Promise<boolean> {
  if (!holder?.startsWith("session:")) return false;
  const s = await getSession(holder.slice("session:".length)).catch(() => null);
  if (!s || s.altitude !== "todo") return false;
  if (s.status !== "ended" && s.status !== "error") return false;
  const todo = await getTodo(s.attachId).catch(() => null);
  if (!todo) return false;
  return !keeps.has(restKind(todo));
}

/** What a parked Do's todo rests on, as the keeps name it: its wait's kind, `clock` for a rest on the clock, or nothing (AFK-11117). */
function restKind(todo: Pick<Todo, "waitOn" | "restAt">): string {
  if (todo.waitOn) return todo.waitOn.kind;
  return todo.restAt ? "clock" : "";
}

/** The waits a parked holder keeps its copies through: its Verify or landing, and for a full copy one of its own sandbox copies (AFK-10914). */
const COPY_KEEPS: ReadonlySet<string> = new Set(["verify", "landing"]);
export const FULL_COPY_KEEPS: ReadonlySet<string> = new Set([...COPY_KEEPS, "copy"]);
/**
 * The rests a Do keeps its ready full or kind copy through (AFK-11117): those
 * a proof in progress takes, a rest on the clock and an answer to its own
 * question (the sitting, a stored card, a role, the session that filed its
 * todo). Any other park, on other work, ends it as before.
 */
export const READY_COPY_KEEPS: ReadonlySet<string> = new Set([...FULL_COPY_KEEPS, "clock", "sitting", "card", "role", "origin"]);

/** Why a copy should end now, or null to keep it. */
export async function copyEnds(
  row: Pick<ProductEnvironment, "state" | "holder" | "touchedAt" | "updatedAt" | "namespace"> & Partial<Pick<ProductEnvironment, "follows" | "createdAt" | "startedAt" | "output">>,
  facts: { now: Date; holderLive: (h: string | null) => Promise<boolean>; holderRests?: (h: string | null) => Promise<boolean> },
): Promise<string | null> {
  if (!(await facts.holderLive(row.holder))) return `its holder ${row.holder ?? "(none)"} has ended`;
  const born = Date.parse(row.createdAt ?? row.startedAt ?? "");
  if (Number.isFinite(born) && facts.now.getTime() - born >= COPY_MAX_AGE_MS) return `it has run ${COPY_MAX_AGE_MS / 3_600_000} hours since its first deploy, the most a copy runs`;
  if (row.follows) return (await (facts.holderRests ?? holderRests)(row.holder)) ? `its holder ${row.holder} rests or is parked on something other than its Verify or landing` : null;
  if (row.state === "deploying") return null;
  // One taken down as stuck holds no place already, and keeps its row to the idle end so its holder's next call hears why (AFK-4808).
  if (row.state !== "deployed" && !takenDown({ state: row.state, output: row.output ?? null }) && facts.now.getTime() - Date.parse(row.updatedAt) >= COPY_FAILED_MS) return `it has sat failed for ${COPY_FAILED_MS / 60_000} minutes`;
  const used = Math.max(Date.parse(row.touchedAt ?? row.updatedAt), Date.parse(row.updatedAt));
  if (facts.now.getTime() - used >= COPY_IDLE_MS) return `nothing has used it for ${COPY_IDLE_MS / 60_000} minutes`;
  return null;
}

/** Every copy whose holder has ended or that sits idle, ended. */
export async function sweepCopies(now: Date = new Date()): Promise<number> {
  let ended = 0;
  for (const product of await listProducts()) {
    const rows = await copiesOf(product.id);
    if (rows.length === 0) continue;
    for (const row of rows) {
      const why = await copyEnds(row, { now, holderLive, holderRests });
      if (!why) continue;
      try {
        await endCopy(product, row.name);
        log.info("environments", `${product.slug} ${row.name} ended: ${why}`);
        ended++;
      } catch (e) {
        log.warn("environments", `${product.slug} ${row.name} wasn't ended: ${(e as Error).message}`);
      }
    }
  }
  return ended;
}

/** The copies' clock: every two minutes, so a copy is gone within minutes of its end. */
export const copiesClock: ClockSpec = {
  name: "pinned copies sweep",
  everyMs: 2 * 60_000,
  first: 60_000,
  tick: () => sweepCopies(),
};
