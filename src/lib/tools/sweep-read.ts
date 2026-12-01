import { z } from "zod";
import type { RoleJob } from "../domain/jobs";
import type { Product } from "../domain/products";
import { defTool, type HarnessTool } from "../harness-tool";
import { getProduct } from "../store/bound/products";
import { moveSweepMark, sweepClosed, sweepDocs, sweepLandings, sweepLifts, sweepMark } from "../store/bound/sweep-reads";
import type { SweepClosedRow, SweepDocRow, SweepLandingRow, SweepLiftRow } from "../store/sweep-reads";
import { ANSWER_CHARS, HUB_TARGET, SENTENCES_PER_ITEM, sweepAnswer, type SweepWorld } from "../sweep-read";
import { DIFF_PATHSPECS, diffNames, NAME_MIN, oneSided } from "../sweep-names";
import type { TargetCarries } from "../versions-read";
import { WINDOW_TIME, windowIso } from "./window-instant";

/**
 * `read_sweep` (AFK-10938): what the tech lead's sweep works through since
 * a bound, in one read (`sweep-read.ts`), for the tech lead with its role on
 * and the codebase pass, and the ops manager with its role on (AFK-11124;
 * `harness-mcp.ts`), and no other seat. It records the mark it read to, one
 * for each role, so that role's next read starts there.
 */

export interface SweepToolDeps {
  product(id: string): Promise<Product | null>;
  landings(productId: string, since: string, until: string): Promise<SweepLandingRow[]>;
  /** The diff's one-sided names, or why they can't be read. */
  names(product: Product, landing: SweepLandingRow): Promise<string[] | { unread: string }>;
  hub(productId: string, now: Date): Promise<{ since: string; deliveries: TargetCarries[] } | null>;
  closed(productId: string, since: string, until: string): Promise<SweepClosedRow[]>;
  lifts(productId: string, since: string, until: string): Promise<SweepLiftRow[]>;
  docs(productId: string): Promise<SweepDocRow[]>;
  /** A role's mark on the product, each role that sweeps keeping its own. */
  mark(role: RoleJob, productId: string): Promise<string | null>;
  moveMark(role: RoleJob, productId: string, at: string): Promise<boolean>;
  now(): Date;
}

/** A landing's names, read in the repo's bare copy from the main it was checked on to the commit it landed. */
async function namesOf(product: Product, l: SweepLandingRow): Promise<string[] | { unread: string }> {
  if (!l.base) return { unread: "its landing kept no main it was checked on" };
  const { bareOf } = await import("../delivery/verdicts");
  const { run, tool } = await import("../delivery/exec");
  try {
    const git = await bareOf(product, l.repoName);
    const r = await run(tool("git"), ["diff", "--no-color", "--no-ext-diff", "-U0", l.base, l.landedSha, "--", ...DIFF_PATHSPECS], { cwd: git, timeout: 60_000 });
    if (!r.ok) return { unread: `git diff failed: ${r.out.slice(-200).trim()}` };
    return oneSided(diffNames(r.stdout));
  } catch (e) {
    return { unread: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200) };
  }
}

const LIVE: SweepToolDeps = {
  product: getProduct,
  landings: sweepLandings,
  names: namesOf,
  hub: async (productId, now) => (await import("../versions-read")).targetCarries(productId, HUB_TARGET, now),
  closed: sweepClosed,
  lifts: sweepLifts,
  docs: sweepDocs,
  mark: sweepMark,
  moveMark: moveSweepMark,
  now: () => new Date(),
};

export const READ_SWEEP_DESCRIPTION = `Read what a sweep of your product's documents works through since a bound, in one call; it edits nothing. \`since\` is a time (${WINDOW_TIME}); without it the read starts from your role's mark on the product, where your role's last read reached (each role keeps its own, so another role's read never moves yours), and with no mark yet name one, such as where your last sweep stopped. It lists, oldest first: each landing after the bound (ref, repo, landed sha, when, its changed paths, the names its diff adds or removes: top-level or exported declarations, SQL tables and columns, YAML keys, Terraform blocks, of ${NAME_MIN} characters or more, on one side of the diff alone), with each sentence of the product's documents, tree and role documents alike, that names its ref, a changed file's name (or a path ending a changed path), or one of those names; each \`hub\` delivery with the refs it carries since the \`hub\` delivery before it, and each sentence that ties something to a \`hub\` delivery and names one of them (the clauses that delivery has made true); each todo closed, with its outcome; and each delivery, to any target, that lifted a live check's wait, with the checks it lifted, each marked \`parked\` (a Do's own wait, which revives it) or \`todo\` (a wait a todo nobody is on holds, which wakes nobody). Each sentence names the document it is in by id, \`documents\` gives each such document's title and version, and \`names\` says what in the sentence matched. An item lists at most ${SENTENCES_PER_ITEM} sentences and says how many more: call with its \`ref\` to list them all. The answer holds at most ${ANSWER_CHARS.toLocaleString("en-GB")} characters, stopping at a whole moment, and \`cut\` then says where and how to read on. The mark moves to what the read reached only where the read started at or before it (or no mark was kept); a later bound, or a \`ref\`, reads without moving it, so a question's narrow read never moves your role's bound.`;

/** The tool for one role's read: the tech lead's, whose mark the codebase pass, its own session, reads and moves too, or the ops manager's. */
export function sweepTools(productId: string, deps: SweepToolDeps = LIVE, role: RoleJob = "tech_lead"): HarnessTool[] {
  return [
    defTool(
      "read_sweep",
      READ_SWEEP_DESCRIPTION,
      {
        since: z.string().min(1).max(40).optional().describe(`Read what came after this time (${WINDOW_TIME}); your role's mark unless named`),
        ref: z.string().min(1).max(40).optional().describe("Only the landings with this ref, and the `hub` deliveries carrying it, every sentence listed; the mark stays"),
      },
      async ({ since, ref }) => readSweep(productId, { since: since ?? null, ref: ref ?? null, role }, deps),
    ),
  ];
}

type Ask = { since: string | null; ref: string | null; role?: RoleJob };

/** One read's context: the product, what was asked, the role's mark as it stood, and what it reads through. */
interface Read {
  product: Product;
  ask: Ask;
  mark: string | null;
  deps: SweepToolDeps;
}

/** Where the read starts: `since`, else the role's mark, after which it reads. */
function boundOf({ product, ask, mark }: Read, to: string): string {
  const from = ask.since ? windowIso(ask.since, "since") : mark;
  if (!from) throw new Error(`read_sweep: ${product.name} has no mark yet, so name \`since\`, such as where your last sweep stopped`);
  if (from >= to) throw new Error(`read_sweep: since, ${from}, is not before now, ${to}`);
  return from;
}

/** What the read takes from the store and git, between `from` and `now`. */
async function worldOf({ product, ask, deps }: Read, from: string, now: Date): Promise<SweepWorld> {
  const to = now.toISOString();
  const [landings, hub, closed, lifts, docs] = await Promise.all([
    deps.landings(product.id, from, to),
    deps.hub(product.id, now),
    deps.closed(product.id, from, to),
    deps.lifts(product.id, from, to),
    deps.docs(product.id),
  ]);
  // One landing's diff at a time, so a long stretch forks one git, not one a landing.
  const named: SweepWorld["landings"] = [];
  for (const l of ask.ref ? landings.filter((x) => x.ref === ask.ref) : landings) named.push({ ...l, names: await deps.names(product, l) });
  const inWindow = (hub?.deliveries ?? []).filter((d) => d.deliveredAt > from && d.deliveredAt <= to);
  return { product: product.name, from, to, landings: named, hub: inWindow.reverse(), hubFrom: hub?.since ?? from, closed, lifts, docs, ref: ask.ref };
}

/** What becomes of the role's mark: moved to what the read reached only where it started at or before it, or none was kept. */
async function markAfter({ product, ask, mark, deps }: Read, from: string, to: string): Promise<string> {
  if (ask.ref) return mark ? `left at ${mark}: a read of one ref never moves it` : "none kept: a read of one ref never records one";
  if (mark !== null && from > mark) return `left at ${mark}: this read started after it, so it is no sweep's read`;
  return (await deps.moveMark(ask.role ?? "tech_lead", product.id, to)) ? `moved to ${to}` : `left at ${mark}, already at or past ${to}`;
}

/** The read, the mark moved where it should be, as the answer's JSON. */
export async function readSweep(productId: string, ask: Ask, deps: SweepToolDeps = LIVE): Promise<string> {
  const product = await deps.product(productId);
  if (!product) throw new Error("read_sweep: this session's product is gone");
  const read: Read = { product, ask, mark: await deps.mark(ask.role ?? "tech_lead", productId), deps };
  const now = deps.now();
  const from = boundOf(read, now.toISOString());
  const answer = await sweepAnswer(await worldOf(read, from, now));
  answer.mark = await markAfter(read, from, answer.to);
  return JSON.stringify(answer);
}
