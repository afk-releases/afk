import { NextResponse } from "next/server";
import { format } from "date-fns/format";
import { teamOfProduct } from "@/lib/store/bound/teams";
import { opsPolicyFor } from "@/lib/store/bound/docs";
import { opsManagerNeedsYou, opsPolicyAcceptances, stgCommitFirstSeen } from "@/lib/store/bound/ops";
import { getProduct } from "@/lib/store/bound/products";
import { sessionsByIds } from "@/lib/store/bound/sessions";
import { listToolCalls } from "@/lib/store/bound/tools";
import type { Product } from "@/lib/domain/products";
import type { OpsSectionPayload } from "@/lib/domain/role-pages";
import { nextWindowOpening } from "@/lib/delivery/window";
import {
  platformOpsWorld,
  readExpiries,
  readOpsPolicy,
  readRehearsal,
  readReleaseTrain,
  type OpsWorld,
  type TrainState,
} from "@/lib/ops-wakes";
import { hrefsForSessions } from "@/lib/session-where";
import { liveRoles } from "@/lib/role-sessions";
import { readRoute } from "@/lib/read-memo";
import { openFirstDraft } from "@/lib/open-first-draft";
import { toToolCallViews } from "@/lib/tool-call-view";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The world the tab reads the train through: the sweep's, except that a
 * commit stg reports is looked up rather than noted. A note is a write, and
 * every write nudges open pages to read again (ADR 0032), so a noting read
 * here would refetch itself forever. An unseen commit soaks from now, as the
 * sweep's next tick will record.
 */
const readOnlyWorld: OpsWorld = {
  ...platformOpsWorld,
  noteStgCommit: async (productId, commit, at) => await stgCommitFirstSeen(productId, commit) ?? at ?? new Date().toISOString(),
};

/**
 * The train asks stg's and prod's `/health` and may ask git whether prod
 * carries the candidate, and this read is refetched on every nudge. So one
 * reading serves a product for half a minute.
 */
const TRAIN_TTL_MS = 30_000;
const trainCache = new Map<string, { at: number; state: Promise<TrainState> }>();

function trainFor(product: Product, now: Date): Promise<TrainState> {
  const hit = trainCache.get(product.id);
  if (hit && now.getTime() - hit.at < TRAIN_TTL_MS) return hit.state;
  const state = readReleaseTrain(product, now, readOnlyWorld);
  trainCache.set(product.id, { at: now.getTime(), state });
  state.catch(() => trainCache.delete(product.id));
  return state;
}

/** How far back the "Woke you" list reaches. */
const WOKE_YOU_DAYS = 30;
/**
 * The newest tool calls the tab lists (AFK-8983). A call reads as answered
 * from the calls newer than it alone, so these are all the rows it judges.
 */
const OPS_CALLS_SHOWN = 10;

/**
 * The ops manager's tab's own read (AFK-441, AFK-701), apart from
 * `/managers` so the train's `/health` reads never hold up the rest of the
 * tab. Its scheduled wakes are not here: each is a session, listed under the
 * tab's Sessions. Everything here
 * is read from what AFK-437, AFK-440 and AFK-498 already keep, and nothing
 * here writes. It takes no `memo`: the train reads stg's and prod's
 * `/health` and git, which a memo would hold past what they say, so the
 * train keeps its own half-minute reading instead.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const product = await getProduct(id);
  if (!product) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const now = new Date();
  const since = new Date(now.getTime() - WOKE_YOU_DAYS * 86_400_000).toISOString();
  // Each read below waits only on what it needs, a fixed number at once
  // however much the board holds (AFK-5363).
  const [policy, meta, first, train, calls, needsYou] = await Promise.all([
    readOpsPolicy(id, readOnlyWorld),
    opsPolicyFor(id),
    // Its first draft waits in the Inbox (AFK-3547), never on a card; a change waits on one only while the user is in the conversation.
    openFirstDraft(id, "ops_manager"),
    trainFor(product, now),
    listToolCalls(id, { limit: OPS_CALLS_SHOWN }),
    opsManagerNeedsYou(id, since),
  ]);
  const [acceptances, card, rehearsal, expiries, toolCalls] = await Promise.all([
    meta ? opsPolicyAcceptances(meta.id) : Promise.resolve([]),
    first ? Promise.resolve(null) : liveRoles.pendingOpsPolicyCard(id),
    readRehearsal(id, policy, now, readOnlyWorld),
    readExpiries(id, policy.schedule, now, readOnlyWorld),
    toToolCallViews(calls, OPS_CALLS_SHOWN),
  ]);

  // Every session the tab names, read in one statement and linked in one
  // read per kind of place, however many acceptances the policy has.
  const sessions = await sessionsByIds([
    ...acceptances.map((a) => a.sessionId),
    ...needsYou.map((r) => r.sessionId),
    ...(card ? [card.sessionId] : []),
  ]);
  const hrefs = await hrefsForSessions([...sessions.values()]);
  const hrefOf = (sessionId: string) => hrefs.get(sessionId) ?? null;

  const accepted: OpsSectionPayload["accepted"] = acceptances.map((a) => ({
    at: a.at,
    kind: a.kind,
    sessionTitle: sessions.get(a.sessionId)?.title ?? null,
    href: hrefOf(a.sessionId),
  }));
  // A stamp no card set: the migration accepted both Mandates as written.
  const stamp = meta?.acceptedAt ? Date.parse(meta.acceptedAt) : null;
  if (stamp !== null && !accepted.some((a) => Math.abs(Date.parse(a.at) - stamp) < 5_000)) {
    accepted.push({ at: meta!.acceptedAt!, kind: "migrated", sessionTitle: null, href: null });
    accepted.sort((a, b) => b.at.localeCompare(a.at));
  }

  const proposed = card?.input.proposed as { title?: unknown } | undefined;
  const waiting: OpsSectionPayload["waiting"] = first && first.amendment.outcome === null
    ? { item: `amendment:${first.amendment.id}`, sessionId: null, href: null, action: "create", title: first.trust.title }
    : card
      ? {
          item: null,
          sessionId: card.sessionId,
          href: hrefOf(card.sessionId),
          action: typeof card.input.action === "string" ? card.input.action : "update",
          title: typeof proposed?.title === "string" ? proposed.title : null,
        }
      : null;

  const payload: OpsSectionPayload = { ...(await agreementFor(product)),
    policy: { status: policy.status, acceptedAt: meta?.acceptedAt ?? null, scheduleErrors: policy.errors },
    waiting,
    accepted,
    train: {
      candidate: train.candidate && {
        build: train.candidate.build,
        source: train.candidate.source,
        since: train.candidate.since,
      },
      soakMs: train.soakMs,
      soakedAt: train.soakedAt,
      soaked: train.soaked,
      windows: train.windows,
      windowOpen: train.windowOpen,
      nextWindowAt: policy.schedule ? (nextWindowOpening(policy.schedule, now)?.toISOString() ?? null) : null,
      prodCommit: train.prodCommit,
      prodCarries: train.prodCarries,
      woken: train.woken,
      why: train.why,
    },
    toolCalls,
    // Date owed first, since each is work nobody has scheduled; then the
    // dated ones, soonest first.
    expiries: expiries
      .sort((a, b) => {
        if (a.expiresAt === null || b.expiresAt === null) {
          return a.expiresAt === b.expiresAt ? a.id - b.id : a.expiresAt === null ? -1 : 1;
        }
        return a.expiresAt.localeCompare(b.expiresAt);
      })
      .map((e) => ({
        id: e.id,
        service: e.service,
        whatLapses: e.whatLapses,
        expiresAt: e.expiresAt,
        leadDaysInForce: e.leadDaysInForce,
        wakeFrom: e.wakeFrom,
        lapsed: e.lapsed,
        due: e.due,
      })),
    wokeYou: needsYou.map((r) => ({ ...r, href: hrefOf(r.sessionId) })),
    rehearsal: {
      cadenceMs: rehearsal.cadenceMs,
      last: rehearsal.last && {
        outcome: rehearsal.last.outcome,
        recordedAt: rehearsal.last.recordedAt,
        note: rehearsal.last.note,
      },
      owedAt: rehearsal.owedAt,
    },
  };
  return NextResponse.json(payload);
});

/** On a product another team runs, the team its Working agreement is for (AFK-14305); nothing on one afk runs. */
async function agreementFor(product: Product): Promise<Pick<OpsSectionPayload, "team">> {
  const team = product.managed === false ? await teamOfProduct(product.id) : null;
  return team ? { team: team.name } : {};
}
