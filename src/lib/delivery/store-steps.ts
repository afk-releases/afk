import { run, tool } from "./exec";

/**
 * The store's contracting steps, read by git (AFK-2024's marks): one
 * decider for afk's own prepare of a hub's release (AFK-9441) and for a hub
 * delivery's `store` lines (AFK-2607).
 */

/** Where the store's steps live in afk's tree (`src/lib/store/pg-migrations/README.md`). */
export const STORE_STEPS = "src/lib/store/pg-migrations";

/** A step's AFK-2024 mark, `-- contracts: <oldest step's version> <why>`: the version every place must run first. */
const CONTRACTS_MARK = /^--\s*contracts:\s*(\d+)\s/m;
/** The mark's why, the rest of its line. */
const MARK_WHY = /^--\s*contracts:\s*\d+[ \t]+(.*)$/m;

/**
 * A marked step whose named step some release lacks: `step` its file's
 * base name without `.sql`, `oldest` the version it names, or "unread"
 * where git refused the read, and `why` the mark's own words.
 */
export interface UnmetStep {
  /** The step's path in afk's tree, or what git refused to read. */
  file: string;
  step: string;
  oldest: string;
  why: string;
}

const stepName = (file: string) => file.slice(STORE_STEPS.length + 1).replace(/\.sql$/, "");

/**
 * The store steps marked `-- contracts:` that afk at `sha` adds past `base`
 * whose named step the afk at some `runs` lacks (AFK-9441): a step of the
 * legacy list, numbered below a file's 14-digit version, every release has;
 * a file's, only the releases whose tree holds it. Each place is a standby
 * of the store during an install and its rollback after (Verification
 * standard rule 2.3), so a build carrying such a step waits for a person's
 * read. Read by git, and failing closed: a read git refuses counts the
 * build's every marked step as unmet.
 */
export async function contractingSteps(git: string, base: string, sha: string, runs: string[]): Promise<UnmetStep[]> {
  const added = await run(tool("git"), ["diff", "--name-only", "--diff-filter=A", "--no-renames", base, sha, "--", STORE_STEPS], { cwd: git });
  if (!added.ok) return [{ file: `${STORE_STEPS} past ${base.slice(0, 7)}`, step: `the steps past ${base.slice(0, 7)}`, oldest: "unread", why: "" }];
  const out: UnmetStep[] = [];
  for (const file of added.stdout.split("\n").filter((f) => f.endsWith(".sql"))) {
    const text = await run(tool("git"), ["show", `${sha}:${file}`], { cwd: git });
    const oldest = text.ok ? CONTRACTS_MARK.exec(text.stdout)?.[1] : "unread";
    if (!oldest) continue;
    if (oldest !== "unread" && oldest.length < 14) continue;
    for (const at of runs) {
      const held = oldest === "unread" ? null : await run(tool("git"), ["ls-tree", "--name-only", at, `${STORE_STEPS}/`], { cwd: git });
      if (!held?.ok || !held.stdout.split("\n").some((f) => f.startsWith(`${STORE_STEPS}/${oldest}_`))) {
        out.push({ file, step: stepName(file), oldest, why: (text.ok && MARK_WHY.exec(text.stdout)?.[1]?.trim()) || "" });
        break;
      }
    }
  }
  return out;
}

/**
 * Where a hub's store stands against a release (AFK-2607), read by git in
 * afk's repo: `to`, the afk commit the delivered release runs; `from`, the
 * one the hub runs now; `ran`, every afk commit the hub's record says it
 * ran, which the store has run the steps of.
 */
export interface StoreSteps {
  to: string;
  from: string | null;
  ran: number;
  /** Steps the store has run, from any release the hub ran, that `to` lacks and whose named step `to` lacks too: it breaks until it moves forward. Null where git couldn't read them. */
  after: UnmetStep[] | null;
  /** Steps `to` adds past `from` whose named step `from` lacks: `from`'s pods break for the length of the roll. */
  roll: UnmetStep[];
}

/**
 * The store's steps against the afk commit `to` (AFK-2607). Steps are only
 * ever added, never renamed or dropped (the README), so the steps a store
 * has run are those of the release heads among `ran` that no other one of
 * them descends from (`git merge-base --independent`): on a hub that only
 * moved along main, one. Each head's steps that `to` lacks are read as
 * `contractingSteps` reads a build's, against `to` alone.
 */
export async function storeSteps(git: string, to: string, from: string | null, ran: string[]): Promise<StoreSteps> {
  const heads = [...new Set([...ran, ...(from ? [from] : [])])].filter((r) => r !== to);
  const roll = from && from !== to ? await contractingSteps(git, from, to, [from]) : [];
  const base = { to, from, ran: new Set([...heads, ...(from ? [from] : [])]).size, roll };
  if (heads.length === 0) return { ...base, after: [] };
  const independent = await run(tool("git"), ["merge-base", "--independent", ...heads], { cwd: git });
  if (!independent.ok) return { ...base, after: null };
  const after: UnmetStep[] = [];
  for (const head of independent.stdout.split("\n").filter(Boolean)) {
    for (const s of await contractingSteps(git, to, head, [to])) if (!after.some((a) => a.step === s.step)) after.push(s);
  }
  return { ...base, after };
}
