import { voteOnGate, type GateVerdict } from "./approvals";
import { clickOpGateKey, isClickOp } from "./click-op";
import type { Actor } from "./domain/jobs";
import type { Todo } from "./domain/todos";
import type { ClickOp } from "./domain/click-ops";
import { approveClickOp, getTodo } from "./store/bound/products";
import { approvedPlatform, boundHash, planWorldFor, platformOf } from "./click-op-declared";
import { DECLARED_OFF } from "./click-ops-switch";
import type { ClickOpPlatform } from "./click-op-platforms";

/**
 * A person's Approve on a click op (AFK-10219, decision 29 of the click ops
 * plan, the Security standard's *Click ops*). Only its route calls it, and
 * the route refuses anything but a person's press on the board's own
 * origin first (`notAPersonRefusal`).
 *
 * It approves only the click op as the store holds it when the press
 * arrives: `hash` is the one the person's pane drew, and a click op whose
 * effect, hosts, steps or check moved since is refused, never approved. The
 * vote is a gate's (ADR 0079), in the group the click op names, at its
 * product: refused to anyone outside that group, recorded in the audit
 * trail, and counted against the approvals that group needs there. Once the
 * gate has them, the click op records who approved it and when. Until a
 * driver exists (part 2) that is all Approve does: nothing starts.
 *
 * For a click op in afk's browser, `hash` is the bound hash, which covers
 * its platform as the pane drew it (`boundHash`): a declaration a product or
 * its client made (AFK-11816), or a built-in (AFK-12280). The approval keeps
 * the platform's digest, so a driver starts only while it still reads so.
 * While declared platforms are off, a click op on one is refused.
 */

export type ClickOpApproved =
  | { ok: true; todo: Todo }
  | { ok: true; waiting: Extract<GateVerdict, { kind: "waiting" }>["state"] }
  | { ok: false; status: 403 | 404 | 409; error: string };

/** The world the route acts in, which a test scripts. */
export interface ApproveWorld {
  now: () => Date;
}

const realWorld: ApproveWorld = { now: () => new Date() };

/** Audit's Approve line (row P9): a declared platform's names who declared it; a built-in's reads as it always has. */
export function approveWhat(todo: Pick<Todo, "ref" | "title"> & { clickOp: Pick<ClickOp, "account" | "platform"> }, platform: ClickOpPlatform | null): string {
  const line = `the click op on ${todo.ref}, ${JSON.stringify(todo.title)}, acting as ${todo.clickOp.account} on ${todo.clickOp.platform}`;
  return platform?.declared ? `${line}, a platform ${platform.declared.name} declared` : line;
}

/** What an Approve sent with `hash` binds, or why it is refused: declared platforms off, or the click op changed since the pane drew it. */
async function bindingFor(todo: Todo & { clickOp: ClickOp }, hash: string): Promise<{ platform: ClickOpPlatform | null; bound: string } | { status: 409; error: string }> {
  const binding = await bindingOf(todo);
  if ("refused" in binding) return { status: 409, error: binding.refused };
  return binding.bound === hash ? binding : { status: 409, error: `${todo.ref} changed since you read it: read it again, and approve what it says now` };
}

/** The platform a click op names and the hash its Approve binds (AFK-11816), or the refusal while declared platforms are off for a declared one. */
async function bindingOf(todo: Todo & { clickOp: ClickOp }): Promise<{ platform: ClickOpPlatform | null; bound: string } | { refused: string }> {
  const world = await planWorldFor(todo.productId);
  const platform = platformOf(todo.clickOp, world);
  if (platform?.declared && !world.declaredOn) return { refused: DECLARED_OFF };
  return { platform, bound: boundHash(todo.clickOp, platform) };
}

export async function approveClickOpAsPerson(ref: string, hash: string, person: Actor | null, clock: ApproveWorld = realWorld): Promise<ClickOpApproved> {
  const todo = await getTodo(ref);
  if (!todo) return { ok: false, status: 404, error: `no todo ${ref}` };
  if (!isClickOp(todo) || todo.state !== "open") return { ok: false, status: 409, error: `${todo.ref} is not an open click op` };
  const clickOp = todo.clickOp;
  if (clickOp.approved) return { ok: false, status: 409, error: `${todo.ref} was already approved, by ${clickOp.approved.by.name}` };
  const binding = await bindingFor(todo as Todo & { clickOp: ClickOp }, hash);
  if ("error" in binding) return { ok: false, ...binding };
  const { platform, bound } = binding;
  const verdict = await voteOnGate(
    {
      key: clickOpGateKey({ id: todo.id, clickOp: { hash: bound } }),
      group: clickOp.approvers,
      scope: { kind: "product", id: todo.productId },
      what: approveWhat({ ...todo, clickOp }, platform),
      on: todo.ref,
    },
    person,
    "approve",
  );
  if (verdict.kind === "refused") return { ok: false, status: 403, error: verdict.reason };
  if (verdict.kind === "declined") return { ok: false, status: 409, error: `${todo.ref} was declined` };
  if (verdict.kind === "waiting") return { ok: true, waiting: verdict.state };
  const by = person ?? verdict.state.approvals[verdict.state.approvals.length - 1]?.person ?? null;
  if (!by) return { ok: false, status: 403, error: "Sign in to approve it." };
  const approved = await approveClickOp(todo.id, clickOp.hash, { at: clock.now().toISOString(), by: { id: by.id, name: by.name }, ...approvedPlatform(clickOp, platform) });
  if (!approved) return { ok: false, status: 409, error: `${todo.ref} changed or closed while you approved it: read it again` };
  return { ok: true, todo: approved };
}
