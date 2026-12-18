import { listOpenHoldsIn, todosByIds, todoPeople } from "../store/bound/products";
import { personStates } from "../store/bound/teams";
import type { PersonState } from "../domain/person-state";
import { sessionsByIds } from "../store/bound/sessions";
import { supersededLine } from "../requests/supersede";
import { askStepsOf, isSentBack } from "../holds";
import { isIced } from "../icebox";
import { isScheduled } from "../scheduled";
import { todoReadingsFor } from "../todo-maps";
import type { InboxFrom, InboxItem, InboxSettled } from "../domain/activity";
import type { Actor } from "../domain/jobs";
import type { Product } from "../domain/products";
import type { ListedTodo } from "../domain/todos";
import { fresh, standingFor, doFrom, sessionFrom, plainSnippet, placesOf, type InboxReader } from "./shared";

/**
 * Open asks on live products, iced, scheduled and sent-back ones aside, each
 * with its row for I2's pane. A sent-back ask (AFK-864) waits on its asker,
 * not on you, until it is raised again; then it arrives anew, dated by its
 * raising, so it reads unread.
 */
async function askItems(products: Product[], storedAsks: Map<string, number>): Promise<InboxItem[]> {
  const asks = (await listOpenHoldsIn(products.map((p) => p.id))).filter(
    (t) => t.hold === "ask" && !isIced(t) && !isScheduled(t) && !isSentBack(t),
  );
  if (asks.length === 0) return [];
  // An ask is a hold, outside every order, so its reading's placing is NO_PLACING (AFK-1184).
  const [readings, froms, states] = await Promise.all([
    todoReadingsFor(asks, { asks: storedAsks }),
    askFroms(asks, products),
    personStates(asks.map((t) => t.id)),
  ]);
  const items: InboxItem[] = [];
  for (const t of asks) {
    const product = products.find((p) => p.id === t.productId)!;
    // Where its person stands (AFK-14300), but on a click op, which takes no state.
    const person = t.clickOp ? undefined : states.get(t.id);
    items.push(standingFor({
      ...fresh(),
      key: `ask:${t.id}`,
      kind: "ask",
      ref: t.ref,
      title: t.title,
      product: { id: product.id, name: product.name },
      client: null,
      from: froms.get(t.id)!,
      subject: t.title,
      // A click op leads with its effect (AFK-10219), an ask with its first step.
      snippet: plainSnippet(t.clickOp ? t.clickOp.effect : (askStepsOf(t)[0]?.text ?? "")),
      at: toldAt(t.askRaisedAt ?? t.createdAt, person),
      due: t.askDue,
      ask: { todo: t, product: { id: product.id, name: product.name }, ...readings[t.ref], ...(person ? { person } : {}) },
    }, t.id));
  }
  return items;
}

/** An Ask's time: its raising, or later, when afk told whoever set its state that it is back to On it (AFK-14300), which reads it unread. */
function toldAt(raised: string, person: PersonState | undefined): string {
  const told = person?.told?.at;
  return told && told > raised ? told : raised;
}

/**
 * Who each ask is from: the session that filed it, by the same rules as a
 * question's asker — almost always its product's ops manager. One filed by
 * hand, or by a session since gone, is from its product.
 */
export async function askFroms(asks: ListedTodo[], products: Product[]): Promise<Map<string, InboxFrom>> {
  const filers = await sessionsByIds(asks.flatMap((t) => (t.creatorSessionId ? [t.creatorSessionId] : [])));
  const [places, filerTodos] = await Promise.all([
    placesOf([...filers.values()]),
    todosByIds([...filers.values()].filter((s) => s.altitude === "todo").map((s) => s.attachId)),
  ]);
  const productName = new Map(products.map((p) => [p.id, p.name]));
  const out = new Map<string, InboxFrom>();
  for (const t of asks) {
    const filer = t.creatorSessionId ? filers.get(t.creatorSessionId) : undefined;
    const own = productName.get(t.productId) ?? "";
    const todo = filer?.altitude === "todo" ? filerTodos.get(filer.attachId) : undefined;
    out.set(
      t.id,
      todo
        ? doFrom(todo.ref, productName.get(todo.productId) ?? own)
        : filer
          ? sessionFrom(filer, places.get(filer.id) ?? own)
          : { lead: own, trail: null },
    );
  }
  return out;
}

/**
 * Who closed each of these todos, as History names them (AFK-790): a
 * closing session by its From, as its row would name it.
 */
export async function closerNamesOf(sessionIds: string[], productOf: Map<string, { id: string; name: string }>): Promise<Map<string, string>> {
  if (sessionIds.length === 0) return new Map();
  const sessions = await sessionsByIds(sessionIds);
  const [places, todos] = await Promise.all([
    placesOf([...sessions.values()]),
    todosByIds([...sessions.values()].filter((s) => s.altitude === "todo").map((s) => s.attachId)),
  ]);
  const out = new Map<string, string>();
  for (const s of sessions.values()) {
    const todo = s.altitude === "todo" ? todos.get(s.attachId) : undefined;
    const from = todo ? doFrom(todo.ref, productOf.get(todo.productId)?.name ?? "") : sessionFrom(s, places.get(s.id) ?? "");
    out.set(s.id, from.trail ? `${from.lead} ${from.trail}` : from.lead);
  }
  return out;
}

/**
 * How an ask left, and by whom (AFK-790): done or closed by you, by its
 * check, or by the session that closed it; declined by you, or sent back
 * to its asker (AFK-864); or put by for later. One closed
 * before closes were recorded says only how.
 */
export function askSettled(
  t: ListedTodo & { sentBackReason?: string | null },
  closedBy: string | null = null,
  names: Map<string, string> = new Map(),
  asker?: InboxFrom,
  /** The person who closed it (AFK-1040), named in place of "you". */
  closer: Actor | null = null,
): InboxSettled {
  if (isSentBack(t)) return sentBackSettled(t, asker);
  if (t.state === "closed") {
    const how = t.outcome === "wont_do" ? "Closed as won't do" : "Done";
    // Won't do on an ask is a decline, with a reason its asker was told (AFK-864).
    if (closedBy === "user" && closer) return { how: t.outcome === "wont_do" ? "Declined" : how, by: closer, at: t.closedAt, then: "" };
    if (closedBy === "user" && t.outcome === "wont_do") return { how: "Declined by you", at: t.closedAt, then: "" };
    if (closedBy === "user") return { how: `${how} by you`, at: t.closedAt, then: "" };
    if (closedBy === "check") return { how, at: t.closedAt, then: ": the check passed" };
    if (closedBy) return { how: `Closed${t.outcome === "wont_do" ? " as won't do" : ""} by ${names.get(closedBy) ?? "a session"}`, at: t.closedAt, then: "" };
    return { how, at: t.closedAt, then: "" };
  }
  if (isIced(t)) return { how: "Iced", at: null, then: "" };
  if (isScheduled(t)) return { how: "Scheduled for later", at: null, then: "" };
  return { how: "No longer an ask", at: null, then: "" };
}

/** What History's row says of how an ask left: "Superseded by ACME-160, a request to Payments platform" where a request took its place (AFK-14303), else as `askSettled` says it. */
async function rowSettled(t: ListedTodo, ctx: SettledContext): Promise<InboxSettled> {
  const superseded = t.state === "closed" ? ctx.superseded.get(t.id) : undefined;
  if (superseded) return { how: supersededLine(superseded), at: t.closedAt, then: "" };
  return askSettled(t, ctx.closers.get(t.id) ?? null, ctx.closerNames, ctx.filers.get(t.id), (await todoPeople(t.id))?.closedBy ?? null);
}

/** What a settled row reads beside the ask: who closed each, by name, and who filed it. */
type SettledContext = Pick<Parameters<NonNullable<InboxReader["settled"]>["row"]>[3], "closers" | "closerNames" | "filers" | "superseded">;

/** Sent back to its asker (AFK-864): who it went to, the step it went wrong at (AFK-10869), and the user's reason. */
function sentBackSettled(t: ListedTodo & { sentBackReason?: string | null }, asker?: InboxFrom): InboxSettled {
  const to = asker ? (asker.trail ? `${asker.lead} ${asker.trail}` : asker.lead) : "the asker";
  const step = t.sentBackStep === null ? "" : `, at step ${t.sentBackStep}`;
  return { how: `Sent back to ${to}`, at: t.sentBackAt, then: `${step}${t.sentBackReason ? `: ${t.sentBackReason}` : ""}` };
}

/** Open asks, and how each left. */
export const askReader: InboxReader = {
  open: (ctx) => askItems(ctx.products, ctx.asks),
  settled: {
    key: "ask",
    row: async (_row, id, base, ctx) => {
      const t = ctx.todos.get(id);
      const product = t ? ctx.productOf.get(t.productId) : undefined;
      if (!t || !product) return null;
      return {
        ...base,
        kind: "ask",
        ref: t.ref,
        title: t.title,
        product,
        client: null,
        from: ctx.filers.get(t.id) ?? { lead: product.name, trail: null },
        subject: t.title,
        snippet: plainSnippet(askStepsOf(t)[0]?.text ?? ""),
        settled: await rowSettled(t, ctx),
      };
    },
  },
};
