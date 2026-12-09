import { filerReach } from "../filer-reach";
import { bySession, BY_PLATFORM } from "../domain/todos";
import { z } from "zod";
import { getDeliveryLeadState, listStaleAsks, listUpkeepScores, pendingActs, recordIncidentCheck, recordStaleAsks, recordUpkeepOrder, recordUpkeepScores, upkeepExpiredSince } from "../store/bound/delivery-lead";
import { standingWaitLoops } from "../store/bound/needs";
import { getProduct, getTodo, listOpenOnActivity, listProducts } from "../store/bound/products";
import { setUpkeepOrder } from "../store/bound/roadmap";
import { type StaleAnswer, type StaleAsk, type StaleAskKind, type UpkeepOrderEntry, type UpkeepScore } from "../domain/delivery-chains";
import { isRoleJob } from "../domain/sessions";
import { type Todo } from "../domain/todos";
import {
  acceptedStandard,
  dayBefore,
  deadFilerAsks,
  deadSessionWhy,
  deadFilerWhy,
  filersAskedToday,
  landingsSince,
  boardDay,
  orderOf,
  owedTrustSince,
  staleTodos,
  standardHeadsTiers,
  standardReadsScore,
  standardSizesFirst,
  standardWeighs,
  stuckChains,
} from "../delivery-lead";
import { belowFilingFloor, FILING_FLOOR_CLOSER, HELD_FINDING_CLOSERS, scoredFloorLine } from "../filing-floor";
import { holdScoredTodo } from "../store/bound/todo-writes";
import { belowFloorSince, LIKELIHOODS, scoredWhy, sequenceUpkeep, UPKEEP_EXPIRY_CLOSER } from "../upkeep-weigh";
import { touchedAt } from "../age";
import { readOrders } from "../order-read";
import { signedDocAmendmentTools } from "./signed-amendments";
import { readParks } from "../park-stuck";
import { heldKey, heldTargets } from "../range-hold";
import { liveTodoSessions } from "../ready";
import { killSwitchEngaged } from "../kill-switch";
import { cellOfProduct } from "../capacity";
import { sayAwait } from "../awaits";
import { waitLabel } from "../wait-kinds";
import { rowName, UPKEEP } from "../order";
import { defTool, type HarnessTool } from "../harness-tool";
import { callerFor, mayEdit, mayRead, placeOf } from "../reach";
import { callerSees, type Sees } from "../ref-sight";

const WHY_MAX = 300;

/** A todo as the role's reads list it: enough to judge it without a read_todo each. */
function brief(t: Pick<Todo, "ref" | "title" | "kind" | "size" | "createdAt" | "updatedAt" | "creatorSessionId" | "incident" | "awaits">) {
  return {
    ref: t.ref,
    title: t.title,
    kind: t.kind,
    size: t.size,
    filed: t.createdAt,
    edited: t.updatedAt === t.createdAt ? null : t.updatedAt,
    filer: t.creatorSessionId,
    ...(t.incident ? { incident: t.incident } : {}),
    ...(t.awaits ? { waits: t.awaits } : {}),
  };
}

/**
 * Whether a todo is work a person asked for (AFK-3596): `person` where a
 * person filed it, `exploration` where an exploration did, which files only
 * on a person's yes, read as the order reads explorations; null for a Do's,
 * a role's, a part of afk's or an unrecorded filing.
 */
export function askedForOf(
  t: { creator: Todo["creator"] | null; creatorSessionId: string | null },
  explorations: ReadonlyMap<string, unknown>,
): "person" | "exploration" | null {
  if (t.creator === "human") return "person";
  if (t.creator === "agent" && t.creatorSessionId && explorations.has(t.creatorSessionId)) return "exploration";
  return null;
}

/** A todo's last score as read_upkeep lists it (AFK-2930), and whether it was edited since. */
function sayScore(x: UpkeepScore, updatedAt: string) {
  return {
    tier: x.tier,
    likelihood: x.likelihood,
    scoredAt: x.scoredAt,
    ...(x.belowFloorSince ? { belowFloorSince: x.belowFloorSince } : {}),
    ...(updatedAt > x.scoredAt ? { editedSince: true } : {}),
  };
}

/** What a stuck park says it waits on (AFK-1924): its rest or wait, its Do's words for it, and since when. */
function parkLines(t: Todo | null, restSince: string | null) {
  if (!t) return {};
  return {
    ...(t.restAt ? { restsUntil: t.restAt, restingSince: restSince } : {}),
    ...(t.waitOn ? { waits: waitLabel(t.waitOn), waitMetAt: t.waitMetAt } : {}),
    ...(t.restWhy ? { doSaid: t.restWhy } : {}),
  };
}

/** The refusal every write makes until the user has accepted a balance standard (Decided 13, 14). */
async function requireStandard(productId: string): Promise<void> {
  if (!(await acceptedStandard(productId))) {
    throw new Error(
      "There is no accepted Balance standard on this product, so you order nothing and ask no one yet. Draft it with create_doc (it parks on the user's card), and act once they accept it.",
    );
  }
}

/** A todo by ref on this product, open, or a refusal naming why not. */
async function openTodoHere(productId: string, ref: string): Promise<Todo> {
  const todo = await getTodo(ref);
  if (!todo || todo.productId !== productId) throw new Error(`${ref} is not a todo on this product`);
  if (todo.state !== "open") throw new Error(`${ref} is closed`);
  return todo;
}

/**
 * Put asks to their filers: one message per filer with every todo it is
 * asked about, through the session manager, which reaches the filer as a
 * Do's question reaches its origin, or its role fresh where a role filer is
 * cold. Each ask is recorded against the session it went to. A filer that
 * is dead now (AFK-1349: gone from the store, no conversation to resume, its
 * role off) is recorded too, and its todos come back as `judge`: the
 * Delivery lead's to judge itself, as one whose revive then fails to start
 * comes back in read_upkeep's `judge`.
 */
async function sendToFilers(
  productId: string,
  sessionId: string,
  byFiler: Map<string, { todo: Todo; kind: StaleAskKind; why: string }[]>,
  batch: string,
): Promise<{ asked: StaleAsk[]; judge: string[] }> {
  const asked: StaleAsk[] = [];
  const judge: string[] = [];
  const record = async (filer: string, items: { todo: Todo; kind: StaleAskKind; why: string }[]) =>
    await recordStaleAsks(
      productId,
      sessionId,
      items.map((i) => ({ todoId: i.todo.id, filerSessionId: filer, batch, kind: i.kind, why: i.why })),
    );
  for (const [filer, items] of byFiler) {
    let kept: StaleAsk[] = [];
    const reached = await filerReach.askFiler(
      filer,
      sessionId,
      await Promise.all(
        items.map(async (i) => {
          const reach = await filerReachOf(filer, i.todo);
          return { ref: i.todo.ref, title: i.todo.title, kind: i.kind, why: i.why, ...(reach.write ? {} : { cantWrite: true, ...(reach.read ? {} : { cantRead: true }) }) };
        }),
      ),
      async (to) => {
        kept = await record(to, items);
      },
    );
    if (!reached) {
      await record(filer, items);
      judge.push(...items.map((i) => i.todo.ref));
      continue;
    }
    asked.push(...kept);
  }
  return { asked, judge };
}

/** What the role is told to do with a dead filer's todos (AFK-1349). */
const JUDGE_NEXT =
  "their filers can't be woken, so these are yours to judge as their filer would, as your briefing describes: read each todo and the code, act on it, then answer with answer_stale. None goes to the user unless the call is only theirs.";

/** What a todo a part of afk filed comes back with (AFK-13476): nobody else to ask, and a single todo is the lead's own. */
const PART_FILED_NEXT =
  "A part of afk filed each todo listed here that has no filer session (the lander, the journey recorder, the release train and their kin, all but the still taker), so there is nobody else to ask, and whether it still applies is your own call: read it and the code, and judge it yourself.";

/**
 * A todo a part of afk filed (AFK-13476), whose ask is the lead's own call:
 * all but the still taker's, whose stills are the user's to accept.
 */
const partFiled = (todo: Pick<Todo, "creatorSessionId" | "filerPart">): boolean =>
  todo.creatorSessionId === null && todo.filerPart !== null && todo.filerPart !== "still_taker";

/** An ask_filers item: which todo, of what kind, and why. */
type AskItem = { ref: string; kind: StaleAskKind; why: string };
/** A todo put to someone, with the kind and why of the ask. */
type Asked = { todo: Todo; kind: StaleAskKind; why: string };

/**
 * Where each todo `ask_filers` names goes: to its filer's batch, refused
 * where that filer had today's, to the user where nobody filed it, or the
 * lead's own judgement where a part of afk filed it (AFK-13476).
 */
async function sortAsks(productId: string, todos: AskItem[], askedToday: Set<string | null>) {
  const byFiler = new Map<string, Asked[]>();
  const forUser: { ref: string; title: string; kind: string; why: string }[] = [];
  const own: Asked[] = [];
  const refused: string[] = [];
  for (const item of todos) {
    const todo = await openTodoHere(productId, item.ref);
    const filer = todo.creatorSessionId;
    const asked = { todo, kind: item.kind, why: item.why };
    if (partFiled(todo)) own.push(asked);
    else if (filer === null) forUser.push({ ref: todo.ref, title: todo.title, kind: item.kind, why: item.why });
    else if (askedToday.has(filer)) refused.push(todo.ref);
    else byFiler.set(filer, [...(byFiler.get(filer) ?? []), asked]);
  }
  return { byFiler, forUser, own, refused };
}

/**
 * The asks on todos a part of afk filed (AFK-13476), recorded with the
 * Delivery lead's own session as the filer, so it answers them with
 * answer_stale as its role, they name the lead on its page, and none counts
 * as the user's batch for the day.
 */
async function recordOwnAsks(productId: string, sessionId: string, own: { todo: Todo; kind: StaleAskKind; why: string }[], batch: string): Promise<void> {
  await recordStaleAsks(productId, sessionId, own.map((o) => ({ todoId: o.todo.id, filerSessionId: sessionId, batch, kind: o.kind, why: o.why })));
}

/**
 * The Delivery lead's own tools (AFK-1189), gated in `harness-mcp.ts` as the
 * security lead's are: a delivery-lead session, on a product with the role
 * on. What it changes is upkeep's order alone; everything else it records,
 * or asks whoever filed the todo.
 */
/**
 * What the reader of each loop listed on this product sees, by its newest
 * todo (AFK-2320): the reach of that todo's filer, cut to this product's own
 * sessions' (the Delivery lead's, which relays it), or this product's alone
 * where nobody filed it and it goes to the user. Where its filer can't be
 * woken, the Delivery lead judges it itself (`judge`), so it reads it by its
 * own reach (AFK-2330), by `deadSessionWhy`, the test `judge` is read by.
 */
export async function loopSeesOf(productId: string, sessionId: string, todos: readonly { id: string; creatorSessionId: string | null }[]): Promise<Map<string, Sees>> {
  const out = new Map<string, Sees>();
  if (todos.length === 0) return out;
  const own = callerSees(await callerFor(sessionId, productId));
  for (const t of todos) {
    const filer =
      t.creatorSessionId && (await deadSessionWhy(t.creatorSessionId, null)) === null ? callerSees(await callerFor(t.creatorSessionId)) : own;
    out.set(t.id, (id) => own(id) && filer(id));
  }
  return out;
}

export function deliveryLeadTools(productId: string, sessionId: string): HarnessTool[] {
  return [
    // Its Balance standard's amendments while the user is away (AFK-2421), as the tech lead's register's are.
    ...signedDocAmendmentTools(
      productId,
      sessionId,
      "delivery_lead",
      "a rule to add, correct or retire, where the order you keep, the incidents you check or the answers filers give show the standard missing or wrong",
    ),
    defTool(
      "read_upkeep",
      "Read what you order and check, in one call: whether your Balance standard is accepted; upkeep's order (the todos someone put in it, in order) and the rest of upkeep, which starts nothing until it is ordered, each marked `pulledBy` where placed work needs it, with the item: such a todo starts on that item's turn rather than upkeep's share, whether or not you ordered it, and goes back once nothing placed needs it; each open incident with your last check of it; the todos that have sat unmoved for about two weeks and are not already out with their filer, oldest first; the todos waiting on a condition written only in prose; \`stuck\`, the blocked chains nothing is moving, one per leaf — the todo whose filer can move it, what finally blocks it (\`leaf\`: a wait past the re-check date or undated where nothing lifts it by itself, a need on work that is won't-do, iced or that nothing will start, \`hold\`: an ask or trust todo whose next move is the ops manager's — sent back, handed back and due a readiness check, or accepted and not yet closed — unmoved two days, listed on the hold itself so the filer, the ops manager, is asked, or \`park\`: a parked or resting Do on Activity whose rest or met wait came over a day ago and never revived it, or whose clock rests have lasted a week, or whose install, check or written wait is past the re-check date or undated past a week, with what it waits on and what the Do said of it in \`doSaid\`; a delivery wait on a target that a failed release Verify blocks is followed on to the fixes that block it, or \`loop\`: todos each waiting on the next round to the first, through needs and parked Dos' waits, which nothing will ever lift, listed once on the todo whose edge is newest, with the loop edge by edge in \`why\` and the rest of the loop in \`holds\`), why, and the todos held behind it (\`holds\`), marked \`personsAct\` where the leaf is a person's act and \`orderable\` where it is upkeep you have not ordered; your asks of the last day with their answers, and which filers have had today's batch; \`judge\`, the todos you asked about whose filer can't be woken, which are yours to judge (unwoken gives the reason); \`actOn\`, answers from filers that can't write the todo they filed (another client's sessions), \`no_longer\` or \`changed\` with the act in \`line\`, which is yours to make as your briefing says, each listed until you answer_stale on it to say you made it; and what happened since your last wake — landings, and when the sweep last woke you. A todo's `kind` is what afk reads it as, from its text: feature (a new intent), defect (something wrong put right), debt (falling short of a standard it should already meet), proof (proving work that landed under another todo) or research (a spike, an eval, a measurement or a decision); null until read. `size` is afk's estimate for the schedule, read from the text: S, M, L or XL, each roughly double the one before, never a budget or a time limit; null until read. Nobody sets either by hand. A todo's `filer` is the session that filed it, null where nobody did. An upkeep todo marked `askedFor` is work a person asked for: `person` where a person filed it, `exploration` where an exploration did, which files only on a person's yes; weigh it as your standard says.",
      {},
      async () => {
        const now = new Date();
        const [standard, all, state, asks, product, products] = await Promise.all([
          acceptedStandard(productId),
          readOrders(),
          getDeliveryLeadState(productId),
          listStaleAsks(productId, new Date(now.getTime() - 30 * 24 * 3_600_000).toISOString()),
          getProduct(productId),
          listProducts(),
        ]);
        const order = all.byProduct.get(productId) ?? null;
        const since = state?.seenAt ?? dayBefore(now);
        const open = order ? [...new Set([...order.rowOf.keys()])] : [];
        const todos = order
          ? [...order.upkeep.ordered, ...order.upkeep.unordered, ...order.incidents, ...order.rows.flatMap((r) => r.todos)]
          : [];
        const byId = new Map(todos.map((t) => [t.id, t]));
        const { listIncidentChecks } = await import("../store/bound/delivery-lead");
        const checks = await listIncidentChecks(productId, new Date(now.getTime() - 30 * 24 * 3_600_000).toISOString());
        const lastCheck = (id: string) => checks.find((c) => c.todoId === id) ?? null;
        const stale = staleTodos(
          open.map((id) => byId.get(id)).filter((t): t is NonNullable<typeof t> => t !== undefined),
          asks,
          now,
        );
        const written = todos.filter((t) => t.awaits?.kind === "written");
        // A need's order is read on this client's products alone (AFK-1537):
        // elsewhere only won't-do and iced count.
        const clientOf = new Map(products.map((p) => [p.id, p.clientId]));
        const readable = (id: string) => all.byProduct.has(id) && clientOf.get(id) === product?.clientId;
        const mine = [...all.todos.values()].filter((t) => t.productId === productId);
        // Parked and resting cards on Activity (AFK-1924): every product's,
        // since a chain may run through another's, judged where readable.
        const { liveSessions } = await import("../live-sessions");
        const live = new Set((await liveTodoSessions(liveSessions.listLive())).map((s) => s.todoId));
        const onActivity = await listOpenOnActivity();
        const parks = await readParks(onActivity, live, { waits: false });
        const parkOf = new Map(onActivity.map((t) => [t.id, t]));
        // What failed release Verifies' fixes hold (AFK-2246), every product's, in one statement.
        const held = await heldTargets(null);
        // Loops through needs and parked Dos' waits (AFK-2305), the whole board's, in two statements;
        // each listed here goes to its newest todo's filer, so it names only what that filer, and this product, reach (AFK-2320),
        // or this product alone where that filer can't be woken and the Delivery lead judges it (AFK-2330).
        const loops = await standingWaitLoops();
        const loopSees = await loopSeesOf(productId, sessionId, loops.flatMap((l) => {
          const t = all.todos.get(l.edges[0].fromId);
          return t && t.productId === productId ? [t] : [];
        }));
        const stuck = stuckChains({
          todos: mine,
          needs: all.needs,
          inOrder: new Set(all.orders.filter((o) => readable(o.productId)).flatMap((o) => [...o.inOrder])),
          readable,
          // A pulled todo starts on its row's turn, ordered or not (AFK-2245).
          unorderedUpkeep: new Set(order?.upkeep.unordered.filter((t) => !order.pulled.has(t.id)).map((t) => t.id) ?? []),
          asks,
          // A trust todo is reached as a need, so its writes are read off the needs (AFK-1576).
          owedSince: await owedTrustSince(
            [...new Map([...all.needs.values()].flat().filter((n) => n.productId === productId).map((n) => [n.id, n])).values()],
          ),
          parks,
          fixesHolding: (id, target) =>
            (held.get(heldKey(id, target))?.fixes ?? []).flatMap((f) => {
              const fix = all.todos.get(f.id);
              return fix ? [fix] : [];
            }),
          revivesHeld: (await killSwitchEngaged()) !== null || Boolean((await cellOfProduct(productId))?.pause),
          loops,
          todoById: (id) => all.todos.get(id),
          loopSees: (t) => loopSees.get(t.id) ?? (() => false),
          now,
        });
        const pulledBy = (t: { id: string }) => {
          const key = order?.pulled.get(t.id);
          const row = key ? order?.rows.find((r) => r.key === key) : undefined;
          return row ? { pulledBy: rowName(row, all, row.todos.find((x) => x.id === row.todoId)?.ref) } : {};
        };
        const dead = await deadFilerAsks(asks);
        const askedToday = filersAskedToday(asks, now);
        // Each upkeep todo's last score (AFK-2930), and whether it was edited since: a "Seen again" line, or a change, to score afresh.
        const [scores, weighs, expired] = await Promise.all([listUpkeepScores(productId), standardWeighs(productId), upkeepExpiredSince(productId, since, UPKEEP_EXPIRY_CLOSER)]);
        const scoreOf = new Map(scores.map((x) => [x.todoId, x]));
        const askedFor = (t: { creator: Todo["creator"] | null; creatorSessionId: string | null }) => {
          const by = askedForOf(t, all.explorations);
          return by ? { askedFor: by } : {};
        };
        const scored = (t: { id: string; updatedAt: string }) => {
          const x = scoreOf.get(t.id);
          return x ? { score: sayScore(x, t.updatedAt) } : {};
        };
        return JSON.stringify({
          standard: standard ? { accepted: true, acceptedAt: standard.acceptedAt } : { accepted: false },
          upkeep: order
            ? {
                share: order.upkeep.share,
                // A todo a placed row pulls starts on that row's turn, named here (AFK-2245).
                ordered: order.upkeep.ordered.map((t) => ({ ...brief(t), ...askedFor(t), ...pulledBy(t), ...scored(t) })),
                unordered: order.upkeep.unordered.map((t) => ({ ...brief(t), ...askedFor(t), ...pulledBy(t), ...scored(t) })),
                // Whether the accepted standard names the floor (AFK-2930): until it does, nothing is marked below it and nothing expires.
                floor: weighs,
              }
            : null,
          // What upkeep's expiry closed since your last wake (AFK-2930): the platform's act, on your scores.
          expired,
          // Every open incident, one already under way included: the order's
          // own list holds only those still to start.
          incidents: [...byId.values()]
            .filter((t) => t.incidentAt !== null)
            .sort((a, b) => a.incidentAt!.localeCompare(b.incidentAt!))
            .map((t) => ({ ...brief(t), markedAt: t.incidentAt, onActivity: t.onActivityAt !== null, lastCheck: lastCheck(t.id) })),
          stale: stale.map((t) => ({ ...brief(t), row: order?.rowOf.get(t.id) === UPKEEP ? "upkeep" : order?.rowOf.get(t.id) ?? null })),
          writtenWaits: written.map(brief),
          // Blocked chains nothing is moving (AFK-1537): one per leaf, with the todos behind it.
          stuck: stuck.map((i) => ({
            ref: i.todo.ref,
            title: i.todo.title,
            filer: i.todo.creatorSessionId,
            kind: i.kind,
            leaf: i.leaf.ref,
            ...(i.leaf.id !== i.todo.id ? { leafTitle: i.leaf.title } : {}),
            ...(i.kind === "wait" && i.leaf.awaits
              ? { waits: sayAwait(i.leaf.awaits), waitSetAt: i.leaf.awaitSetAt, recheckOn: i.leaf.awaitRecheckOn }
              : {}),
            ...(i.kind === "park" ? parkLines(parkOf.get(i.leaf.id) ?? null, parks.get(i.leaf.id)?.restSince ?? null) : {}),
            why: i.why,
            holds: i.holds.map((t) => t.ref),
            ...(i.personsAct ? { personsAct: true } : {}),
            ...(i.orderable ? { orderable: true } : {}),
          })),
          asks: asks
            .filter((a) => a.askedAt > dayBefore(now))
            .map((a) => ({ ref: byId.get(a.todoId)?.ref ?? a.todoId, filer: a.filerSessionId, kind: a.kind, why: a.why, askedAt: a.askedAt, answer: a.answer, answerLine: a.answerLine })),
          // A dead filer's asks (AFK-1349), however old: the role's to judge.
          judge: await Promise.all(
            dead.map(async ({ ask, why }) => {
              const t = byId.get(ask.todoId) ?? (await getTodo(ask.todoId));
              return { ref: t?.ref ?? ask.todoId, title: t?.title ?? null, state: t?.state ?? null, kind: ask.kind, why: ask.why, askedAt: ask.askedAt, filer: ask.filerSessionId, unwoken: why };
            }),
          ),
          // Answers from filers that can't write their todos (AFK-5068): the acts are the role's to make.
          actOn: await Promise.all(
            (await pendingActs(productId)).map(async (a) => {
              const t = byId.get(a.todoId) ?? (await getTodo(a.todoId));
              return { ref: t?.ref ?? a.todoId, title: t?.title ?? null, state: t?.state ?? null, kind: a.kind, why: a.why, answer: a.answer, line: a.answerLine, filer: a.answeredBySessionId, answeredAt: a.answeredAt };
            }),
          ),
          filersAskedToday: [...askedToday],
          since,
          landings: await landingsSince(productId, since),
          lastWake: state,
        });
      },
    ),
    defTool(
      "order_upkeep",
      `Write upkeep's order against your Balance standard, scoring what you read. Give each todo you want started a tier (the standard's, 1 to 7), a likelihood (certain, often, rare or unseen, from the evidence the finder gave and any "Seen again" lines) and one line saying why it sits there (at most ${WHY_MAX} characters); the platform puts "Tier N, likelihood:" ahead of your line. Give every other upkeep todo you read and judged in \`scored\`, with tier and likelihood, the ones you leave out on purpose included: expiry reads those scores. The platform sequences what you name by your standard: tiers 1 and 2 first, in tier order, keeping your order within each; then your interleave of the other tiers, slot by slot. Once your accepted standard sets the floor, the platform fills the slots of each tier by likelihood then oldest (where your standard takes the smaller todo first, by afk's size reading before either; where it sets the closing-window rule, an entry you mark \`heads\` goes first in its tier, in your order, ahead of all of these), and leaves out (and takes out of the order) a todo in tier 6 or 7 at rare or unseen, which expires after 21 days below the floor unless it is edited or an open todo needs it. Once its floor reads every likelihood, a todo you score tier 6 or 7 is closed as won't do at once, held below upkeep's floor until a finder meets it again and reopens it, unless an open todo needs it or it was reopened out of a floor; the call lists those under \`held\`. Whatever was already in the order and you neither name nor drop stays in place after them. Only what is in the order starts, so name every upkeep todo you want started. Only upkeep todos on this product — the open todos no epic, milestone, journey or row of a person's holds, whoever filed them — are yours to order; anything else is refused by ref. Your page shows the order and the reasons. Refused until your Balance standard is accepted.`,
      {
        order: z
          .array(
            z.object({
              ref: z.string().min(1),
              // Optional for one release, so a lead that loaded the old shape can still call (AFK-783).
              tier: z.number().int().min(1).max(7).optional(),
              likelihood: z.enum(LIKELIHOODS).optional(),
              why: z.string().min(1).max(WHY_MAX),
              heads: z
                .boolean()
                .optional()
                .describe("A proof with a closing window, as your standard defines it: first in its tier, in your order"),
            }),
          )
          .min(1)
          .max(200)
          .describe("Upkeep todos to start, first first, each scored, with why it sits there"),
        scored: z
          .array(z.object({ ref: z.string().min(1), tier: z.number().int().min(1).max(7), likelihood: z.enum(LIKELIHOODS) }))
          .max(400)
          .optional()
          .describe("The other upkeep todos you read and scored, left out of the order"),
      },
      async ({ order, scored }) => {
        await requireStandard(productId);
        const now = await orderOf(productId);
        if (!now) throw new Error("this product has no order to write");
        const upkeep = new Map([...now.upkeep.ordered, ...now.upkeep.unordered].map((t) => [t.ref, t]));
        const find = (ref: string) => upkeep.get(ref.toUpperCase()) ?? upkeep.get(ref);
        const refused = [...order, ...(scored ?? [])].filter((o) => !find(o.ref));
        if (refused.length > 0) {
          throw new Error(
            `Not upkeep on this product, so not yours to order: ${refused.map((o) => o.ref).join(", ")}. read_upkeep lists upkeep's todos.`,
          );
        }
        const weighs = await standardWeighs(productId);
        const all = await readOrders();
        // A todo an open todo needs is never below the floor (D5): it would strand its dependent or a milestone.
        const needed = new Set([...all.needs.values()].flat().map((n) => n.id));
        const before = new Map((await listUpkeepScores(productId)).map((x) => [x.todoId, x]));
        const at = new Date().toISOString();
        // An order with an unscored entry is taken as written, as before scoring: it records the scores it has and drops nothing.
        const unscored = order.filter((o) => o.tier === undefined || o.likelihood === undefined).map((o) => find(o.ref)!.ref);
        const entries = order.flatMap((o) => {
          const t = find(o.ref)!;
          return o.tier !== undefined && o.likelihood !== undefined
            ? [{ todoId: t.id, ref: t.ref, tier: o.tier, likelihood: o.likelihood, size: t.size, heads: o.heads === true, createdAt: t.createdAt, why: o.why }]
            : [];
        });
        const named = new Set(order.map((o) => find(o.ref)!.id));
        const others = (scored ?? []).map((o) => ({ todo: find(o.ref)!, tier: o.tier, likelihood: o.likelihood })).filter((o) => !named.has(o.todo.id));
        const scores = [...entries.map((e) => ({ todo: find(e.ref)!, tier: e.tier, likelihood: e.likelihood })), ...others].map((x) => ({
          todoId: x.todo.id,
          tier: x.tier,
          likelihood: x.likelihood,
          belowFloorSince: unscored.length > 0 ? null : belowFloorSince(
            x,
            { weighs, needed: needed.has(x.todo.id), movedAt: touchedAt(x.todo), before: before.get(x.todo.id) ?? null },
            at,
          ),
        }));
        await recordUpkeepScores(productId, sessionId, scores, at);
        // Where the standard's floor reads every likelihood (AFK-7258), a tier 6 or 7 score holds the todo below it at once, as the filing floor holds a finder's.
        const held = new Set<string>();
        if (unscored.length === 0 && weighs && (await standardReadsScore(productId))) {
          for (const x of scores.filter((x) => belowFilingFloor(x.tier))) {
            if (await holdScoredTodo(BY_PLATFORM, x.todoId, scoredFloorLine(x.tier, x.likelihood), FILING_FLOOR_CLOSER, HELD_FINDING_CLOSERS)) held.add(x.todoId);
          }
        }
        const open = entries.filter((e) => !held.has(e.todoId));
        const heads = weighs && (await standardHeadsTiers(productId));
        const { ordered, dropped } =
          unscored.length > 0 ? { ordered: entries, dropped: [] } : sequenceUpkeep(open, weighs, weighs && (await standardSizesFirst(productId)), heads);
        const kept: UpkeepOrderEntry[] =
          unscored.length > 0
            ? order.map((o) => {
                const t = find(o.ref)!;
                return o.tier !== undefined && o.likelihood !== undefined
                  ? { todoId: t.id, ref: t.ref, tier: o.tier, likelihood: o.likelihood, why: scoredWhy(o.tier, o.likelihood, o.why) }
                  : { todoId: t.id, ref: t.ref, why: o.why };
              })
            : ordered.map((e) => ({ todoId: e.todoId, ref: e.ref, tier: e.tier, likelihood: e.likelihood, why: scoredWhy(e.tier, e.likelihood, e.why) }));
        // A previously ordered todo now scored below the floor leaves the order too; one held below it is closed, and out already.
        const below = new Set(unscored.length > 0 ? [] : scores.filter((x) => x.belowFloorSince !== null && !held.has(x.todoId)).map((x) => x.todoId));
        const drop = [...new Set([...dropped.map((e) => e.todoId), ...[...below].filter((id) => !kept.some((k) => k.todoId === id))])];
        await setUpkeepOrder(bySession(sessionId), productId, kept.map((e) => e.todoId), drop);
        const record = await recordUpkeepOrder(productId, sessionId, kept);
        const refOf = new Map([...upkeep.values()].map((t) => [t.id, t.ref]));
        return JSON.stringify({
          ordered: kept.map((e) => e.ref),
          ...(held.size > 0
            ? { held: [...held].map((id) => refOf.get(id) ?? id), heldWhy: "tier 6 or 7: your standard's floor reads every likelihood, so each was closed as won't do, held below upkeep's floor until a finder meets it again and reopens it" }
            : {}),
          ...(drop.length > 0 ? { belowFloor: drop.map((id) => refOf.get(id) ?? id), why: "tier 6 or 7 at rare or unseen: below your standard's floor, so never ordered; each expires after 21 days below it unless it is edited or an open todo needs it" } : {}),
          ...(unscored.length > 0
            ? { unscored, next: "give every entry a tier and likelihood: an order with an unscored entry is taken as written, sequenced and dropped by nothing" }
            : {}),
          ...(weighs && unscored.length === 0 && !heads && order.some((o) => o.heads)
            ? { heads: "your accepted standard sets no closing-window rule, so `heads` moved nothing and each tier is sequenced as your standard sets" }
            : {}),
          ...(weighs ? {} : { floor: "your accepted standard sets no floor yet, so nothing is marked below it and each tier stays in your order" }),
          scored: scores.length,
          at: record.createdAt,
        });
      },
    ),
    defTool(
      "check_incident",
      `Record your check of an open incident: whether what it reports as live and broken is still so, and one line on why (at most ${WHY_MAX} characters) — why it goes first, or why you judge it no longer live. You change nothing on the filer's behalf: an incident you judge no longer live stays marked, and the filer is asked at once whether to clear it (outside the daily batch, since a false incident jumps everything). One a part of afk filed (the lander, the journey recorder and their kin, but not the still taker) is yours to judge, since there is nobody else to ask; one with no filer at all is yours to put to the user. Refused until your Balance standard is accepted.`,
      {
        ref: z.string().min(1),
        live: z.boolean().describe("Still live and broken now"),
        why: z.string().min(1).max(WHY_MAX),
      },
      async ({ ref, live, why }) => {
        await requireStandard(productId);
        const todo = await openTodoHere(productId, ref);
        if (!todo.incidentAt) throw new Error(`${todo.ref} is not marked an incident`);
        const check = await recordIncidentCheck(productId, todo.id, sessionId, live, why);
        if (live) return JSON.stringify({ ref: todo.ref, live, at: check.createdAt });
        if (partFiled(todo)) {
          // A part of afk filed it (AFK-13476): nobody else can be asked, so it is the lead's own.
          await recordOwnAsks(productId, sessionId, [{ todo, kind: "incident", why }], `incident:${check.id}`);
          return JSON.stringify({ ref: todo.ref, live, at: check.createdAt, filer: null, judge: [todo.ref], next: `${PART_FILED_NEXT} Clear the mark (update_todo's \`incident: null\`) or leave it, then answer with answer_stale.` });
        }
        if (!todo.creatorSessionId) {
          return JSON.stringify({
            ref: todo.ref,
            live,
            at: check.createdAt,
            filer: null,
            next: "Nobody filed it: put it to the user on one ask_questions card, then record their answer with answer_stale.",
          });
        }
        const { asked, judge } = await sendToFilers(
          productId,
          sessionId,
          new Map([[todo.creatorSessionId, [{ todo, kind: "incident" as const, why }]]]),
          `incident:${check.id}`,
        );
        return JSON.stringify({
          ref: todo.ref,
          live,
          at: check.createdAt,
          askedFiler: asked.length > 0,
          ...(judge.length > 0 ? { judge, next: `The filer can't be woken, so whether it stays an incident is yours to judge: clear the mark (update_todo's \`incident: null\`) or leave it, then answer with answer_stale.` } : {}),
        });
      },
    ),
    defTool(
      "ask_filers",
      `Ask whoever filed each todo about it, changing nothing yourself. \`stale\`: whether a todo that has sat unmoved for about two weeks, or that a landing or a delivered or dropped epic touched, still applies — say in \`why\` what makes you ask (at most ${WHY_MAX} characters). \`wait\`: ask the filer to set a wait (update_todo's \`wait\`) where the condition is only written in prose — say which wait in \`why\`. \`stuck\`: ask the filer of a todo read_upkeep lists under \`stuck\` whether the filer will move what blocks it, re-date it or close it — say the leaf and why in \`why\`; an answer quiets the todo for a week. The platform groups them by filer and sends each filer one batch, which it answers with answer_stale; each filer gets at most one batch a day, so name every todo for a filer in one call, and a filer already asked today is refused (ask tomorrow). Todos a part of afk filed (the lander, the journey recorder and their kin, but not the still taker, whose stills are the user's) come back as \`judge\`, since there is nobody else to ask and a single todo is your own call. Todos nobody filed at all come back as \`forUser\`: put them to the user on one ask_questions card, then record each answer with answer_stale. Todos whose filer can't be woken — gone from the store, with no conversation to resume, or a role switched off — come back as \`judge\`, and so, in read_upkeep, do those whose filer fails to revive: they are yours to judge, never the user's. Refused until your Balance standard is accepted.`,
      {
        todos: z
          .array(z.object({ ref: z.string().min(1), kind: z.enum(["stale", "wait", "stuck"]), why: z.string().min(1).max(WHY_MAX) }))
          .min(1)
          .max(100),
      },
      async ({ todos }) => {
        await requireStandard(productId);
        const now = new Date();
        // Two days back: the installation's day can be longer than 24 hours.
        const asks = await listStaleAsks(productId, dayBefore(new Date(now.getTime() - 24 * 3_600_000)));
        const askedToday = filersAskedToday(asks, now);
        const { byFiler, forUser, own, refused } = await sortAsks(productId, todos, askedToday);
        const { asked, judge } = await sendToFilers(productId, sessionId, byFiler, `day:${boardDay(now)}`);
        if (own.length > 0) await recordOwnAsks(productId, sessionId, own, `day:${boardDay(now)}`);
        judge.push(...own.map((o) => o.todo.ref));
        let userAsks: StaleAsk[] = [];
        if (forUser.length > 0 && !askedToday.has(null)) {
          userAsks = await recordStaleAsks(
            productId,
            sessionId,
            await Promise.all(
              forUser.map(async (u) => ({
                todoId: (await getTodo(u.ref))!.id,
                filerSessionId: null,
                batch: `day:${boardDay(now)}`,
                kind: u.kind as StaleAskKind,
                why: u.why,
              })),
            ),
          );
        }
        return JSON.stringify({
          asked: [...byFiler.values()].flat().filter((i) => asked.some((a) => a.todoId === i.todo.id)).map((i) => i.todo.ref),
          ...(refused.length > 0 ? { refused, why: "their filers already had today's batch: ask tomorrow" } : {}),
          ...(judge.length > 0 ? { judge, judgeNext: own.length > 0 ? `${PART_FILED_NEXT} ${JUDGE_NEXT}` : JUDGE_NEXT } : {}),
          ...(asked.length > 0 ? { revives: "a filer whose revive fails to start comes back in read_upkeep's `judge` within a minute: read it again before you finish" } : {}),
          ...(forUser.length > 0
            ? userAsks.length > 0
              ? { forUser, next: "put these to the user on one ask_questions card, then record each answer with answer_stale" }
              : { forUser, refusedForUser: "the user already had today's batch: ask tomorrow" }
            : {}),
        });
      },
    ),
  ];
}

/**
 * Whether a filer can write, and read, a todo it filed (AFK-5068): a session
 * of another client, with no editing grant on the todo's product, can do
 * neither, so it answers the Delivery lead as the todo stands and the lead
 * makes the act its answer names.
 */
export async function filerReachOf(filerSessionId: string, todo: Pick<Todo, "ref" | "productId" | "creatorSessionId">): Promise<{ write: boolean; read: boolean }> {
  const caller = await callerFor(filerSessionId);
  const place = await placeOf({ productId: todo.productId });
  const write = await mayEdit(caller, place, { what: `Asked about todo ${todo.ref}` }, todo.creatorSessionId);
  return { write, read: write || (await mayRead(caller, place, { what: `Asked about todo ${todo.ref}` })) };
}

/**
 * A filer's answer to the Delivery lead (AFK-1189), behind `answer_stale`:
 * the newest open ask about this todo, answered by the session it went to,
 * or by a live session of the same role on the same product standing in for
 * it, or — for a todo nobody filed, which the user is asked about — by the
 * product's Delivery lead recording the user's answer, or — for a filer that
 * can't be woken (AFK-1349) — by the Delivery lead judging it as its filer
 * would. `no_longer` needs the todo closed first, from the filer acting on
 * its own todo and from the Delivery lead acting on a dead filer's alike —
 * except from a filer that can't write the todo (AFK-5068), whose
 * `no_longer` or `changed` names the act in its line for the Delivery lead
 * to make. The Delivery lead says it made it with the same call, once no
 * ask about the todo is open.
 */
export async function answerStale(sessionId: string, ref: string, answer: StaleAnswer, line: string): Promise<string> {
  const { openStaleAsk, answerStaleAsk, markActed } = await import("../store/bound/delivery-lead");
  const { getSession } = await import("../store/bound/sessions");
  const todo = await getTodo(ref);
  if (!todo) throw new Error(`no todo ${ref}`);
  const ask = await openStaleAsk(todo.id);
  const me = await getSession(sessionId);
  const leadOf = (productId: string) => me?.job === "delivery_lead" && me.altitude === "product" && me.attachId === productId;
  if (!ask) {
    // The Delivery lead saying it made the act a filer that can't write asked of it (AFK-5068).
    const acted = leadOf(todo.productId) ? await markActed(todo.id, sessionId) : [];
    if (acted.length > 0) return JSON.stringify({ ref: todo.ref, acted: acted.map((a) => ({ answer: a.answer, line: a.answerLine, filer: a.answeredBySessionId })) });
    throw new Error(`nothing about ${todo.ref} is out with you: the Delivery lead has no open question about it`);
  }
  const filer = ask.filerSessionId ? await getSession(ask.filerSessionId) : null;
  const isLead = leadOf(ask.productId);
  const standsIn =
    !!me && !!filer && isRoleJob(filer.job) && me.job === filer.job && me.altitude === "product" && me.attachId === filer.attachId;
  const mine = ask.filerSessionId === sessionId || standsIn;
  // A dead filer's ask (AFK-1349) is the Delivery lead's to judge, and
  // its answer is recorded as the lead's own.
  const judges = isLead && !mine && ask.filerSessionId !== null && (await deadFilerWhy(ask)) !== null;
  if (!mine && !judges && !(isLead && ask.filerSessionId === null)) {
    throw new Error(`the Delivery lead asked ${todo.ref}'s filer, not you`);
  }
  // A filer that can't write the todo answers it as it stands (AFK-5068).
  const leadActs = mine && answer !== "applies" && !(await filerReachOf(sessionId, todo)).write;
  if (mine && !leadActs && answer === "no_longer" && todo.state === "open") {
    throw new Error(`${todo.ref} is still open: close it first with close_todo, outcome wont_do, then answer no_longer`);
  }
  if (judges && answer === "no_longer" && todo.state === "open") {
    throw new Error(`${todo.ref} is still open: close it first with close_todo — wont_do, or done where the work already exists — with what superseded it written in the body, then answer no_longer`);
  }
  const answered = await answerStaleAsk(ask.id, answer, line, sessionId, undefined, leadActs);
  if (!answered) throw new Error(`${todo.ref}'s question was answered a moment ago`);
  return JSON.stringify({
    ref: todo.ref,
    answer,
    at: answered.answeredAt,
    ...(leadActs ? { leadActs: `you can't write ${todo.ref}, so the Delivery lead makes the act your line names and records it as your answer` } : {}),
  });
}
