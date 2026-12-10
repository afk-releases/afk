/**
 * A proof's steps on a fixture product's egress list (AFK-13476, on the
 * Security lead's AFK-13486 and the ops manager's AFK-13487): on staging's
 * fixture board they add an entry afk's own product already lists, exactly
 * as `copy_for_replay` sealed it on the hub, with no credential, and remove
 * only an entry the steps added. The entry is written at once, since the
 * hub's seal stands for the Guardrail approver's look a person's addition
 * waits for, and it names the session that added it. Steps carrying their
 * session's ref press this route as Proof session (`PROOF_SESSION_NAMED`),
 * so the proxy hands on that ref from the hub's lease; steps without one
 * are refused, as is any board whose store holds no fixture seed's stamp.
 */
import { NextResponse } from "next/server";
import type { AllowListSpec } from "./domain/delivery-chains";
import { allowListSpecSchema, normalHost, specOf } from "./gateway/allow-list";
import { unsealedEgressRefusal } from "./gateway/environment-driver";
import { pressedByFrom } from "./proof-session";
import { personFrom, STEPS_DRIVER } from "./sign-in";
import { getSetting } from "./store/bound/settings";
import { SEED_STAMP_KEY } from "./hub-seed-keep";
import { getEgressEntry, putOwnEgressEntry, removeOwnEgressEntry } from "./store/bound/egress";
import { log } from "./log";
import { WHY_MAX, tooLongWords } from "./typed-bounds";

/** What an entry the steps add is marked as added by, before the session's ref. */
export const STEPS_EGRESS_BY = "a proof's steps";

/** What a sealed addition asks: the entry, why, and its seal. */
type StepsAdd = { host: string; port: number; spec: AllowListSpec; why: string; seal: unknown };

/** The steps' answer to an egress write, or null where the caller is no proof's steps and the route answers as before. */
export async function stepsEgress(req: Request, productId: string, body: Record<string, unknown>): Promise<NextResponse | null> {
  const ref = pressedByFrom(req);
  if (!ref) return personFrom(req)?.startsWith(STEPS_DRIVER) ? refuse("a proof's steps write an egress entry only with their session's ref, which this token doesn't carry") : null;
  if (!await getSetting(SEED_STAMP_KEY)) return refuse("a proof's steps write an egress entry only on a fixture board, and this board's store holds no fixture seed's stamp");
  const host = typeof body.host === "string" ? normalHost(body.host) : "";
  const port = typeof body.port === "number" ? body.port : 443;
  if (body.action === "remove") return await removeBySteps(productId, host, port, ref);
  if (body.action !== "add") return refuse("a proof's steps add a sealed egress entry, or remove one they added, and nothing else on this list");
  return await addBySteps(productId, { host, port }, body, ref);
}

/** A sealed addition, written at once and marked with the session that asked. */
async function addBySteps(productId: string, { host, port }: { host: string; port: number }, body: Record<string, unknown>, ref: string): Promise<NextResponse> {
  const parsed = allowListSpecSchema.safeParse(body.entry);
  if (!parsed.success) return refuse("the entry is not one: mode, and rules only where inspected", 400);
  const why = typeof body.why === "string" ? body.why.trim() : "";
  const add: StepsAdd = { host, port, spec: specOf(parsed.data as AllowListSpec), why, seal: body.seal };
  const unsealed = unsealedEgressRefusal(add);
  if (unsealed) return refuse(unsealed);
  const long = tooLongWords(add.why.length, WHY_MAX);
  if (long) return refuse(long, 400);
  const by = `${STEPS_EGRESS_BY} · ${ref}`;
  // Written only where no entry stands or the steps' own does, in one statement: a person's entry is never overwritten.
  if (!await putOwnEgressEntry(productId, { ...add, addedBy: by }, STEPS_EGRESS_BY)) return refuse(`${add.host}:${add.port} is a person's entry on this list, which a proof's steps never change`);
  log.info("steps-egress", `${by} added ${add.host}:${add.port} to product ${productId}'s egress list, under the hub's seal`);
  return NextResponse.json({ ok: true, added: { host: add.host, port: add.port, by } });
}

/** A removal of an entry the steps added; any other entry stays a person's. */
async function removeBySteps(productId: string, host: string, port: number, ref: string): Promise<NextResponse> {
  const current = await getEgressEntry(productId, host, port);
  if (!current) return refuse(`no ${host}:${port} on this product's egress list`, 404);
  // Removed only where the steps added it, in the delete itself, so a person's entry put back in between stays.
  if (!current.addedBy.startsWith(STEPS_EGRESS_BY) || !await removeOwnEgressEntry(productId, host, port, STEPS_EGRESS_BY)) return refuse(`${host}:${port} was added by ${current.addedBy}, so it is a person's to remove, never a proof's steps'`);
  log.info("steps-egress", `${STEPS_EGRESS_BY} · ${ref} removed ${host}:${port} from product ${productId}'s egress list, which ${current.addedBy} added`);
  return NextResponse.json({ ok: true, removed: { host, port } });
}

const refuse = (error: string, status = 403) => NextResponse.json({ error }, { status });
