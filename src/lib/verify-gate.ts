import { createHash } from "node:crypto";
import { verificationsOf } from "./store/bound/verifications";
import { passesOn } from "./store/bound/verify-passes";
import { run, tool } from "./delivery/exec";
import { bareOf } from "./delivery/verdicts";
import type { Product } from "./domain/products";
import type { Todo } from "./domain/todos";
import { passHolds, type VerifyPass } from "./store/verify-passes";
import { lastRoundWords } from "./verify-rounds";
import { MAIN_UNREAD, mainRefOf } from "./main-ref";

/** The gate's match, which the ask reads too (AFK-2558): it is stated once, beside the gate's read of the store. */
export { passHolds };

/**
 * The Verify gate (AFK-1746, AFK-2006): whether a Do's branch carries a
 * change its Verify passed. A pass follows the change, not the commit: it is
 * recorded on the patch-id of the branch's diff from where it leaves main
 * (`git patch-id --verbatim`), so a rebase that leaves the diff as it was
 * keeps it, and any other change to the diff needs a new round. Verbatim,
 * not `--stable`, which ignores whitespace (AFK-2103): whitespace is meaning
 * in shell, YAML and Python, so `rm -rf "$W"/tmp` and `rm -rf "$W" /tmp`
 * must not share a pass. Both ignore line numbers, which a rebase moves. A
 * pass on the very head the branch is at holds too, so a pass recorded on
 * a `--stable` id before that still lets its own commit through. A pass
 * holds only for the commit messages its Verify read as well (AFK-2716),
 * recorded as the sha256 of them in order, since the Verify judges them
 * (AFK-2229): a rebase keeps them, and a reword needs a new round.
 *
 * Guardrail code, listed in `.afk/guardrails.yaml` with the store read it
 * makes (`store/verify-passes.ts`), so a change that loosened the match waits
 * for an approver. The lander reads it for every landing a Do asks for
 * (`requestLanding`); a round's record and rules are `verify.ts`'s. Main is
 * the bare repo's HEAD, as the lander reads it, never a name written here.
 */

/** A Do's branch, as the lander reads it: its head on afk's remote. */
export async function branchHead(product: Product, repo: string, ref: string, branch: string): Promise<{ git: string; head: string } | string> {
  const r = product.repos.find((x) => x.name === repo);
  if (!r) return `${product.name} has no repo ${repo}`;
  const git = await bareOf(product, repo);
  const rev = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `refs/heads/s/${ref}/${branch}^{commit}`], { cwd: git });
  const head = rev.stdout.trim();
  if (!rev.ok || !head) return `there is no branch s/${ref}/${branch} on ${repo} at afk's remote: push it first (git push origin HEAD:s/${ref}/${branch})`;
  return { git, head };
}

/**
 * The change a head carries: where it leaves main, the patch-id of its whole
 * diff from there, and the sha256 of its commits' messages from there, oldest
 * first, each raw and ended by a NUL so no boundary between two can move
 * unseen (AFK-2716). A head with nothing against main has none.
 */
export async function changeOf(git: string, head: string): Promise<{ base: string; patchId: string; messagesId: string } | string> {
  const main = await mainRefOf(git);
  if (!main) return MAIN_UNREAD;
  const mb = await run(tool("git"), ["merge-base", main, head], { cwd: git });
  const base = mb.stdout.trim();
  if (!mb.ok || !base) return `${head.slice(0, 7)} shares no history with main`;
  const diff = await run(tool("git"), ["diff", "--binary", base, head], { cwd: git, timeout: 60_000 });
  if (!diff.ok) return `the diff from main to ${head.slice(0, 7)} could not be read: ${diff.out.trim().slice(0, 500)}`;
  if (!diff.stdout.trim()) return `${head.slice(0, 7)} changes nothing against main`;
  const pid = await run(tool("git"), ["patch-id", "--verbatim"], { cwd: git, input: diff.stdout });
  const patchId = pid.stdout.trim().split(/\s+/)[0];
  if (!pid.ok || !patchId) return `the patch-id of ${head.slice(0, 7)}'s change could not be read`;
  const log = await run(tool("git"), ["log", "--reverse", "--format=%B%x00", `${base}..${head}`], { cwd: git, timeout: 60_000 });
  if (!log.ok) return `the commit messages from main to ${head.slice(0, 7)} could not be read: ${log.out.trim().slice(0, 500)}`;
  return { base, patchId, messagesId: createHash("sha256").update(log.stdout).digest("hex") };
}

/**
 * The pass `land` lets a Do's branch through on, or why it refuses: no pass
 * on this change. `ref` is the todo's, the Do's push namespace.
 */
export async function verifyPassFor(product: Product, todo: Pick<Todo, "id" | "ref">, repo: string, branch: string): Promise<{ pass: VerifyPass; head: string } | string> {
  const at = await branchHead(product, repo, todo.ref, branch);
  if (typeof at === "string") return at;
  const change = await changeOf(at.git, at.head);
  if (typeof change === "string") return change;
  const passes = await passesOn(todo.id, repo);
  const pass = passes.find(passHolds({ patchId: change.patchId, messagesId: change.messagesId, head: at.head }));
  if (pass) return { pass: { id: pass.id, round: pass.round, headSha: pass.headSha }, head: at.head };
  // Only the messages kept it from holding: the same match, given the messages that pass read, would hold.
  const reworded = passes.find((p) => p.messagesId !== null && passHolds({ patchId: change.patchId, messagesId: p.messagesId, head: at.head })(p));
  if (reworded)
    return `${todo.ref}'s change on ${repo} (s/${todo.ref}/${branch} at ${at.head.slice(0, 7)}) has no Verify pass: its commit messages changed since round ${reworded.round} passed it (${reworded.headSha.slice(0, 7)}), and a Verify judges them too, so its pass holds only for the messages it read (AFK-2716). Ask for a Verify again: wait_for({ verify: { repo: "${repo}", branch: "${branch}", proof } }).`;
  const rounds = (await verificationsOf(todo.id)).filter((v) => v.repoName === repo);
  const where = lastRoundWords(rounds, { name: "Verify", subject: "the branch", passedOn: (p) => ` on a different change (${p.headSha.slice(0, 7)})` });
  return `${todo.ref}'s change on ${repo} (s/${todo.ref}/${branch} at ${at.head.slice(0, 7)}) has no Verify pass: ${where}. A Do's change lands only once its Verify passes it (AFK-1746): push, then wait_for({ verify: { repo: "${repo}", branch: "${branch}", proof } }).`;
}
