import { NextResponse } from "next/server";
import { keptReleaseEvidence } from "@/lib/release-evidence";
import { hubReleaseSummary, installRelease, preparedRelease, pressUnderWay, releaseProduct, releaseTarget } from "@/lib/release-train";
import { evidenceGates } from "@/lib/releases-gates";
import { isUnreadMove, keptChainsAndTargets, keptStepWaits, type Unread } from "@/lib/releases-read";
import { onHub } from "@/lib/hub";
import { readRoute } from "@/lib/read-memo";
import { actorFrom } from "@/lib/actor";
import { countLine, gateState, voteOnGate } from "@/lib/approvals";
import type { Product } from "@/lib/domain/products";
import type { EvidenceItem } from "@/lib/domain/declared-tools";
import type { InstallWaits, PreparedOnHub, PreparedStaging } from "@/lib/domain/releases";
import { stagingStepLine } from "@/lib/staging-words";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

/** Install now's gate on a hub (AFK-638): All clients' Production approvers, for the exact release it would promote. */
function hubInstallGate(sha: string) {
  return { key: `release:${sha}`, group: "production" as const, scope: { kind: "all" as const }, what: `installing afk ${sha}`, on: null };
}

/**
 * afk's own version on a hub (AFK-638): where it is against the newest
 * release its cell built, and whether one is preparing, installing or
 * failed. The chrome reads the same summary off `/api/status`; this is the
 * direct answer, with Install now's approvals so far (AFK-1041). Only a hub
 * installs afk (AFK-2282): off one there is no release, and Install now
 * refuses.
 */
// Without `memo` (rule 2.16): the answer stands on the train's state in this process's memory, and no
// memo's vector sees it move. The slow half, the evidence, is kept by the range it reads instead
// (AFK-2109), and the summary's commits, who waits and the proof are kept by what they read
// (AFK-3924), so a warm look runs no git.
export const GET = readRoute(async () => {
  if (!onHub()) return NextResponse.json({ release: null, gate: null, evidence: null });
  // Built in its cell, promoted by its hub delivery. The product is read once a look (rule 2.18).
  const product = await releaseProduct();
  const release = await hubReleaseSummary(product);
  const prepared = release?.hub?.prepared;
  const gate = prepared?.state === "evaluated" ? hubInstallGate(prepared.sha) : null;
  return NextResponse.json({
    release,
    gate: gate ? await gateState(gate.key, gate.group, gate.scope) : null,
    ...(await waitsOf(product, prepared)),
    evidence: release?.commits.length ? await evidenceOf(release.hub?.built?.sha ?? null, product) : null,
  });
});

/**
 * What a hub's Install now waits on (AFK-4353): the prepared delivery's
 * unmet chain-step lines, as Releases keeps the judgement, so the pop-out
 * lists them under the button until they pass. Null while the reading is on
 * its way, or where it can't be judged: never an error in place of the
 * panel; `Unread` where its read failed lately (AFK-9207).
 */
async function stepWaits(product: Product, version: string): Promise<EvidenceItem[] | Unread | null> {
  const t = releaseTarget();
  if (!t || t.product !== product.slug) return null;
  try {
    return await keptStepWaits(product, t.target, version);
  } catch (e) {
    log.warn("release", `reading what Install now waits on failed: ${(e as Error).message}`);
    return null;
  }
}

/**
 * The prepared delivery's waits as the pop-out lists them, each line as a
 * gate (AFK-6183): Settings › All overrides one there, on the delivery it
 * names, with no visit to Releases.
 */
async function waitsOf(product: Product | null, prepared: PreparedOnHub | null | undefined): Promise<InstallWaits> {
  if (!product || prepared?.state !== "evaluated" || !prepared.deployCommit) return { waits: null };
  const unmet = await stepWaits(product, prepared.deployCommit);
  // Where the step's judgement couldn't be read, the pop-out says so, with when afk reads it again (AFK-9207).
  if (isUnreadMove(unmet)) return { waits: null, gatesUnread: { retryAt: unmet.unread } };
  return unmet ? await waitsAs(unmet, product, prepared) : { waits: null };
}

/** The chain step's line, which no override lifts: unmet until staging has run the prepared commit (AFK-6850). */
const stepLine = (e: EvidenceItem) => e.key === "step" && !e.overridable;

/**
 * Where the prepared release has got to on staging, read only while the
 * step line is unmet (AFK-6850): a look past it reads nothing more. It reads
 * from the prepared release the caller already holds and the chains and
 * targets as Releases keeps them, so it adds one statement for the staging
 * targets' moves and, with none at the commit, one for the wake. Null where
 * it can't be read, and the line stands alone then.
 */
async function stagingOf(product: Product, prepared: PreparedOnHub, unmet: EvidenceItem[]): Promise<PreparedStaging | null> {
  if (!unmet.some(stepLine)) return null;
  try {
    const [{ preparedStaging }, { opsWokenFor }, { chains, targets }] = await Promise.all([import("@/lib/proposed-deliveries-prepare"), import("@/lib/store/bound/ops"), keptChainsAndTargets(product.id)]);
    return await preparedStaging(product, prepared, chains, targets, (id) => opsWokenFor(product.id, "prepare", id));
  } catch (e) {
    log.warn("release", `reading where staging has got to failed: ${(e as Error).message}`);
    return null;
  }
}

async function waitsAs(unmet: EvidenceItem[], product: Product, prepared: PreparedOnHub): Promise<InstallWaits> {
  const staging = await stagingOf(product, prepared, unmet);
  return {
    waits: unmet.map((e) => e.label),
    waitGates: unmet.map((e) => evidenceGates([e])[0] ?? { key: e.key, label: e.label, mark: "not-yet" as const }),
    overrideOn: { productId: product.id, deliveryId: prepared.deliveryId },
    ...(unmet.some(stepLine) ? { staging } : {}),
  };
}

/**
 * The 409's words for a press against unmet lines (AFK-6850): the step's
 * line says what meets it, since no override lifts it, and the override
 * sentence covers only the lines it can lift.
 */
function refusedWords(sha: string, unmet: EvidenceItem[], staging: PreparedStaging | null | undefined): string {
  const step = unmet.filter(stepLine);
  const rest = unmet.filter((e) => !stepLine(e)).map((e) => e.label);
  const override = "A Production approver may override a gate on its line, with a reason.";
  if (!step.length) return `Install now waits on the hub's gates for afk ${sha.slice(0, 7)}: ${rest.join("; ")}. ${override}`;
  const lead = `Install now waits on staging for afk ${sha.slice(0, 7)}: ${staging ? stagingStepLine(staging) : `${step.map((e) => e.label).join("; ")}.`} No override lifts that step.`;
  return rest.length ? `${lead} It also waits on ${rest.join("; ")}. A Production approver may override that gate on its line, with a reason.` : lead;
}

/**
 * Install now's evidence (AFK-1143), the reading Releases keeps (AFK-2109):
 * a range it can't read, or one still on its way, shows the commits without
 * it, never an error in place of the panel, and the panel is nudged once it
 * is in.
 */
async function evidenceOf(to: string | null, product?: Product | null) {
  return ((await keptReleaseEvidence(to, undefined, product).catch(() => null))?.value ?? null);
}

/**
 * Install now, on a hub only (`hubPost`). A dev server installs nothing,
 * so off a hub this refuses with 409.
 */
export async function POST(req: Request) {
  if (!onHub()) return NextResponse.json({ error: "only a hub installs afk: this server installs nothing" }, { status: 409 });
  return hubPost(req, await actorFrom(req));
}

/**
 * On a hub (AFK-638): `{ install: <delivery id> }` is Install now, a
 * Production approver's press beside the ops manager's promotion,
 * confirming exactly the change set the ops manager's `prepare_release`
 * evaluated, once the release's approvers have pressed it. Preparing is the
 * ops manager's alone (AFK-5520): a person's `{ prepare }` is refused. It
 * refuses with 409, `unmet` naming each line, while the delivery's chain
 * step isn't met, and records no approval then (AFK-4353). A press by an
 * approver already counted confirms, so an approval never strands a release.
 *
 * The press answers at once (AFK-4610): it refuses only on the chain step as
 * Releases keeps it, never on a judgement read on the request, and the
 * judging that confirms the delivery runs behind the answer, its step on the
 * panel. A second press while one is on its way to running gets 409.
 */
async function hubPost(req: Request, actor: Awaited<ReturnType<typeof actorFrom>>) {
  if (!releaseTarget()) return NextResponse.json({ error: "this hub names no release target, so it promotes no release" }, { status: 409 });
  if (!actor) return NextResponse.json({ error: "only a person promotes a release" }, { status: 403 });
  const body = (await req.json().catch(() => ({}))) as { install?: unknown };
  try {
    if (typeof body.install === "string") {
      const prepared = await preparedRelease();
      if (!prepared || prepared.deliveryId !== body.install || prepared.state !== "evaluated") return NextResponse.json({ error: "that isn't the prepared release" }, { status: 409 });
      if (pressUnderWay(prepared.deliveryId)) return NextResponse.json({ error: `Install now is already installing afk ${prepared.sha.slice(0, 7)}: the step shows on the panel` }, { status: 409 });
      // The gates come before the vote (AFK-4353), as Releases keeps them (AFK-4610): a press against an unmet one records
      // no approval. One still being read, or whose read failed lately, refuses nothing here; the confirm judges afresh
      // behind the answer.
      const product = prepared.deployCommit ? await releaseProduct() : null;
      const kept = product && prepared.deployCommit ? await stepWaits(product, prepared.deployCommit) : null;
      const unmet = kept && !isUnreadMove(kept) ? kept : [];
      if (product && unmet.length) {
        const { waits: _waits, staging, ...lines } = await waitsAs(unmet, product, prepared);
        const words = unmet.map((e) => e.label);
        return NextResponse.json({ error: refusedWords(prepared.sha, unmet, staging), unmet: words, ...lines, ...(staging !== undefined ? { staging } : {}) }, { status: 409 });
      }
      const verdict = await voteOnGate(hubInstallGate(prepared.sha), actor, "approve", { kind: "install" });
      if (verdict.kind === "refused") return NextResponse.json({ error: verdict.reason }, { status: 403 });
      if (verdict.kind === "waiting") return NextResponse.json({ ok: true, waiting: countLine(verdict.state), gate: verdict.state }, { status: 202 });
      await installRelease(body.install, actor);
      return NextResponse.json({ ok: true }, { status: 202 });
    }
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 409 });
  }
  return NextResponse.json({ error: "say install: the ops manager prepares each hub release, and Install now installs the one it prepared" }, { status: 400 });
}
