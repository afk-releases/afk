import { waitingByEyeChecks, getByEyeCheck } from "../store/bound/by-eye";
import { acceptancesOfRecordings, getLetThrough, journeysWaiting, letThroughsWaiting, redirectsOf, todoJourneysWaiting } from "../store/bound/journey-answers";
import { recordingsOf, todoRecordingsOf } from "../store/bound/journey-recordings";
import { getJourney, acceptancesOf } from "../store/bound/journeys";
import { getTodo, todosByIds } from "../store/bound/products";
import { stillsWaiting, getStill, answerOf, stillsOfTodos } from "../store/bound/stills";
import type { InboxItem, InboxSettled } from "../domain/activity";
import type { Actor } from "../domain/jobs";
import type { Product } from "../domain/products";
import { fresh, roleFrom, plainSnippet, type InboxReader } from "./shared";
import { recordedAgainAt } from "../let-throughs-read";
import { recordedLine } from "../journey-words";
import { byEyeSetUpNow } from "../by-eye-set-up";

/**
 * Each by-eye check waiting on a live product (AFK-1953), one statement for
 * them all: only what its row draws, since its pane reads the rest as it
 * opens (`GET /api/by-eye/<id>`). From reads "<product> UX manager".
 * Where the UX manager's set-up stands rides on it (AFK-11897): one read
 * more for a press still awaiting its stamp. A stamp, or a set-up that
 * ended without one, dates the item anew, so it is back at the top, unread,
 * and pushes as a new appearance (`inbox-push.ts`).
 */
async function byEyeItems(products: Product[], now: Date): Promise<InboxItem[]> {
  const named = new Map(products.map((p) => [p.id, p.name]));
  const items: InboxItem[] = [];
  for (const c of await waitingByEyeChecks()) {
    const name = named.get(c.productId);
    if (name === undefined) continue;
    const setUp = await byEyeSetUpNow(c, now);
    const back = setUp && setUp.state !== "being_set_up" && setUp.at > c.createdAt ? setUp.at : null;
    items.push({
      ...fresh(),
      key: `by_eye:${c.id}`,
      kind: "by_eye",
      ref: c.surfaceRef,
      title: c.title,
      product: { id: c.productId, name },
      client: null,
      from: roleFrom(name, "ux_manager"),
      subject: c.title,
      snippet: plainSnippet(c.question),
      at: back ?? c.createdAt,
      byEye: { id: c.id, environment: c.environment, ...(setUp ? { setUp } : {}) },
    });
  }
  return items;
}

/** How a settled by-eye check reads in History (AFK-1953). */
function byEyeSettled(c: { outcome: string | null; settledAt: string | null; note: string | null; settledBy: Actor | null }): InboxSettled {
  if (c.outcome === "accepted") return { how: "Checked on a device", at: c.settledAt, then: "", ...(c.settledBy ? { by: c.settledBy } : {}) };
  if (c.outcome === "redirected") return { how: "Redirected", at: c.settledAt, then: c.note ? `: ${c.note}` : "", ...(c.settledBy ? { by: c.settledBy } : {}) };
  if (c.outcome === "withdrawn") return { how: "Withdrawn by the UX manager", at: c.settledAt, then: c.note ? `: ${c.note}` : "" };
  return { how: "No longer needs you", at: null, then: "" };
}

/**
 * Each changed journey waiting on a person (AFK-1862): one item per journey,
 * keyed by it and dated by its newest recording, so a recording refreshes it
 * in place, unread again. It is there while that recording has neither an
 * acceptance nor a redirect, one statement for every product. From reads
 * "<product> journey", and its pane reads the rest from the journey's route.
 */
export async function journeyItems(products: Product[]): Promise<InboxItem[]> {
  const named = new Map(products.map((p) => [p.id, p.name]));
  const ids = products.map((p) => p.id);
  const [main, todos] = await Promise.all([journeysWaiting(ids), todoJourneysWaiting(ids)]);
  const items = main.flatMap((w) => {
    const name = named.get(w.productId);
    if (name === undefined) return [];
    return [journeyItem(w, { id: w.productId, name }, w.at)];
  });
  // A todo's recording before it lands (AFK-5505): an item of its own, beside the journey's.
  for (const w of todos) {
    const name = named.get(w.productId);
    if (name !== undefined) items.push(todoJourneyItem(w, { id: w.productId, name }, w.at));
  }
  return items;
}

/** A todo's recording of a journey, before the todo lands (AFK-5505): keyed by the journey and the todo, so a new recording for it refreshes it in place. */
export function todoJourneyItem(
  j: { journeyId: string; ref: string; title: string; recording: string; durationMs: number | null; sha: string | null; todo: { id: string; ref: string; title: string } },
  product: { id: string; name: string },
  at: string,
): InboxItem {
  return {
    ...journeyItem(j, product, at),
    key: `journey:${j.journeyId}:${j.todo.id}`,
    ref: j.todo.ref,
    snippet: `Recorded for ${j.todo.ref} at ${j.sha?.slice(0, 7) ?? "the branch"}, before it lands: ${j.todo.title}`,
    journey: { id: j.journeyId, ref: j.ref, recording: j.recording, durationMs: j.durationMs, todoRef: j.todo.ref },
  };
}

export function journeyItem(
  j: { journeyId: string; ref: string; title: string; recording: string; durationMs: number | null; reasons?: string[] },
  product: { id: string; name: string },
  at: string,
): InboxItem {
  return {
    ...fresh(),
    key: `journey:${j.journeyId}`,
    kind: "journey",
    ref: null,
    title: j.title,
    product,
    client: null,
    from: { lead: `${product.name} journey`, trail: null },
    subject: j.title,
    snippet: recordedLine(j.reasons ?? []) ?? "Recorded for you to accept",
    at,
    journey: { id: j.journeyId, ref: j.ref, recording: j.recording, durationMs: j.durationMs },
  };
}

/**
 * How a journey's stay in Needs you was settled, as History says it: the
 * answer given since it arrived, newest first — an Accept at its commit, or a
 * Redirect at a step and where the words went — else that it was retired, or
 * no longer needs you.
 */
export function journeySettled(
  arrivedAt: string,
  journey: { state: string; updatedAt: string },
  accepted: { version: string; at: string; by: Actor | null }[],
  redirected: { step: number; words: string; sentTo: string; at: string; by: Actor | null }[],
): InboxSettled {
  const since = (at: string) => at >= arrivedAt;
  const a = accepted.find((x) => since(x.at)) ?? null;
  const r = redirected.find((x) => since(x.at)) ?? null;
  if (a && (!r || a.at >= r.at)) return { how: "Accepted", ...(a.by ? { by: a.by } : {}), at: a.at, then: `, as recorded at ${a.version.slice(0, 7)}` };
  if (r) {
    const went = r.sentTo === "exploration" ? ", which started an exploration" : r.sentTo === "do" ? ", sent to the todo's Do" : ", sent to the product manager";
    return { how: `Redirected at step ${r.step}`, ...(r.by ? { by: r.by } : {}), at: r.at, then: `: ${r.words}${went}` };
  }
  if (journey.state === "retired") return { how: "Retired", at: journey.updatedAt, then: "" };
  return { how: "No longer needs you", at: null, then: "" };
}

/**
 * Each taken still waiting on a person (AFK-1866): one item per still, keyed
 * by it and dated by when it was taken, while nobody has answered it, one
 * statement for every product. A still taken at a todo's branch is keyed by
 * the todo and the repo instead, as a todo's recording is (AFK-7229), so
 * taking it again at a newer head refreshes the item in place, unread
 * again, and pushes nothing new. From reads "<product> still", its subject
 * is the todo's title, and its pane reads the rest from the still's route.
 */
async function stillItems(products: Product[]): Promise<InboxItem[]> {
  const named = new Map(products.map((p) => [p.id, p.name]));
  return (await stillsWaiting(products.map((p) => p.id))).flatMap((w) => {
    const name = named.get(w.productId);
    if (name === undefined) return [];
    return [stillItem(w, { id: w.productId, name }, w.at)];
  });
}

/** A still's item key: a branch still's by its todo and repo (AFK-7229), any other by the still. */
export function stillKey(s: { id: string; todoId: string; repoName: string; branch?: string | null }): string {
  return s.branch ? `still:${s.todoId}:${s.repoName}` : `still:${s.id}`;
}

function stillItem(
  s: { id: string; todoId: string; repoName: string; todoRef: string; todoTitle: string; line: string | null; sha?: string | null; branch?: string | null },
  product: { id: string; name: string },
  at: string,
): InboxItem {
  return {
    ...fresh(),
    key: stillKey(s),
    kind: "still",
    ref: s.todoRef,
    title: s.todoTitle,
    product,
    client: null,
    from: { lead: `${product.name} still`, trail: null },
    subject: s.todoTitle,
    snippet: s.branch ? `Taken at ${s.sha?.slice(0, 7) ?? "the branch"}, before ${s.todoRef} lands${s.line ? `: ${s.line}` : ""}` : (s.line ?? `Taken after ${s.todoRef} landed`),
    at,
    still: { id: s.id, todoRef: s.todoRef, line: s.line },
  };
}

/** How a still's stay in Needs you was settled, as History says it: its Accept at the commit, or its Redirect and where the words went. */
export function stillSettled(answer: { how: "accepted" | "redirected"; version: string | null; words: string | null; sentTo: string | null; at: string; by: Actor | null } | null): InboxSettled {
  if (!answer) return { how: "No longer needs you", at: null, then: "" };
  const by = answer.by ? { by: answer.by } : {};
  if (answer.how === "accepted") return { how: "Accepted", ...by, at: answer.at, then: answer.version ? `, as taken at ${answer.version.slice(0, 7)}` : "" };
  const went = answer.sentTo === "exploration" ? ", which started an exploration" : answer.sentTo === "do" ? ", sent to the todo's Do" : ", sent to the product manager";
  return { how: "Redirected", ...by, at: answer.at, then: `: ${answer.words ?? ""}${went}` };
}

/** By-eye checks waiting on a person (AFK-1953), and how each was settled. */
export const byEyeReader: InboxReader = {
  open: (ctx) => byEyeItems(ctx.products, ctx.now),
  settled: {
    key: "by_eye",
    row: async (_row, id, base, ctx) => {
      const c = await getByEyeCheck(id);
      const product = c ? ctx.productOf.get(c.productId) : undefined;
      if (!c || !product) return null;
      return {
        ...base,
        kind: "by_eye",
        ref: c.surfaceRef,
        title: c.title,
        product,
        client: null,
        from: roleFrom(product.name, "ux_manager"),
        subject: c.title,
        snippet: plainSnippet(c.question),
        settled: byEyeSettled(c),
        byEye: { id: c.id, environment: c.environment },
      };
    },
  },
};

/** Changed journeys waiting on a person (AFK-1862), and the answer each was given. */
export const journeyReader: InboxReader = {
  open: (ctx) => journeyItems(ctx.products),
  settled: {
    key: "journey",
    row: async (row, key, _base, ctx) => {
      // A todo's item is keyed `<journey>:<todo>` (AFK-5505).
      const [id, todoId] = key.split(":");
      const j = await getJourney(id);
      const product = j ? ctx.productOf.get(j.productId) : undefined;
      if (!j || !product) return null;
      if (todoId) return await todoJourneySettled(row.arrivedAt, j, todoId, product);
      const [recordings, accepted, redirected] = await Promise.all([recordingsOf(j.id, 20), acceptancesOf([j.id]), redirectsOf([j.id])]);
      // The recording it was answered on, else its newest, which the pane plays.
      const answered = accepted.find((a) => a.at >= row.arrivedAt)?.recording ?? redirected.find((d) => d.at >= row.arrivedAt)?.recording;
      const shown = recordings.find((r) => r.id === answered) ?? recordings.find((r) => r.state === "recorded");
      if (!shown) return null;
      const person = (id: string | null, name: string | null): Actor | null => (id && name ? { id, name } : null);
      return {
        ...journeyItem({ journeyId: j.id, ref: j.ref, title: j.title, recording: shown.id, durationMs: shown.durationMs, reasons: shown.reasons }, product, row.arrivedAt),
        unread: false,
        settled: journeySettled(
          row.arrivedAt,
          j,
          accepted.map((a) => ({ version: a.version, at: a.at, by: person(a.personId, a.personName) })),
          redirected.map((d) => ({ step: d.step, words: d.words, sentTo: d.sentTo, at: d.at, by: person(d.personId, d.personName) })),
        ),
      };
    },
  },
};

/** How a todo's item for a journey left Needs you (AFK-5505): its recording, and the answer given since it arrived. */
async function todoJourneySettled(arrivedAt: string, j: { id: string; ref: string; title: string; state: string; updatedAt: string }, todoId: string, product: { id: string; name: string }): Promise<InboxItem | null> {
  const [todo, recordings] = await Promise.all([getTodo(todoId), todoRecordingsOf(todoId)]);
  const mine = recordings.filter((r) => r.journeyId === j.id && r.state === "recorded");
  if (!todo || mine.length === 0) return null;
  const ids = mine.map((r) => r.id);
  const [accepted, redirected] = await Promise.all([acceptancesOfRecordings([j.id], ids), redirectsOf([j.id]).then((d) => d.filter((x) => ids.includes(x.recording)))]);
  const answered = accepted.find((a) => a.at >= arrivedAt)?.recording ?? redirected.find((d) => d.at >= arrivedAt)?.recording;
  const shown = mine.find((r) => r.id === answered) ?? mine[0];
  const person = (id: string | null, name: string | null): Actor | null => (id && name ? { id, name } : null);
  return {
    ...todoJourneyItem({ journeyId: j.id, ref: j.ref, title: j.title, recording: shown.id, durationMs: shown.durationMs, sha: shown.sha, todo: { id: todo.id, ref: todo.ref, title: todo.title } }, product, arrivedAt),
    unread: false,
    settled: journeySettled(
      arrivedAt,
      j,
      accepted.map((a) => ({ version: a.version, at: a.at, by: person(a.personId, a.personName) })),
      redirected.map((d) => ({ step: d.step, words: d.words, sentTo: d.sentTo, at: d.at, by: person(d.personId, d.personName) })),
    ),
  };
}

/** Taken stills waiting on a person (AFK-1866), and the answer each was given. */
export const stillReader: InboxReader = {
  open: (ctx) => stillItems(ctx.products),
  settled: {
    key: "still",
    row: async (row, id, _base, ctx) => {
      // A branch still's item is keyed `<todo>:<repo>` (AFK-7229): the still it was answered on since it arrived, else its newest.
      const split = id.indexOf(":");
      const st = split < 0 ? await getStill(id) : await branchStillShown(id.slice(0, split), id.slice(split + 1), row.arrivedAt);
      const product = st ? ctx.productOf.get(st.productId) : undefined;
      if (!st || !product) return null;
      const [todos, answer] = await Promise.all([todosByIds([st.todoId]), answerOf(st.id)]);
      const todo = todos.get(st.todoId);
      return {
        ...stillItem({ id: st.id, todoId: st.todoId, repoName: st.repoName, todoRef: st.todoRef, todoTitle: todo?.title ?? st.todoRef, line: st.line, sha: st.sha, branch: st.branch }, product, row.arrivedAt),
        unread: false,
        settled: stillSettled(
          answer && { how: answer.how, version: answer.version, words: answer.words, sentTo: answer.sentTo, at: answer.at, by: answer.personName ? { id: answer.personId, name: answer.personName } : null },
        ),
      };
    },
  },
};

/** Of a todo's stills taken at its branch in a repo, the one answered since its item arrived, else the newest taken (AFK-7229). */
async function branchStillShown(todoId: string, repoName: string, arrivedAt: string) {
  const taken = (await stillsOfTodos([todoId])).filter((s) => s.repoName === repoName && s.branch !== null && s.state === "taken" && s.takenAt !== null);
  if (taken.length === 0) return null;
  const answers = await Promise.all(taken.map(async (s) => ({ s, answer: await answerOf(s.id) })));
  const answered = answers.filter((a) => a.answer && a.answer.at >= arrivedAt).sort((a, b) => b.answer!.at.localeCompare(a.answer!.at))[0];
  return answered?.s ?? [...taken].sort((a, b) => b.takenAt!.localeCompare(a.takenAt!))[0];
}

/** A Do's ask to let a failed line through, as its item reads (AFK-5870). */
function letThroughItem(
  w: { id: string; kind: "journey" | "still"; todo: { ref: string; title: string }; journey: { ref: string; title: string } | null; sha: string },
  product: { id: string; name: string },
  at: string,
): InboxItem {
  const title = w.journey?.title ?? w.todo.title;
  return {
    ...fresh(),
    key: `let_through:${w.id}`,
    kind: "let_through",
    ref: w.todo.ref,
    title,
    product,
    client: null,
    from: { lead: `${product.name} ${w.kind}`, trail: null },
    subject: title,
    snippet: `${w.kind === "journey" ? "Failed" : "Not taken"} at ${w.sha.slice(0, 7)} for ${w.todo.ref}, whose Do asks you to let it through`,
    at,
    letThrough: { id: w.id, kind: w.kind, todoRef: w.todo.ref },
  };
}

/**
 * How an ask's stay in Needs you was settled, as History says it (AFK-5870):
 * let through at its commit with the reason, redirected to the Do with the
 * words, or recorded again, which ended the ask.
 */
export function letThroughSettled(answer: {
  kind: "journey" | "still";
  how: "let_through" | "sent_back" | null;
  sha: string;
  words: string | null;
  at: string | null;
  by: Actor | null;
  recordedAgainAt: string | null;
}): InboxSettled {
  const by = answer.by ? { by: answer.by } : {};
  if (answer.how === "let_through") return { how: "Let through", ...by, at: answer.at, then: `, as ${answer.kind === "journey" ? "recorded" : "taken"} at ${answer.sha.slice(0, 7)}: ${answer.words ?? ""}` };
  if (answer.how === "sent_back") return { how: "Redirected", ...by, at: answer.at, then: `: ${answer.words ?? ""}, sent to the todo's Do` };
  if (answer.recordedAgainAt) return { how: answer.kind === "journey" ? "Recorded again" : "Taken again", at: answer.recordedAgainAt, then: "" };
  return { how: "No longer needs you", at: null, then: "" };
}

/** Do's asks to let a failed recording or still through, waiting on a person (AFK-5870), and how each was answered. */
export const letThroughReader: InboxReader = {
  open: async (ctx) => {
    const named = new Map(ctx.products.map((p) => [p.id, p.name]));
    return (await letThroughsWaiting(ctx.products.map((p) => p.id))).flatMap((w) => {
      const name = named.get(w.productId);
      return name === undefined ? [] : [letThroughItem(w, { id: w.productId, name }, w.at)];
    });
  },
  settled: {
    key: "let_through",
    row: async (row, id, _base, ctx) => {
      const ask = await getLetThrough(id);
      const todo = ask ? await getTodo(ask.todoId) : null;
      const product = todo ? ctx.productOf.get(todo.productId) : undefined;
      if (!ask || !todo || !product) return null;
      const journey = ask.journeyId ? await getJourney(ask.journeyId) : null;
      return {
        ...letThroughItem({ id: ask.id, kind: ask.kind, todo: { ref: todo.ref, title: todo.title }, journey: journey ? { ref: journey.ref, title: journey.title } : null, sha: ask.sha }, product, row.arrivedAt),
        unread: false,
        settled: letThroughSettled({
          kind: ask.kind,
          how: ask.answer,
          sha: ask.sha,
          words: ask.words,
          at: ask.answeredAt,
          by: ask.personId && ask.personName ? { id: ask.personId, name: ask.personName } : null,
          recordedAgainAt: ask.answer === null ? await recordedAgainAt(ask) : null,
        }),
      };
    },
  },
};
