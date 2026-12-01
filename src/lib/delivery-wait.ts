import { getDeliveryTarget, lastDelivered } from "./store/bound/deliveries";
import { landedByRef } from "./store/bound/landings";
import { getTodo } from "./store/bound/products";
import type { Delivery } from "./domain/declared-tools";
import type { Product } from "./domain/products";
import type { DeliveryWaitSpec } from "./domain/todos";
import { run, tool } from "./delivery/exec";
import { placeCarries, reposTaken } from "./place-carries";
import { ANYONE, mayRead, placeOf, reachRefusal, type Caller } from "./reach";
import { bareOf, isAncestor } from "./delivery/verdicts";
import { MAIN_UNREAD, mainRefOf } from "./main-ref";

/**
 * A wait on a delivery (AFK-1650): a parked Do's (`wait_for`) or a todo's
 * nobody is on (`add_todo`/`update_todo`'s `wait`), met once the newest
 * delivered delivery to a target carries a commit of one of the product's
 * repos. Apart from the sweeps so that the tools can ask it too, refusing a
 * wait already met, as `verdict-wait.ts` is for verdicts. The words a card
 * shows are `deliveryWaitWords`, in `wait-kinds.ts`, which the browser reads.
 *
 * What a delivery carries is what the target records it runs, never a
 * verdict range: `placeCarries` (AFK-2012) reads it, as Releases and a
 * todo's journey do. A failed or superseded delivery is never read, and a
 * rollback to an older version stands the wait back up.
 */

export type DeliveryRead =
  /** The newest delivered delivery carries the commit. */
  | { state: "met"; delivery: Delivery }
  /** It doesn't yet: what the target last received, if anything. */
  | { state: "waiting"; delivery: Delivery | null }
  /** Nothing can meet it: the target or the repo is gone. */
  | { state: "unread"; why: string };

/** Where a delivery wait stands now. */
export async function readDeliveryWait(product: Product, wait: Pick<DeliveryWaitSpec, "target" | "repo" | "commit">): Promise<DeliveryRead> {
  const target = await getDeliveryTarget(product.id, wait.target);
  if (!target) return { state: "unread", why: `${product.name} has no delivery target ${wait.target}` };
  if (!product.repos.some((r) => r.name === wait.repo)) return { state: "unread", why: `${product.name} has no repo ${wait.repo}` };
  const delivery = await lastDelivered(product.id, target.name);
  if (!delivery) return { state: "waiting", delivery: null };
  return (await placeCarries(product, { by: "target", target }, wait.repo, wait.commit, delivery.version)) ? { state: "met", delivery } : { state: "waiting", delivery };
}

/**
 * The wait a tool would write, or why it is refused: a target that isn't
 * the product's, one that takes none of `repo`'s commits, a commit not on
 * `repo`'s main, a `by` that names no todo, or a wait already met. `by` is
 * optional, since a landing proposes the delivery (AFK-1925), and one naming
 * a closed todo is left off the wait.
 *
 * `waiter` is the ref of the todo that will wait, where the platform knows
 * it: the wait is stamped `own` where that todo's own landing landed this
 * very commit (AFK-2356), read here once rather than by every board.
 *
 * `caller` is who writes the wait: a `by` outside its reach is refused as
 * `read_todo` refuses it (AFK-1724), so no wait names, or tests for, a ref
 * the session couldn't read.
 */
export async function deliveryWaitFor(
  product: Product,
  input: { target: string; repo: string; commit: string; by?: string | null },
  waiter?: string,
  caller: Caller = ANYONE,
): Promise<DeliveryWaitSpec | string> {
  const target = await getDeliveryTarget(product.id, input.target);
  if (!target) return `${product.name} has no delivery target ${input.target} — list_deliveries names its targets`;
  if (!product.repos.some((r) => r.name === input.repo)) return `${product.name} has no repo ${input.repo}`;
  const taken = reposTaken(target);
  if (!taken.includes(input.repo)) return `${target.name} takes no commit of ${input.repo}: it runs ${taken.join(" and ")}`;
  const git = await bareOf(product, input.repo);
  const rev = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `${input.commit.toLowerCase()}^{commit}`], { cwd: git });
  const sha = rev.ok ? rev.stdout.trim() : "";
  const main = await mainRefOf(git);
  if (!main) return `${input.repo}: ${MAIN_UNREAD}`;
  if (!sha || !(await isAncestor(git, sha, main))) return `${input.commit} isn't a commit on ${input.repo}'s main`;
  let by: string | undefined;
  if (input.by) {
    const todo = await getTodo(input.by);
    if (!todo) return `no todo ${input.by} — \`by\` names the todo whose work delivers it, by its ref`;
    if (!(await mayRead(caller, await placeOf({ productId: todo.productId }), { what: `Read todo ${todo.ref}` }))) {
      return reachRefusal(`todo ${todo.ref}`);
    }
    // No carrier is needed (AFK-1925): a closed one carries nothing, so it isn't named.
    if (todo.state === "open") by = todo.ref;
  }
  const own = waiter ? await landedByRef(product.id, input.repo, waiter, sha) : false;
  const wait: DeliveryWaitSpec = { target: target.name, repo: input.repo, commit: sha, ...(by ? { by } : {}), ...(own ? { own: true as const } : {}) };
  const read = await readDeliveryWait(product, wait);
  if (read.state === "unread") return read.why;
  if (read.state === "met") {
    return `${target.name} already carries ${input.repo} ${sha.slice(0, 7)}: its delivery of ${read.delivery.version.slice(0, 7)} finished ${read.delivery.finishedAt ?? "already"} — carry on now`;
  }
  return wait;
}
