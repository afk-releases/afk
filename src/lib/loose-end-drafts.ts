import { CARD_ANSWERS, type DeferredQuestion, type DraftedTodo, type StoredProposal } from "./domain/cards";
import { type Product } from "./domain/products";
import { type Todo, BY_PLATFORM, bySession } from "./domain/todos";
import { DRAFTED_TODO_CARD } from "./transcript";
import { formatDay } from "./scheduled";
import { dayKey } from "./board-calendar";
import type { DraftSpec } from "./question-types";
import { FILING_FLOOR_CLOSER, heldAtFilingFloor, heldBody } from "./filing-floor";
import { fitOnPlan, prefixOf } from "./title-cut";

/**
 * A loose end handed off as a drafted todo (AFK-1162, settled with AFK-1161).
 *
 * A Do brought its loose ends out after landing and before it closed, and on
 * a product with no product manager it could file one only on the user's yes.
 * So it parked with its work already on main, and every todo that needed it
 * waited on an Inbox answer that could not change what landed: AFK-992 held
 * three todos for 44 hours that way, the user having answered 22 of them
 * earlier. A loose end that only asks whether to file something now goes as
 * a draft, and the Do closes at landing.
 *
 * From there the platform carries it, and no Do is revived for any of it:
 *
 *  - the session that drew the todo sees it first, as a held row, and its
 *    answer — a home, or `mine now` — is written into the closed todo's body
 *    as one dated, attributed line, since the Do is no longer there to write
 *    it in its closing body;
 *  - `not mine`, or an origin that stops without settling it, files the
 *    draft as written, unplaced, as does a todo nobody drew (`fileDraft`,
 *    AFK-1578): filing starts nothing until the Roadmap places it, so the
 *    user's yes on each protected nothing, and a third of the questions
 *    stored for them in the week to 17 Oct were that yes;
 *  - a draft naming another product is the one still put to the user, as a
 *    stored card in their Inbox (`storeDraftCard`), since work beyond the
 *    asker's product stays theirs to take: their Accept files it as written,
 *    its first line naming who accepted it, and a Decline is written into
 *    the closed body with its reason (`settleDraftAnswer`).
 *
 * The epic it is filed into is the origin's alone to say (AFK-1337, and
 * since AFK-2929 the Do names none): found work goes to upkeep, and only an
 * exploration's or the product manager's forward names an epic, where the
 * epic would be undelivered without it. The card the user accepts carries
 * that.
 *
 * The filed todo is an agent's (`creator` says whose words the body is, and
 * these are the Do's), filed by the Do that drafted it, so a later Do on it
 * asks that finder its questions as it would have.
 */

/** The drafted todo a stored card carries, or null where the card is anything else. */
export function draftOf(card: StoredProposal | null | undefined): DraftedTodo | null {
  if (!card || card.tool !== DRAFTED_TODO_CARD) return null;
  const p = card.proposal as Partial<DraftedTodo>;
  if (typeof p.title !== "string" || typeof p.productId !== "string") return null;
  return {
    title: p.title,
    body: typeof p.body === "string" ? p.body : "",
    productId: p.productId,
    product: typeof p.product === "string" ? p.product : "",
    epic: typeof p.epic === "string" ? p.epic : null,
    epicTitle: typeof p.epicTitle === "string" ? p.epicTitle : null,
    finding: typeof p.finding === "string" ? p.finding : "",
    from: typeof p.from === "string" ? p.from : "",
    tier: typeof p.tier === "number" ? p.tier : null,
    ...(p.made === true ? { made: true } : {}),
  };
}

/** Whether a stored question is a drafted loose end, which outlives its todo's close. */
export function isDraftCard(q: { card?: StoredProposal | null }): boolean {
  return draftOf(q.card) !== null;
}

/**
 * Resolve a Do's draft against the store as it is handed off, so a bad
 * product is refused while the Do can still fix it, never at the user's
 * Accept. `product_id` takes an id or a product's exact name, as
 * `ask_questions`' `product` does; left out, it is the Do's own. It carries
 * no epic (AFK-2929): the origin's forward is the only thing that names one.
 */
export async function draftedTodo(
  spec: DraftSpec,
  finding: string,
  from: Todo,
): Promise<DraftedTodo> {
  const { getProduct, listProducts } = await import("./store/bound/products");
  let product: Product | null = await getProduct(spec.product_id ?? from.productId);
  if (!product && spec.product_id) {
    product = (await listProducts()).find((p) => p.name === spec.product_id) ?? null;
  }
  if (!product) throw new Error(`a draft names no product ${spec.product_id} — call list_products for the ids`);
  return {
    title: spec.title.trim(),
    body: (spec.body ?? "").trim(),
    productId: product.id,
    product: product.name,
    epic: null,
    epicTitle: null,
    finding,
    from: from.ref,
    tier: spec.tier ?? null,
  };
}

/**
 * A held question made a drafted loose end (AFK-5298): its todo closed before
 * the role it was held for answered, so it would otherwise reach nobody. Its
 * own words are the finding and the body, its opening sentence the title
 * after the work of answering it, and it is marked made, so a forward puts
 * it to the user and nothing files it unasked.
 */
export function madeDraft(q: Pick<DeferredQuestion, "question" | "options">, from: Pick<Todo, "ref">, product: Pick<Product, "id" | "name">): DraftedTodo {
  const opening = q.question.trim().split(/(?<=[.?!])\s|\n/)[0].trim();
  // The work, then the question, cut by Plan's row on the product the todo was on (AFK-11295).
  const title = fitOnPlan("Answer a closed Do's question: ", opening, "", prefixOf(from.ref));
  const options = q.options.map((o) => o.label).join("; ");
  return {
    title,
    body: `${q.question.trim()}${options ? `\n\nThe options it offered: ${options}.` : ""}\n\n${from.ref}'s Do put this to a role as a question, and ${from.ref} closed before the role answered it, so afk made this todo from its words.`,
    productId: product.id,
    product: product.name,
    epic: null,
    epicTitle: null,
    finding: q.question,
    from: from.ref,
    tier: null,
    made: true,
  };
}

/**
 * What a drafted card asks, in the platform's words rather than the Do's
 * (AFK-1282): the only thing Accept and Decline answer. A Do writes its
 * loose end for whoever it thinks reads it first, and AFK-962's reached the
 * user asking "Is it yours, or already filed?" — so the row's snippet, the
 * pane's heading and the stored question are this, whoever wrote the draft.
 */
export function draftAsk(draft: Pick<DraftedTodo, "from" | "product">): string {
  return `${draft.from} found this. File it as a todo on ${draft.product}?`;
}

/**
 * A Do's finding as the card shows it (AFK-1282): what it found, without the
 * question it closed on, which asked whoever it expected to read it — an
 * origin's *Mine now / Not mine / Already belongs* — where the card asks
 * only whether to file. Only closing questions go; a finding that is
 * nothing but questions is kept as written.
 */
export function findingOf(text: string): string {
  let kept = text.trimEnd();
  while (kept.endsWith("?")) {
    const before = kept.slice(0, -1);
    // The end of the sentence before the question: its stop, or a line break.
    let stop = 0;
    for (const m of before.matchAll(/[.!?:](?=\s)|\n/g)) stop = m.index + 1;
    kept = before.slice(0, stop).trimEnd();
  }
  return kept || text.trim();
}

/** The card's proposal for a draft. */
export function draftCard(draft: DraftedTodo): StoredProposal {
  return { tool: DRAFTED_TODO_CARD, proposal: { ...draft } };
}

/**
 * Put a draft in the user's Inbox as a stored card (AFK-1162): one card,
 * asking whether to file it (`draftAsk`), its finding shown as what was
 * found (`findingOf`), Accept and Decline as its answers. Both are framed
 * here, the one door into the user's Inbox, so a draft sent straight there
 * and one an origin sent on with `not mine` read alike (AFK-1282). Where it
 * came by the origin, its forward's line goes on the card as the origin's
 * why.
 */
export async function storeDraftCard(args: {
  productId: string;
  todoId: string;
  sessionId: string;
  header: string | null;
  card: StoredProposal;
  forwardedBy?: string | null;
  why?: string | null;
}): Promise<DeferredQuestion> {
  const draft = draftOf(args.card);
  if (!draft) throw new Error("a drafted loose end's card carries no draft");
  const { deferQuestion } = await import("./store/bound/deferred-questions");
  return await deferQuestion({
    productId: args.productId,
    todoId: args.todoId,
    sessionId: args.sessionId,
    question: draftAsk(draft),
    header: args.header ?? "Loose end",
    options: [{ label: CARD_ANSWERS.accept }, { label: CARD_ANSWERS.decline }],
    card: draftCard({ ...draft, finding: findingOf(draft.finding) }),
    forwardedBy: args.forwardedBy ?? null,
    why: args.why ?? null,
  });
}

/** The line a draft's fate leaves on the closed todo's body: dated, and saying who. */
export function afterCloseLine(draft: Pick<DraftedTodo, "title">, said: string, now = new Date()): string {
  return `**After close, ${formatDay(dayKey(now))}:** the loose end handed off as ${JSON.stringify(draft.title)} — ${said}`;
}

/** Append that line to the todo the draft came from. */
export async function noteOnClosedTodo(todoId: string | null, draft: Pick<DraftedTodo, "title">, said: string): Promise<void> {
  if (!todoId) return;
  const { appendTodoBody } = await import("./store/bound/todo-writes");
  await appendTodoBody(BY_PLATFORM, todoId, afterCloseLine(draft, said));
}

/** What a held draft's forward became (AFK-11193): filed, held below upkeep's floor or not, or a Loose end in the user's Inbox. */
export type HeldDraftFate = { filed: string; floor?: true } | { inbox: true };

/**
 * What the origin's settling of a held draft leaves behind (AFK-1162). A
 * home or `mine now` is written into the closed body as the origin's answer;
 * a forward — `not mine`, or the backstop's "stopped without settling it" —
 * files the draft, or puts it in the user's Inbox, and says which. The held
 * row is claimed told either way: no Do is there to hear it.
 */
export async function settleHeldDraft(
  row: DeferredQuestion,
  settled: {
    by: string;
    forwarded: boolean;
    mine: boolean;
    answer: string | null;
    why: string | null;
    /** The epic the origin's forward named (AFK-1337), resolved; null or absent for none, so upkeep (AFK-2929). */
    epic?: { ref: string; title: string } | null;
  },
): Promise<HeldDraftFate | null> {
  const draft = draftOf(row.card);
  if (!draft || !row.card || !row.todoId || !row.productId) return null;
  const { markDeferredSpent } = await import("./store/bound/deferred-questions");
  await markDeferredSpent(row.id);
  // One the platform made from a question's words (AFK-5298) is the user's to file or decline.
  if (settled.forwarded && !draft.made && !beyondItsProduct(draft, row.productId)) {
    // Never the Do's own (AFK-2929): a draft stored before it named one too.
    const epic = settled.epic?.ref ?? null;
    const why = settled.why ? ` (${settled.why})` : "";
    const filed = await fileDraft({ ...draft, epic }, row.sessionId, row.todoId, `after ${settled.by} sent it on${why}`);
    return { filed: filed.ref, ...(filed.state === "closed" ? { floor: true as const } : {}) };
  }
  if (settled.forwarded) {
    await storeDraftCard({
      productId: row.productId,
      todoId: row.todoId,
      sessionId: row.sessionId,
      header: row.header,
      card: draftCard({ ...draft, epic: settled.epic?.ref ?? null, epicTitle: settled.epic?.title ?? null }),
      forwardedBy: settled.by,
      why: settled.why,
    });
    return { inbox: true };
  }
  const why = settled.why ? ` (${settled.why})` : "";
  await noteOnClosedTodo(
    row.todoId,
    draft,
    settled.mine
      ? `${settled.by} took it over (\`mine now\`)${why}: filing, declining or asking about it is now ${settled.by}'s, and read_todo ${settled.by} lists what it filed.`
      : `${settled.by} says it already has a home: ${settled.answer ?? "no answer given"}${why}. Nothing was filed.`,
  );
  return null;
}

/**
 * The user's answer to a draft's card (AFK-1162): Accept files the draft as
 * written, Decline files nothing. Either is written into the closed body, and
 * the card is spent and claimed told, so nothing revives the Do that drafted
 * it. Returns the filed todo, or null for a Decline.
 */
export async function settleDraftAnswer(q: DeferredQuestion): Promise<Todo | null> {
  const draft = draftOf(q.card);
  if (!draft) return null;
  const db = { ...(await import("./store/bound/deferred-questions")), ...(await import("./store/bound/epics")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")) };
  await db.markDeferredSpent(q.id);
  const who = q.answeredBy?.name ?? "the user";
  if (!(q.labels ?? []).includes(CARD_ANSWERS.accept)) {
    await noteOnClosedTodo(q.todoId, draft, `${who} declined it${q.typed ? `: ${q.typed}` : ""}. Nothing was filed.`);
    return null;
  }
  if (!(await db.spendDeferredCard(q.id))) return null;
  return await fileDraft(draft, q.sessionId, q.todoId, `on ${who}'s Accept`, `${who} accepted it`);
}

/**
 * Whether a draft names a product other than the one its Do worked on — the
 * one draft still put to the user (AFK-1578), since work beyond the asker's
 * own product is theirs to take on.
 */
export function beyondItsProduct(draft: Pick<DraftedTodo, "productId">, productId: string): boolean {
  return draft.productId !== productId;
}

/**
 * File a draft as written (AFK-1162, AFK-1578): unplaced, filed by the Do that
 * drafted it, in the epic its origin's forward named where one did, and
 * otherwise in upkeep, where it waits for the Delivery lead to order it. Its first line says who found it and how it came to be
 * filed, and the closed todo it came from is told its ref.
 */
export async function fileDraft(
  draft: DraftedTodo,
  sessionId: string,
  fromTodoId: string | null,
  how: string,
  said = how,
): Promise<Todo> {
  const db = { ...(await import("./store/bound/epics")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")) };
  const day = formatDay(dayKey(new Date()));
  const opening = `Filed by ${draft.from} ${how}, ${day}.`;
  const epic = draft.epic ? await db.getEpic(draft.epic) : null;
  // A tier 6 or 7 draft bound for upkeep is held at its filing floor (AFK-4686).
  const product = await db.getProduct(draft.productId);
  const held = !!product && heldAtFilingFloor(product, { tier: draft.tier, epic: !!epic });
  const body = draft.body ? `${opening}\n\n${draft.body}` : opening;
  const by = bySession(sessionId);
  // In the filing's own transaction, so its history's filing entry names the epic and the hold (AFK-3142).
  const { todo } = await db.createTodoWith(
    [draft.productId, draft.title, { creator: "agent", sessionId }, held ? heldBody(draft.tier!, body) : body, null],
    epic || held
      ? async (todo) => {
          if (epic) await db.setTodoEpic(by, todo.id, epic.id);
          if (held) await db.setTodoState(by, todo.id, "closed", "wont_do", FILING_FLOOR_CLOSER);
        }
      : null,
  );
  if (held) {
    await noteOnClosedTodo(fromTodoId, draft, `${said}, filed as ${todo.ref}, closed below upkeep's filing floor (tier ${draft.tier}) until it is seen again.`);
    return (await db.getTodo(todo.id)) ?? todo;
  }
  await noteOnClosedTodo(fromTodoId, draft, `${said}, filed as ${todo.ref}.`);
  return todo;
}
