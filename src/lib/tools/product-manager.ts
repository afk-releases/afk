import { bySession } from "../domain/todos";
import { z } from "zod";
import { proposalDesign } from "../proposal-design";
import { pendingAmendmentFor } from "../store/bound/amendments";
import { slidesWithAssets } from "../store/bound/assets";
import { addSlide, answerOpenSlide, answerSlide, editSlide, currentDeckForProduct, finishAssembly, orderDeck, withdrawSlide, roadmapReachedUser, listDeckFeedback, listSlidesForDeck, markSlideAsked, previousAssembledDeck, getSlide } from "../store/bound/decks";
import { listDesignStills, getDesign, moveDesign } from "../store/bound/designs";
import { epicsMadeByRole, getEpic, setEpicAcceptance, getEpicWithMembers } from "../store/bound/epics";
import { knownTodoPrefixes } from "../store/bound/identity";
import { addSlideJourneys, journeysByRefs, journeysOfSlides } from "../store/bound/journeys";
import { carriesJourneys, citedYes } from "../slide-journeys";
import { journeyRoles, journeyTitle, journeyWhy, type Journey } from "../domain/journeys";
import { needsForTodos } from "../store/bound/needs";
import { currentPlaceNext, lastDrawnPlaceNext, preparePlaceNext, settlePlaceNext } from "../store/bound/place-next";
import { getProduct, getTodo, askReadiness, setTodoAcceptance, todosByIds } from "../store/bound/products";
import { roadmapPositions, setRoadmapPosition } from "../store/bound/roadmap";
import { getProposal, showProposalOnSlide, listProposals, openProposalForDesign, createProposal, addProposalVersion, addProposalMessage, withdrawProposal, setProposalPlace, setProposalArchitecture } from "../store/bound/proposals";
import { getSession, getSessionByRef } from "../store/bound/sessions";
import { recordProposalEpic } from "../proposals";
import { rolesTakingQuestions } from "../architect";
import { placeNextRows } from "../place-next";
import { runOutOf } from "../order-horizon";
import { normalizeRef, refPattern } from "../refs";
import { checksReadiness, readinessPendingRefs } from "../readiness";
import { epicIntoMilestone, placeEpic, placeLoneTodo, placeMilestone, PlaceRefused, type EpicSpot, type PlaceEpicResult } from "../place";
import { readOrders, type Orders } from "../order-read";
import { epicKey, isMilestone, milestoneKey, rowName, type ProductOrder } from "../order";
import { appendEvent } from "../session-events";
import { tick } from "../ready-sweep";
import { announceDemo } from "../demo-announce";
import { designPinLink } from "../domain/cards";
import { acceptanceJourneyGap } from "../domain/criteria-journey";
import { ADDABLE_SLIDE_KINDS, ADD_SLIDE_INPUT_KINDS, SLIDE_ANSWERS, SLIDE_LINE_MAX, SLIDE_TITLE_MAX, type DemoDeck, type DemoSlide, type SlideAnswer, type SlideJourney } from "../domain/demo-deck";
import { type Todo } from "../domain/todos";
import type { PlaceNextRow } from "../domain/activity";
import { guardedText, slidePoints, titleText } from "./catalogue";
import { defTool, type HarnessTool } from "../harness-tool";
import { voiceOf, withVoice } from "./voice";
import { pinDesign } from "../design-cards";
import { log } from "../log";

/**
 * `add_slide` and `edit_slide`'s `points` (AFK-469). Like the tools'
 * descriptions it names no size: the bounds on a slide's text are
 * refinements the presenter meets only by overrunning them.
 */
const POINTS_HINT =
  "Bullets under the line, for someone coming in cold: what they are looking at, what changed and why it matters, and what any term means the first time this deck uses it. On a note, the items it lists.";

/**
 * AFK-580: criteria that name an open todo the todo closing against them does
 * not need. One todo's said "at the first sitting after" another todo, "on
 * prd", with no need on that todo, so it was readied as startable, built and
 * verified on dev, and then rested on the other — a journey that belonged on
 * the other todo's own criteria. A need would have been wrong too, since every other criterion
 * could be met without it, so the refusal names both moves and makes
 * neither: the platform never infers a need from prose (ADR 0019), and
 * criteria still gate nothing (ADR 0042).
 *
 * `holders` are the todos that will close against the text: the todo itself,
 * or an epic's open members with none of their own. A ref that is not a todo
 * (an epic, an exploration, nothing at all), a closed todo, a need, and a
 * holder naming itself all pass.
 */
/**
 * A `Journey:` line names the journeys a todo changes by ref (AFK-1850), so
 * a ref on one must be a journey of this product: refused otherwise, naming
 * it. A line in prose is the todo's demo (AFK-7458), so a todo, an epic or a
 * session it mentions passes here, a todo left to `refuseUnneededRef`, which
 * already judges those. `No journey:` lines are not read here.
 */
async function refuseUnknownJourneys(text: string, productId: string): Promise<void> {
  const lines = text.split("\n").filter((l) => /^\s*(?:\d+[.)]\s*)?journey\s*:/i.test(l));
  if (lines.length === 0) return;
  const pattern = refPattern(await knownTodoPrefixes());
  const refs = [...new Set(lines.flatMap((l) => [...l.matchAll(pattern)].map((m) => normalizeRef(m[0]))))];
  if (refs.length === 0) return;
  const journeys = await journeysByRefs(refs);
  for (const ref of refs) {
    const journey = journeys.get(ref);
    if (!journey && ((await getTodo(ref)) || (await getEpic(ref)) || (await getSessionByRef(ref)))) continue;
    if (!journey || journey.productId !== productId) {
      throw new Error(
        `the Journey: line lists ${ref}, which is not a journey of this product — a Journey: line is either the todo's demo in prose or the refs of existing journeys the todo changes (list_journeys has them), and no journey is minted for a todo's demo`,
      );
    }
  }
}

async function refuseUnneededRef(text: string, holders: Todo[]): Promise<void> {
  if (holders.length === 0) return;
  const refs = [...new Set([...text.matchAll(refPattern(await knownTodoPrefixes()))].map((m) => normalizeRef(m[0])))];
  if (refs.length === 0) return;
  const needs = await needsForTodos(holders.map((h) => h.id));
  for (const ref of refs) {
    const named = await getTodo(ref);
    if (!named || named.state !== "open") continue;
    for (const holder of holders) {
      if (holder.id === named.id) continue;
      if (needs.get(holder.id)?.needs.some((n) => n.id === named.id)) continue;
      throw new Error(
        `these criteria mention ${named.ref}, which is open and not something ${holder.ref} needs, so ${holder.ref} would be placed as startable and then stall on it — put that journey on ${named.ref}'s criteria, or make ${named.ref} a need if ${holder.ref} cannot start without it`,
      );
    }
  }
}

/**
 * `set_acceptance` (AFK-375): the product manager's, and (AFK-3634) a product
 * exploration's while the product manager is off, since nothing else writes a
 * todo's criteria there and the lander reads a `Journey:` line only from them.
 * The same checks either way.
 */
export function setAcceptanceTool(productId: string, sessionId: string): HarnessTool {
  return defTool(
    "set_acceptance",
    "Write what done looks like for one of this product's own todos or epics — the contract implementers close against, derived from the roadmap, the goals and the design system (AFK-375). Not for the user's review: write it when you file a todo or place its epic, and rewrite it when a Do's question or a demo shows it was wrong. on is a ref or id, a todo or an epic on this product; text replaces whatever was there, and empty clears it. A todo without criteria of its own gets those of its epic — write on the epic once to cover every member without criteria. Write the criteria one per line, numbered, each checkable on its own. What cannot be demoed is not accepted, so the text includes a `Journey:` line — either the todo's demo in prose, from the person who starts it to everyone who sees the effect, which its Do drives by hand on a copy of its branch before it lands, or the refs of existing journeys the todo changes (list_journeys), and the tool refuses any ref that is not a journey of this product; mint no journey for a todo's demo — or a `No journey:` line giving the reason nothing a person sees changes and what demonstrates it instead; the tool refuses text with neither. Put the setup that journey needs on a `Setup:` line of its own, apart from the effect someone sees. Criteria mention no open todo that the todo closing against them does not need — on an epic, each open member without criteria of its own: a journey that depends on another todo goes on that todo's criteria, or that todo becomes a need, and the tool refuses text that mentions one, with that reason.",
    { on: z.string().min(1), text: z.string() },
    async ({ on, text }) => {
      const gap = acceptanceJourneyGap(text);
      if (gap) throw new Error(gap);
      await refuseUnknownJourneys(text, productId);
      const todo = await getTodo(on);
      if (todo) {
        if (todo.productId !== productId) throw new Error(`no todo ${on} on this product`);
        await refuseUnneededRef(text, [todo]);
        const now = (await setTodoAcceptance(bySession(sessionId), todo.id, text))!;
        return JSON.stringify({ ref: now.ref, acceptance: now.acceptance, ...voiceOf([{ text, before: todo.acceptance }], "acceptance") });
      }
      const epic = await getEpic(on);
      if (epic) {
        if (epic.productId !== productId) throw new Error(`no epic ${on} on this product`);
        // Members come as list rows (AFK-724), so the open ones are read
        // whole for their own criteria.
        const members = (await getEpicWithMembers(epic.id))?.members ?? [];
        const open = await todosByIds(members.filter((m) => m.state === "open").map((m) => m.id));
        await refuseUnneededRef(
          text,
          [...open.values()].filter((m) => !m.acceptance?.trim()),
        );
        const now = (await setEpicAcceptance(epic.id, text))!;
        return JSON.stringify({ ref: now.ref, acceptance: now.acceptance, ...voiceOf([{ text, before: epic.acceptance }], "acceptance") });
      }
      throw new Error(`no todo or epic ${on} on this product`);
    },
  );
}

/**
 * Whether `place_epic` may place this todo as an item of its own (AFK-10210):
 * open, in no epic and no milestone, work rather than a hold, and filed by an
 * exploration, at product or client altitude, which no longer places what it
 * files where the product manager is on. Every other lone todo stays a
 * person's to place, or upkeep's.
 */
async function explorationsLoneTodo(todo: Todo): Promise<boolean> {
  if (todo.state !== "open" || todo.epicId || todo.milestoneAt || todo.hold !== null || !todo.creatorSessionId) return false;
  return (await getSession(todo.creatorSessionId))?.job === "explore";
}

const ROADMAP_NOT_REACHED =
  "the roadmap has not reached the user on this product yet — no sitting has been held, the user has not reached the end of one they attended, nor placed from a What to place next, and the roadmap has to reach the user once before anything is placed against it";

/** Rows of a product's order by key, named as the Roadmap names them. */
async function namedRows(productId: string, keys: string[]) {
  const orders = await readOrders();
  const rows = orders.byProduct.get(productId)?.rows ?? [];
  return keys.map((key) => {
    const r = rows.find((x) => x.key === key);
    const e = r?.epicId ? orders.epics.get(r.epicId) : undefined;
    return { key, name: e ? `${e.ref} ${e.title}` : r ? rowName(r, orders) : key };
  });
}

/** An open milestone of this product's by its ref, or null (AFK-12521). */
async function openMilestone(productId: string, ref: string): Promise<Todo | null> {
  const todo = await getTodo(ref);
  return todo && isMilestone(todo) && todo.state === "open" && todo.productId === productId ? todo : null;
}

/** `place_epic`'s `before`: the row of an epic, or of a milestone (AFK-12521). */
async function rowAhead(before: string): Promise<EpicSpot> {
  const epic = await getEpic(before);
  if (epic) return { before: epicKey(epic.id) };
  const todo = await getTodo(before);
  if (todo && isMilestone(todo)) return { before: milestoneKey(todo.id) };
  throw new Error(`before names no epic or milestone ${before}`);
}

/** `place_epic`'s `into` (AFK-12521): the epic into the milestone, as a person's *Into a milestone*, the needs added by the session. */
async function putEpicInto(productId: string, sessionId: string, ref: string, into: string): Promise<string> {
  const epic = await getEpic(ref);
  if (!epic) throw new Error(`into puts an epic into a milestone, and ${ref} names no epic`);
  const target = await openMilestone(productId, into);
  if (!target) throw new Error(`into names no open milestone on this product: ${into}`);
  let put;
  try {
    put = await epicIntoMilestone(bySession(sessionId), productId, epic.id, target.id);
  } catch (e) {
    throw new Error(e instanceof PlaceRefused ? `${epic.ref} can't go into ${target.ref}: ${e.message}` : String(e));
  }
  await tick();
  return JSON.stringify({ epic: epic.ref, into: target.ref, added: put.added });
}

/** What `place_epic` places as a row: an epic, an open milestone of this product's, or a lone todo an exploration filed. */
async function placeableRow(productId: string, ref: string): Promise<{ kind: "epic" | "milestone" | "todo"; id: string; ref: string }> {
  const epic = await getEpic(ref);
  if (epic) return { kind: "epic", id: epic.id, ref: epic.ref };
  const milestone = await openMilestone(productId, ref);
  if (milestone) return { kind: "milestone", id: milestone.id, ref: milestone.ref };
  // A lone todo an exploration filed is placed as an item of its own (AFK-10210): the exploration no longer places it.
  const lone = await getTodo(ref);
  if (lone && (await explorationsLoneTodo(lone))) return { kind: "todo", id: lone.id, ref: lone.ref };
  throw new Error(
    !lone
      ? `no epic ${ref}`
      : lone.epicId
        ? `${lone.ref} is in an epic: place that epic`
        : `${lone.ref} is a todo outside any epic that no exploration filed: a person places it, or the Delivery lead orders it in upkeep`,
  );
}

/** An `epic_placed` event's payload: what was placed, where, and the rows a person moved last that it moved back, each with its name now. */
function placing(
  row: { kind: "epic" | "milestone" | "todo"; id: string },
  { at, before, why }: { at?: string; before?: string; why?: string },
  result: PlaceEpicResult,
  pushed: { key: string; name: string }[],
) {
  return {
    ...(row.kind === "epic" ? { epicId: row.id } : { todoId: row.id }),
    at: before ? "before" : (at ?? "end"),
    ...(before ? { before } : {}),
    back: result.back,
    ...(result.back || pushed.length > 0 ? { why: why?.trim() } : {}),
    needs: result.needs,
    ...(pushed.length > 0 ? { pushed } : {}),
  };
}

const PLACERS = { epic: placeEpic, milestone: placeMilestone, todo: placeLoneTodo };

/**
 * `place_epic`'s placing of a row, and the record of what it placed and
 * moved back (AFK-381, AFK-1190), which *Since you last answered* reads:
 * the row keeps only its last move.
 */
async function placeItsRow(
  productId: string,
  sessionId: string,
  { epic, at, before, why }: { epic: string; at?: "end" | "front" | "out"; before?: string; why?: string },
) {
  const row = await placeableRow(productId, epic);
  const spot: EpicSpot = before ? await rowAhead(before) : (at ?? "end");
  let result;
  try {
    result = await PLACERS[row.kind](bySession(sessionId), productId, row.id, spot, why);
  } catch (e) {
    throw new Error(e instanceof PlaceRefused ? `${row.ref} can't be placed there: ${e.message}` : String(e));
  }
  const pushed = result.pushed.length > 0 ? await namedRows(productId, result.pushed) : [];
  if (result.placed || result.moved) await appendEvent(sessionId, "epic_placed", placing(row, { at, before, why }, result, pushed));
  await tick();
  return placedAnswer(row.ref, spot, result, pushed);
}

/** What `place_epic` answers once it has placed a row. */
function placedAnswer(ref: string, spot: EpicSpot, result: PlaceEpicResult, pushed: { name: string }[]) {
  return {
    epic: ref,
    inOrder: spot !== "out",
    placed: result.placed,
    moved: result.moved,
    movedBack: result.back,
    ...(pushed.length > 0 ? { alsoMovedBack: pushed.map((r) => r.name) } : {}),
    alsoPlaced: result.needs,
  };
}

/**
 * A person's answer in words to a roadmap slide carrying journeys
 * (AFK-12525): written only where the slide is unanswered, so it never
 * overturns an answer a person pressed, citing their message, and on
 * accepted adding the journeys in the answer's own transaction.
 */
async function recordInWords(
  sessionId: string,
  deck: DemoDeck,
  shown: DemoSlide,
  said: { outcome: SlideAnswer; note: string | null; message: string | undefined },
) {
  const standing = (outcome: string) => new Error(`slide ${shown.id} is already answered (${outcome}), and that answer stands: record nothing on it`);
  if (shown.outcome !== null) throw standing(shown.outcome);
  const yes = await citedYes(sessionId, deck, shown, said.message);
  const accepted = said.outcome === "accepted";
  let journeys: { added: Journey[]; rewritten: Journey[] } = { added: [], rewritten: [] };
  const answered = await answerOpenSlide(shown.id, said.outcome, said.note, null, accepted ? async (s) => { journeys = await addSlideJourneys(s.id, yes); } : undefined);
  if (!answered) throw standing((await getSlide(shown.id))?.outcome ?? "just now");
  if (!accepted) return answered;
  return { ...answered, journeysAdded: journeys.added.map((j) => j.ref), journeysRewritten: journeys.rewritten.map((j) => j.ref) };
}

/**
 * One journey a roadmap slide brings, as `add_slide` takes it (AFK-12525):
 * new, with its title, roles and why, or an existing one by ref with any of
 * them it changes.
 */
const SLIDE_JOURNEY = z.object({
  ref: z.string().trim().min(1).optional().describe("An existing journey of this product, by ref; omit for a new one"),
  title: titleText().optional().describe("What a person does, end to end: a new journey's, or an existing one's new title"),
  roles: z
    .array(z.string())
    .min(1)
    .optional()
    .describe("Who does it, a person first, by short name such as Manager or Guest"),
  why: z.string().min(1).optional().describe("One line on why it matters to them"),
});

/**
 * A roadmap slide's journeys as the slide stores them (AFK-12525): a new one
 * whole, and an existing one of this product, not retired, with what it
 * changes laid over it, marked changed where that differs. Each is checked
 * as `addJourney` and `updateJourney` would check it, so a person's yes
 * writes what the stage showed. Refused, naming the journey, otherwise.
 */
async function slideJourneysOf(productId: string, given: z.infer<typeof SLIDE_JOURNEY>[]): Promise<SlideJourney[]> {
  const known = await journeysByRefs(given.flatMap((j) => (j.ref ? [normalizeRef(j.ref)] : [])));
  const seen = new Set<string>();
  return given.map(function slideJourneyOf(j, i) {
    const which = j.ref ? `journey ${j.ref}` : `journey ${i + 1}`;
    const base = j.ref ? knownJourney(known.get(normalizeRef(j.ref)), productId, which, seen) : null;
    if (!base && !givesEveryField(j)) throw new Error(`${which} is new, so it gives title, roles and why`);
    const fields = slideJourneyFields(j, base, which);
    if (!base) return fields;
    return { ref: base.ref, ...fields, ...(differs(fields, base) ? { changed: true } : {}) };
  });
}

/** Whether a new journey gives all three of its fields. */
function givesEveryField(j: z.infer<typeof SLIDE_JOURNEY>): boolean {
  return [j.title, j.roles, j.why].every((f) => f !== undefined);
}

/** Whether a slide's journey rewrites the journey it names. */
function differs(fields: SlideJourney, base: Journey): boolean {
  return [fields.title !== base.title, fields.why !== base.why, fields.roles.join("\n") !== base.roles.join("\n")].some(Boolean);
}

/** The journeys `add_slide` stores on the slide: a roadmap slide's alone, checked; null where it gives none. */
async function slideBrings(productId: string, kind: string, journeys: z.infer<typeof SLIDE_JOURNEY>[] | undefined): Promise<SlideJourney[] | null> {
  if (!journeys?.length) return null;
  if (kind !== "roadmap") throw new Error("journeys are a roadmap slide's: the journeys its milestone brings");
  return await slideJourneysOf(productId, journeys);
}

/** Whether `record_demo_outcome` answers a slide of this deck carrying journeys, which only a person's yes adds. */
function bringsOnDeck(shown: DemoSlide | null, deck: DemoDeck): shown is DemoSlide {
  return shown?.deckId === deck.id ? carriesJourneys(shown) : false;
}

/** An existing journey a slide names by ref: this product's, not retired, and named once. Refused, naming it, otherwise. */
function knownJourney(found: Journey | undefined, productId: string, which: string, seen: Set<string>): Journey {
  if (!found || found.productId !== productId) throw new Error(`${which} is no journey of this product: list_journeys has their refs, and a new one gives no ref`);
  if (found.state === "retired") throw new Error(`${which} is retired, and a person retired it: bring a new journey instead`);
  if (seen.has(found.ref)) throw new Error(`${which} is given twice`);
  seen.add(found.ref);
  return found;
}

/** A slide journey's title, roles and why, each as the journeys store keeps it, laid over the journey it names. */
function slideJourneyFields(j: z.infer<typeof SLIDE_JOURNEY>, base: Journey | null, which: string): SlideJourney {
  try {
    return { title: journeyTitle(j.title ?? base!.title), roles: journeyRoles(j.roles ?? base!.roles), why: journeyWhy(j.why ?? base!.why) };
  } catch (e) {
    throw new Error(`${which}: ${(e as Error).message}`);
  }
}

/**
 * The product manager's own tools (AFK-344), beyond an exploration's: the
 * power to place its product's epics on the Roadmap itself, up to what it
 * judges the next demo can show, and (AFK-375) the power to write what done
 * looks like on one.
 *
 * `place_epic` (AFK-1190, P10 of epic AFK-1179's plan; ADR 0041 as amended)
 * replaced `ready_todo`: since the Ready mark retired (AFK-1184, ADR 0084)
 * a person orders whole rows by hand, so the product manager places what it
 * planned — an epic, this product's own or another product's with work
 * here — and nothing outside one. A row with no epic is placed by whoever
 * filed it, and upkeep is the Delivery lead's (AFK-1189). Its gates are
 * Place's: the first sitting, its needs' rows just ahead of it, and a need
 * taking a decision refuses it (`placeEpic` in `place.ts`). Icing stays the
 * human's alone — nothing here gives a role the "not now" mark.
 *
 * The user drags too, and their drag stands until the product manager moves
 * the epic back — later in the order, or out of it, or by landing another
 * epic ahead of it — which it may do because they asked or because it
 * judges it right, and never without a why: the row shows it until anyone moves the row again, and each call
 * writes an `epic_placed` event, so *Since you last answered* names what it
 * placed and what it moved back. `read_roadmap` reads the order with who
 * moved each row last, so it sees the user's drags before placing.
 *
 * No cap here on how much a call places: the cells' ceilings and shares
 * (AFK-1188), the pace (AFK-1187) and AFK-342's spend ceiling already
 * bound what actually runs, so a second, invented number at placing would
 * be redundant. How much to place is the product manager's own judgement,
 * from what its wake carries — not something this tool counts or refuses on.
 *
 * `read_deck` (AFK-412) reads it back: a role is a fresh session per wake,
 * so the session at the sitting is often not the assembler, and three tools that write a
 * deck with none that reads one left a Sit-down sitting blind to its slides.
 *
 * `edit_slide` (AFK-411) corrects one it wrote: one product's 24 September
 * opening slide said five journeys when there were six, and nothing could
 * fix it. Allowed while assembling, unlike `record_demo_outcome` — editing
 * is not answering — and refused on a slide the user answered, whose record
 * stands; a note the user merely passed (`noted`) stays correctable.
 *
 * `withdraw_slide` and `order_deck` (AFK-467) are the product manager's hold on
 * what the deck asks and in what order: a slide that no longer asks
 * anything is taken off with its reason rather than rewritten as "Done…",
 * and assembly sets the order once its slides are in, since `add_slide`
 * only appends.
 *
 * `finish_assembly` (AFK-482) is the assembler saying the deck is ready,
 * so a sign-off that lists asks for the sitting — which the rest classifier
 * reads as `needs_you` — no longer fails a finished deck.
 *
 * `ask_about_slide` (AFK-521, adr/0051) marks a slide the product manager
 * has asked the user about in the conversation, so the self-serve stage —
 * where the user is usually slides ahead — shows a bar and a dot on its
 * chip until the answer is in. The stage's own arrows replaced `present`.
 *
 * `add_slide` and `record_demo_outcome` (AFK-372's *The deck*, AFK-376) are
 * the other two: building the kick-off's deck, which its preparation's wake
 * inserted (AFK-1955; the demo cadence's sweep did until then), and writing a
 * slide's outcome when the user answers it in words. All of them act on
 * `currentDeckForProduct(productId)` — the most recently inserted deck —
 * rather than taking a deck id, since a product manager session only ever
 * has one deck open at a time.
 */
export function productManagerTools(productId: string, sessionId: string): HarnessTool[] {
  /**
   * The deck the slide tools act on: the current one, which is a kick-off's
   * since AFK-1955. One whose preparation failed is closed, so a product
   * between kick-offs has nothing to write to: a person starts the next with
   * Hold a kick-off, whose wake inserts its deck.
   */
  async function requireOpenDeck() {
    const deck = await currentDeckForProduct(productId);
    if (!deck || (deck.assemblyFailedAt && !deck.joinedAt)) {
      throw new Error(
        "no kick-off is open on this product: a deck is only a kick-off's, whose preparation inserts it before waking you, and a person holds the next one from the product manager page",
      );
    }
    return deck;
  }

  /**
   * The trust todo of an Architecture change a proposal may carry (AFK-2432):
   * this product's, open, with an Architecture change waiting on it, and
   * only where the architect is on with its Architecture accepted, since
   * before then it gates nothing.
   */
  async function architectureTrust(ref: string) {
    const product = await getProduct(productId);
    if (!product || !(await rolesTakingQuestions(product)).includes("architect")) {
      throw new Error("this product's architect is off, or its Architecture isn't accepted yet, so a proposal can't include an Architecture change: propose it without architecture");
    }
    const trust = await getTodo(ref);
    if (!trust || trust.productId !== productId || trust.hold !== "trust") throw new Error(`${ref} is not a trust todo on this product: name the one the architect answered with`);
    if (trust.state !== "open") throw new Error(`${trust.ref} is closed: ask the architect for the change again`);
    const pending = await pendingAmendmentFor(trust.id);
    if (!pending || pending.document !== "architect") throw new Error(`${trust.ref} has no Architecture change pending an answer: ask the architect to draft one on it`);
    return trust;
  }


  /**
   * Refuse to answer a deck this session is still assembling
   * (AFK-382). Found verifying it: an unattended assembly, told nobody is
   * watching and to resolve things itself, answered every slide on its own
   * roadmap deck ("no one sat this session — redirected"), which stamped
   * the deck held — opening the first-sitting gate the user never passed
   * through, and silencing the push, since a held deck announces nothing.
   * Structural rather than worded, since the unattended clause is exactly
   * what talks a session into it. Lifts the moment the assembly settles,
   * so the same session answers at the sitting — or the moment the user
   * steps into the preparation (AFK-448), since then they are there and
   * may ask it to start with the slides it has.
   */
  async function refuseWhileAssembling() {
    const deck = await requireOpenDeck();
    if (
      deck.assemblySessionId === sessionId &&
      !deck.assembledAt &&
      !deck.assemblyFailedAt &&
      !deck.joinedAt
    ) {
      throw new Error(
        "this deck is still being assembled — every slide stays unanswered until the user sits it, so record no outcome now; rest once the deck is built",
      );
    }
    return deck;
  }

  /**
   * An amendment slide is the ops manager's (AFK-526): the platform put it
   * on the deck, its body is exactly what Accept writes to the Ops policy,
   * and only the user's own answer on the stage writes it. So the product
   * manager neither rewrites, withdraws nor answers one.
   */
  async function refuseAmendmentSlide(slideId: string, act: string) {
    const kind = (await getSlide(slideId))?.kind;
    if (kind === "amendment") {
      throw new Error(
        `slide ${slideId} is an Ops policy amendment — the ops manager's, placed by the platform, and answered only by the user on the stage, so you do not ${act} it`,
      );
    }
    // A question slide is a stored question's record (AFK-528), placed by
    // the platform until AFK-1905 made every stored question an Inbox card:
    // the same three refusals.
    if (kind === "question") {
      throw new Error(
        `slide ${slideId} is a stored question's slide — placed by the platform, and the user answers the question on its card in the Inbox, so you do not ${act} it`,
      );
    }
  }

  /**
   * A drawing that outlives the session that drew it (AFK-1909's answer):
   * this session's own draft moves to the product, so whichever session
   * redraws it can publish to it. A design already in this product's tree or
   * on one of its todos stays put. Anything else — another session's draft,
   * another product's design — is not this product manager's to take, however
   * far it can read. A proposal's design (AFK-1951) and the Roadmap as drawn
   * on What to place next (AFK-1952) both go this way.
   */
  async function takeDesign(designId: string, instead: string) {
    const found = await proposalDesign(designId, productId, sessionId);
    if (!found) {
      throw new Error(`design ${designId} is neither your own draft nor in this product's tree or on one of its todos: ${instead}`);
    }
    if (found.ownDraft) await moveDesign(designId, { productId });
  }

  return [
    defTool(
      "place_epic",
      "Place an epic in this product's Plan, the order its work starts in, or move it there — the act a person's drag on Plan is — so its work starts from that place as the pace and a slot allow (placing is not starting). The Plan is not the Roadmap, your own document. epic is an epic's ref: this product's own, or another product's epic with open work here, placed as one item in this Plan; it places the whole item, every open todo of the epic on this product. It also takes the ref of a todo an exploration filed outside any epic, placed as an item of its own; any other todo outside an epic a person places, and the Delivery lead orders upkeep. Also places, just ahead of it, the rows of any needs of its todos that are outside the order and take no further decision (a need on another product at the end of that product's order); refuses, with the reason, where a need still takes one — thaw it, surface it, or cut the need first. Refuses on a product where the roadmap has not reached the user yet (AFK-380, AFK-532): no sitting held, no attended sitting whose end the user has reached, and no What to place next the user placed from (AFK-1952) — the roadmap has to reach the user once before anything is placed against it. Refuses an epic the user iced: thawing is theirs. at is end (the default), front, or out, which takes it out of the order back to Not placed yet; before, the ref of an epic or milestone in this product's order, puts it just ahead of that item instead. A move that puts a placed epic later in the order than it was, or out of it, moves it back and needs why: one line, to the user, giving the reason it goes there — whether they asked or you judge it right. So does landing an epic ahead of an item the user moved last (read_roadmap's lastMoved), which moves their item back: the why is shown on it. The item shows it, and Since you last answered lists it, until anyone moves it again. Call read_roadmap first to see the order and who moved each item last. A milestone is placed the same way: epic takes an open milestone's ref on this product, and places its row, refused where the milestone has never held work (no needs at all, met or not), since placed empty its own Do would start at once on nothing built: put its epics into it first. into, a milestone's ref, puts the epic into that milestone instead of placing its row, as a person's Into a milestone does: the epic's open todos on this product become the milestone's needs, added by you, so they start with the milestone wherever it stands, and a todo filed into the epic later joins it too; an epic is in one milestone at most, so into another moves it. Name into with an epic, never with at or before. roadmap_position, with a milestone's ref, writes that milestone's place in the roadmap's order, 1 first; with neither at nor before it places nothing, so a milestone waiting for work keeps its place in the roadmap too.",
      {
        epic: z.string().min(1),
        at: z.enum(["end", "front", "out"]).optional(),
        before: z.string().min(1).optional(),
        why: z.string().max(400).optional(),
        into: z.string().min(1).optional(),
        roadmap_position: z.number().int().min(1).max(1000).optional(),
      },
      async ({ epic, at, before, why, into, roadmap_position: position }) => {
        if (at && before) throw new Error("name at or before, not both");
        if (into && (at || before)) throw new Error("into puts the epic into a milestone rather than placing its row, so name it without at or before");
        if (position !== undefined) {
          const milestone = await openMilestone(productId, epic);
          if (!milestone) throw new Error(`roadmap_position is a milestone's place in the roadmap's order, and ${epic} names no open milestone on this product`);
          await setRoadmapPosition(milestone.id, position);
          // A position alone places nothing: a milestone waiting for work keeps its place in the roadmap off Plan.
          if (!at && !before) return JSON.stringify({ milestone: milestone.ref, roadmapPosition: position, inOrder: false, placed: false });
        }
        // The roadmap has reached the user once a sitting is held, or once they reached the end of one they attended (AFK-532).
        if (!(await roadmapReachedUser(productId))) throw new Error(ROADMAP_NOT_REACHED);
        if (into) return await putEpicInto(productId, sessionId, epic, into);
        const placed = await placeItsRow(productId, sessionId, { epic, at, before, why });
        return JSON.stringify({ ...placed, ...(position !== undefined ? { roadmapPosition: position } : {}) });
      },
    ),
    readOrderTool(
      productId,
      "read_roadmap",
      "Read this product's Plan, the order its work starts in, as it stands: its items in order — placed first, in order, then Not placed yet, then iced — each with a kind (milestone, epic, journey, or a todo a person made an item), the ref and title of what the item is, state and place, how many open todos it has, and who moved it last (the user or you) and when, with your why where you moved it back; a milestone also gives its roadmapPosition, its place in the roadmap's order, where one is written. Milestones waiting for work are listed under Not placed yet, though Plan's page leaves them out. Read it before place_epic at a kick-off's close, so you place against the order the user has made and see which items they dragged since you last placed.",
    ),
    defTool(
      "check_readiness",
      "Ask the ops manager to check these todos for readiness before you propose placing their epics (AFK-527): it reads each one's Setup line and criteria against the Ops policy and files what it needs from outside a session — a trust todo, whose amendment reaches the user's Inbox, or an ask, which does too; neither comes to a deck. Call it as you prepare What to place next, as soon as you know which epics it will list as ready, with their open todos, before you call place_next with rows, so the user meets those needs by the time the work starts. It places nothing, and puts no question to the user. A todo whose epic is placed without one is checked before its Do starts; this is how the findings reach the user before then. todos are refs of this product's own open work; one already checked is not checked again unless its criteria were rewritten since.",

      { todos: z.array(z.string().min(1)).min(1).max(20) },
      async ({ todos }) => {
        const product = await getProduct(productId);
        if (!product || !checksReadiness(product)) {
          throw new Error("this product has no ops manager on, so nothing checks readiness here — place as you would");
        }
        const rows = await Promise.all(todos.map(async (ref) => {
          const row = await getTodo(ref);
          if (!row || row.productId !== productId || row.state !== "open") throw new Error(`no open todo ${ref} on this product`);
          if (row.hold !== null) throw new Error(`${row.ref} is the ops manager's ${row.hold === "ask" ? "ask" : "trust todo"}, not work — it is never checked`);
          return row;
        }));
        await askReadiness(rows.map((t) => t.id));
        await tick();
        const pending = new Set(await readinessPendingRefs(productId));
        return JSON.stringify({
          checking: rows.filter((t) => pending.has(t.ref)).map((t) => t.ref),
          alreadyChecked: rows.filter((t) => !pending.has(t.ref)).map((t) => t.ref),
        });
      },
    ),
    setAcceptanceTool(productId, sessionId),
    defTool(
      "read_deck",
      "Read the kick-off's deck back: the slide the user is on, whether it has been assembled or held, and every slide in order — its id (what record_demo_outcome, ask_about_slide and add_asset take), kind, title, line, points, steps, canvas link, whether it has a still, outcome and note, whether you have asked about it, and on a roadmap slide its journeys and the refs of those a person's yes added (journeysAdded) — and what the user has said about the demo itself on the stage, apart from any slide. A role is a fresh session per wake, so the session at a kick-off is often not the one that prepared it: call this first at a kick-off, and before building on a deck you did not write. epicsMade is every epic this product's product manager made since the last prepared deck — each with ref, title and members. readinessPending is every todo of this product still pending the ops manager's readiness check (check_readiness), by ref.",
      {},
      async () => {
        const deck = await requireOpenDeck();
        // One statement for which of this deck's slides have a still (AFK-728).
        const rows = await listSlidesForDeck(deck.id);
        const stills = await slidesWithAssets(rows.map((s) => s.id));
        const added = await journeysOfSlides(rows.filter((s) => s.journeysAddedAt).map((s) => s.id));
        // A design's still is the slide's picture (AFK-848).
        const designStills = new Set<string>();
        for (const s of rows) {
          if (s.design && (await listDesignStills(s.design.id, s.design.version)).includes(s.design.board)) designStills.add(s.id);
        }
        const slides = rows.map(function deckSlide(s) {
          return {
            id: s.id,
            position: s.position,
            kind: s.kind,
            title: s.title,
            line: s.line,
            points: s.points,
            steps: s.steps,
            canvasUrl: s.canvasUrl,
            ...(s.design ? { design: designPinLink(s.design) } : {}),
            hasStill: stills.has(s.id) || (s.design !== null && designStills.has(s.id)),
            outcome: s.outcome,
            note: s.note,
            asked: s.askedAt !== null,
            carried: s.carriedFromSlideId !== null,
            ...(s.amendment ? { amendment: { trust: s.amendment.trustRef } } : {}),
            ...(s.question
              ? { question: s.question.asker === "do" ? { todo: s.question.ref } : { session: s.question.ref } }
              : {}),
            // A roadmap slide's journeys, and those a person's yes added from it, by ref (AFK-12525).
            ...(s.journeys ? { journeys: s.journeys } : {}),
            ...(added.has(s.id) ? { journeysAdded: added.get(s.id)! } : {}),
          };
        });
        // An epic the product manager made is a decision it took without
        // the user (AFK-496), read back from the store rather than queued,
        // since the last assembled deck (the information slide reported it
        // until AFK-1955).
        const since = (await previousAssembledDeck(productId, deck.id))?.createdAt ?? null;
        const epicsMade = (await epicsMadeByRole(productId, "product_manager", since)).map(({ epic, members }) => ({
          ref: epic.ref,
          title: epic.title,
          members: members.map((m) => ({ ref: m.ref, title: m.title })),
        }));
        return JSON.stringify({
          id: deck.id,
          assembledAt: deck.assembledAt,
          heldAt: deck.heldAt,
          currentSlideId: deck.currentSlideId,
          endReachedAt: deck.endReachedAt,
          slides,
          feedback: (await listDeckFeedback(deck.id)).map((f) => ({ line: f.line, at: f.createdAt })),
          epicsMade,
          readinessPending: await readinessPendingRefs(productId),
        });
      },
    ),
    defTool(
      "add_slide",
      `Append one slide to the kick-off's deck — a fresh, empty one is already open (the kick-off's preparation inserts it before you wake). kind is one of ${ADDABLE_SLIDE_KINDS.join(", ")}: a note to open and close it, a roadmap slide per milestone, drawn, and a proposal slide for each proposal of the first milestone. A proposal slide shows a proposal you made with propose, named by id as proposal: the slide copies title, line, points and design from that proposal, so give none of them, and an answer on the stage is written on the proposal too. A deck takes no by-eye check: add_slide refuses one. Write it for someone coming in cold, as your briefing describes: title a headline, line one sentence on what changed, and points the bullets under it — what the user is looking at, why it matters, and what any term means the first time this deck uses it. design is an afk design, published with publish_design: its id or a design: link, pinned to the version current now and the board in the link or else the first; that board's still becomes the slide's picture with no capture and no add_asset; canvas_url, a canvas link, is for a design afk does not store. journeys, on a roadmap slide, are every journey its milestone brings, with no limit: each something a person does end to end, which many todos will change, its first role a person, never one todo's demo. A new one gives title, roles and why; an existing one of this product gives its ref, with any of title, roles or why it changes. The stage shows them under the points, and a person's yes to the slide adds the new ones, being built, and rewrites the changed ones: their Accept, or their answer in words, which record_demo_outcome records citing their message.`,
      {
        kind: z.enum(ADD_SLIDE_INPUT_KINDS),
        title: guardedText("title", SLIDE_TITLE_MAX).optional().describe("Required, except on a proposal slide"),
        line: guardedText("line", SLIDE_LINE_MAX).optional().describe("Required, except on a proposal slide"),
        points: slidePoints(POINTS_HINT),
        proposal: z.string().min(1).optional().describe("A proposal slide's proposal: its id, as propose returned it"),
        design: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("A roadmap slide's afk design: its id or a design: link (design:<id>@<version>#<board file>), pinned as the call arrives"),
        canvas_url: z.string().url().optional().describe("A canvas link, for a design afk does not hold"),
        journeys: z.array(SLIDE_JOURNEY).optional().describe("A roadmap slide's: every journey its milestone brings, new or an existing one by ref"),
      },
      async function addSlideCall({ kind, title, line, points, proposal, design, canvas_url, journeys }) {
        if (kind === "by_eye") {
          throw new Error("a deck takes no by-eye slide any more (AFK-1953): the UX manager puts a by-eye check to the Inbox once the change reaches the environment that checks look at");
        }
        const deck = await requireOpenDeck();
        // A proposal is a record of its own (AFK-1951), in the Inbox; a
        // kick-off also shows the first milestone's on the stage (AFK-1955).
        if (kind === "proposal") {
          if (!proposal) throw new Error("a proposal slide shows a proposal you made with propose: draw it, publish it, call propose, then name it here with proposal");
          if (title || line || design || canvas_url || points) throw new Error("a proposal slide takes its title, line, points and design from its proposal: give only proposal");
          const p = await getProposal(proposal);
          if (!p || p.productId !== productId) throw new Error(`no proposal ${proposal} on this product`);
          if (p.state !== "open") throw new Error(`proposal ${p.id} is ${p.state}: only an open proposal is shown at a kick-off`);
          // An architect's proposal is answered in the Inbox alone (AFK-2434): a kick-off shows only its own.
          if (p.fromJob !== "product_manager" || !p.designId) throw new Error(`proposal ${p.id} is the architect's, answered in the Inbox: a kick-off shows only the proposals you drew`);
          const added = await addSlide(deck.id, {
            kind,
            title: p.title,
            line: p.line,
            design: await pinDesign(`design:${p.designId}@${p.version}`, sessionId),
            points: p.points,
          });
          await showProposalOnSlide(p.id, added.id);
          return JSON.stringify({ ...added, proposal: p.id });
        }
        if (proposal) throw new Error("proposal is only for a proposal slide");
        if (!title || !line) throw new Error("a slide needs a title and a line");
        const brings = await slideBrings(productId, kind, journeys);
        const pinned = design ? await pinDesign(design, sessionId) : null;
        return withVoice(
          JSON.stringify(
            await addSlide(deck.id, {
              kind,
              title,
              line,
              canvasUrl: canvas_url,
              design: pinned,
              points,
              journeys: brings,
              sessionId,
            }),
          ),
          [title, line, ...(points ?? []), ...(brings ?? []).flatMap((j) => [j.title, j.why])].map((text) => ({ text })),
          "slide",
        );
      },
    ),
    defTool(
      "edit_slide",
      `Correct a slide already on the kick-off's deck — a count that is wrong, a line that is no longer true, a term a point should have explained, a pasted-wrong design or canvas link, a design redrawn since (name it again to pin its new version), or something made at the sitting (an enrolment code) that the user needs on the slide. slide is its id, as read_deck or add_slide returns it. Give only the fields that change; the rest stay as written, and points of [] clears them. Written, like add_slide, for someone coming in cold. The stage redraws the slide as you write. Refused on a slide the user has answered (accepted, rejected, redirected), whose record stays as it was shown, and on one not on this deck; a note you have already moved past can still be corrected.`,
      {
        slide: z.string().min(1),
        title: guardedText("title", SLIDE_TITLE_MAX).optional(),
        line: guardedText("line", SLIDE_LINE_MAX).optional(),
        points: slidePoints(`${POINTS_HINT} Replaces the whole list.`),
        design: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("A proposal's afk design: its id or a design: link (design:<id>@<version>#<board file>), pinned as the call arrives"),
        canvas_url: z.string().url().optional().describe("A canvas link, for a design afk does not hold"),
      },
      async ({ slide, title, line, points, design, canvas_url }) => {
        const deck = await requireOpenDeck();
        await refuseAmendmentSlide(slide, "edit");
        const pinned = design ? await pinDesign(design, sessionId) : undefined;
        return withVoice(
          JSON.stringify(await editSlide(deck.id, slide, { title, line, canvasUrl: canvas_url, design: pinned, points })),
          [title, line, ...(points ?? [])].map((text) => ({ text })),
          "slide",
        );
      },
    ),
    defTool(
      "withdraw_slide",
      "Take a slide off the kick-off's deck because it no longer needs an answer from the user — an ask since settled, a roadmap a newer one supersedes, or a slide the user says to skip. reason is why, in words the user reads: the stage shows it as \"Withdrawn — reason\". A withdrawn slide is settled, and is not a rejection. Never rewrite a settled slide as \"Done…\" to present it again; withdraw it. slide is its id, as read_deck returns it. Refused on a slide already answered, noted or withdrawn, and on one not on this deck.",
      {
        slide: z.string().min(1),
        reason: z.string().trim().min(1).max(500).describe("Why it no longer needs an answer"),
      },
      async ({ slide, reason }) => {
        const deck = await requireOpenDeck();
        await refuseAmendmentSlide(slide, "withdraw");
        return JSON.stringify(await withdrawSlide(deck.id, slide, reason));
      },
    ),
    defTool(
      "order_deck",
      "Set the order the kick-off's deck is presented in: slides is every slide id on the deck, each exactly once, first to last — read_deck lists them. add_slide appends, so call this once the deck is built where that is not the order to present, and again if you add a slide after. The stage walks the deck in this order. Refused, with the slide id, where a slide is missing, repeated or not on this deck, and once the deck is held.",
      { slides: z.array(z.string().min(1)).min(1) },
      async ({ slides }) => {
        const deck = await requireOpenDeck();
        const ordered = await orderDeck(deck.id, slides);
        return JSON.stringify(ordered.map((s) => ({ id: s.id, position: s.position, kind: s.kind, title: s.title })));
      },
    ),
    defTool(
      "finish_assembly",
      "Say the kick-off's deck is ready to present: call it once the deck is built and ordered, as your last act before you sign off. It marks the deck prepared and puts Kick-off ready in the user's Inbox, and once you rest your context is compacted for the sitting, so whatever your sign-off then lists for the user to do or bring cannot read as the preparation stopping short. Once is enough, and the deck cannot be reopened. Refused where this session is assembling no unsettled deck, and where the deck has no slide to present.",
      {},
      async () => {
        const settled = await finishAssembly(sessionId);
        // Settle and push, as an assembly's settling rest does (AFK-382).
        // Not compact: a `/compact` queued mid-turn would drop the
        // sign-off's rest verdict, so the rest after this call sends it
        // (`compactFinishedAssembly`, AFK-478).
        void announceDemo(settled.productId).catch((e) => log.error("product-manager", "the demo push failed", e));
        const slides = (await listSlidesForDeck(settled.id)).filter((s) => s.outcome !== "waiting").length;
        return JSON.stringify({ id: settled.id, assembledAt: settled.assembledAt, slides });
      },
    ),
    defTool(
      "ask_about_slide",
      "Mark a slide you are asking the user about in this conversation — a Reject that came with no line, or anything else you need to know about one slide — so the stage, where the user is usually several slides ahead, shows a bar with the slide number and a dot on its chip until you have the answer. Ask in one sentence here, naming the slide by its number, then end your turn. Call it again with settled true once the user has answered, which clears it. slide is its id, as read_deck or the user's answer gives it. Refused on a slide not on this deck.",
      {
        slide: z.string().min(1),
        settled: z.boolean().optional().describe("true clears the mark, once the user has answered"),
      },
      async ({ slide, settled }) => {
        const deck = await requireOpenDeck();
        const marked = await markSlideAsked(deck.id, slide, settled === true);
        return JSON.stringify({ id: marked.id, askedAt: marked.askedAt });
      },
    ),
    defTool(
      "record_demo_outcome",
      `Record one slide's outcome as the user answers it. outcome is one of ${SLIDE_ANSWERS.join(", ")} — accepted, rejected or redirected for an ordinary slide, with note recording what they said; noted for a note slide (the deck's own opening note and information slide), which has nothing to accept or reject — advance it with "noted" or it rolls forward into every future deck unanswered. This call is the only source of the demo-rejections reading on the Spend screen; nothing is parsed back out of any prose. On a roadmap slide carrying journeys, cite the person's own message as message, event:<seq>, the event of the words they typed in this conversation answering it, whatever the outcome: accepted then adds its journeys as their Accept would, and the result lists them. Refused there without it, or citing anything but words a person typed here while the slide was before them, and on a slide already answered, whose answer stands.`,
      {
        slide: z.string().min(1),
        outcome: z.enum(SLIDE_ANSWERS),
        note: z.string().max(500).optional().describe("What the user said, for an accept, reject or redirect"),
        message: z.string().min(1).optional().describe("On a roadmap slide carrying journeys: event:<seq> of the person's typed message answering it"),
      },
      async function recordDemoOutcome({ slide, outcome, note, message }) {
        const deck = await refuseWhileAssembling();
        await refuseAmendmentSlide(slide, "record an outcome on");
        const shown = await getSlide(slide);
        if (!bringsOnDeck(shown, deck)) return JSON.stringify(await answerSlide(slide, outcome, note ?? null));
        return JSON.stringify(await recordInWords(sessionId, deck, shown!, { outcome, note: note ?? null, message }));
      },
    ),
    defTool(
      "propose",
      `Put a proposal to the user, or carry one on (AFK-1951). A proposal is one drawn idea for an epic, with an item of its own in the user's Inbox, never a deck's slide: the item opens with the design, which you draw with the afk:design skill and publish with publish_design first. Draw one for an epic What to place next lists that needs one, at a kick-off, on a Redirect, or when a person asks for one: never on a clock. With no proposal, it creates one: design (its id or a design: link, at its newest version), title a headline, line one sentence on what it would change, and points the bullets under it, for someone arriving cold. With proposal, its id, it carries that one on: after you publish_design a new version of its design, changed (a few points on what changed since the version before, which the item shows as What changed) records that version, and the item refreshes in place, unread again; title, line or points may change with it. reply answers the user in the item's conversation, in a few sentences, as text beside their bubbles: say what you did with a redirect, answer a question from its box, or ask why where a Reject came with no line. epic, on an accepted proposal, is the ref of the epic you filed its build as: the platform records it and places it where What to place next showed it, or at the end of the order, so you do not call place_epic for it. withdraw, a line giving the reason, takes back a proposal of yours that is still open and no longer applies: overtaken, or merged into another. architecture, on a proposal that changes the product's shape, is the ref of the trust todo with the Architecture change your architect drafted for it, named on a new proposal or carrying one on: the item draws the change after your boards, Accept accepts both in one press, and Reject declines both. Refused unless the architect is on with its Architecture accepted and the change is still pending. Accept, Reject and Redirect are the user's presses alone, and reach you as a message naming the proposal; a Redirect about the shape is the architect's to redraw, so pass it on with kind architecture.`,
      {
        proposal: z.string().min(1).optional().describe("An existing proposal's id, to carry it on; omit to create one"),
        design: z.string().trim().min(1).optional().describe("A new proposal's afk design: its id or a design: link"),
        title: guardedText("title", SLIDE_TITLE_MAX).optional(),
        line: guardedText("line", SLIDE_LINE_MAX).optional(),
        points: slidePoints(POINTS_HINT).optional(),
        changed: z.array(z.string().trim().min(1).max(400)).max(8).optional().describe("A redraw's: what changed since the version before, as points"),
        reply: z.string().trim().min(1).max(2000).optional().describe("Your words in the item's conversation"),
        epic: z.string().min(1).optional().describe("An accepted proposal's: the ref of the epic its build was filed as"),
        withdraw: z.string().trim().min(1).max(400).optional().describe("Why an open proposal of yours no longer applies"),
        architecture: z.string().trim().min(1).optional().describe("The ref of the trust todo with the Architecture change, where the proposal changes the product's shape"),
      },
      async ({ proposal, design, title, line, points, changed, reply, epic, withdraw, architecture }) => {
        const shape = architecture ? await architectureTrust(architecture) : null;
        if (!proposal) {
          if (!design || !title || !line) throw new Error("a new proposal needs design, title and line; to carry one on, name it with proposal");
          if (changed || reply || epic || withdraw) throw new Error("changed, reply, epic and withdraw are for carrying an existing proposal on: name it with proposal");
          const pinned = await pinDesign(design, sessionId);
          const open = await openProposalForDesign(pinned.id);
          if (open) throw new Error(`design ${pinned.id} is already proposal ${open.id}, still open: carry that one on with proposal ${open.id}`);
          await takeDesign(pinned.id, "draw the proposal yourself and publish it, then propose it");
          const made = await createProposal({ productId, title, line, points: points ?? [], designId: pinned.id, version: pinned.version, sessionId, architectureTrustTodoId: shape?.id ?? null });
          return JSON.stringify({
            proposal: made.id,
            version: made.version,
            inbox: `proposal:${made.id}`,
            ...(shape ? { architecture: shape.ref } : {}),
            ...voiceOf([title, line, ...(points ?? [])].map((text) => ({ text })), "proposal"),
          });
        }
        const p = await getProposal(proposal);
        if (!p || p.productId !== productId) throw new Error(`no proposal ${proposal} on this product`);
        if (p.fromJob !== "product_manager") throw new Error(`proposal ${p.id} is the architect's, a split or a merge it carries on itself: leave it to the architect`);
        if (design && design.replace(/^design:/, "").split(/[@#]/)[0] !== p.designId) {
          throw new Error(`proposal ${p.id} is drawn on design ${p.designId}: publish its new version there, not on another design`);
        }
        const out: Record<string, unknown> = { proposal: p.id };
        if (withdraw) {
          if (p.state !== "open") throw new Error(`proposal ${p.id} is ${p.state}, so there is nothing to withdraw`);
          await withdrawProposal(p.id, withdraw);
          out.state = "withdrawn";
        }
        const latest = (await getDesign(p.designId!))?.latest ?? p.version;
        if (!withdraw && latest > p.version) {
          if (p.state !== "open") throw new Error(`proposal ${p.id} is ${p.state}: a settled proposal is not redrawn — propose a new one`);
          if (!changed || changed.length === 0) throw new Error(`design ${p.designId} is at version ${latest}, past the proposal's ${p.version}: say what changed with changed, which the user reads first`);
          await addProposalVersion(p.id, latest, changed, { title, line, points });
          out.version = latest;
        } else if (changed) {
          throw new Error(`design ${p.designId} has no version past ${p.version}: publish_design its redraw first, then name what changed`);
        } else if (title || line || points) {
          throw new Error("a proposal's words change only with a new version of its design");
        }
        if (shape) {
          if (p.state !== "open" || !(await setProposalArchitecture(p.id, shape.id))) throw new Error(`proposal ${p.id} is ${p.state}: only an open proposal can take an Architecture change`);
          out.architecture = shape.ref;
        }
        if (reply) {
          await addProposalMessage(p.id, "agent", reply, { sessionId });
          out.replied = true;
        }
        if (epic) {
          const placed = await recordProposalEpic((await getProposal(p.id))!, epic);
          await tick();
          out.epic = placed;
        }
        if (Object.keys(out).length === 1) throw new Error("name what to do with it: changed after a redraw, architecture, reply, epic or withdraw");
        // The words a person reads in the item: a new version's, and the conversation's (AFK-6489).
        const said = out.version !== undefined ? [title, line, ...(points ?? []), ...(changed ?? [])] : [];
        return JSON.stringify({ ...out, ...voiceOf([...said, reply, withdraw].map((text) => ({ text })), "proposal") });
      },
    ),
    defTool(
      "read_proposal",
      "Read this product's proposals back. With proposal, its id, one in full: title, line and points, design, every version with what changed and the answer the user gave on it (accepted, rejected or redirected, with their words), the conversation from the Inbox item, where What to place next put it, and the epic it led to. Without, every proposal of this product, open first, each with id, title, state and newest version.",
      { proposal: z.string().min(1).optional() },
      async ({ proposal }) => {
        if (proposal) {
          const p = await getProposal(proposal);
          if (!p || p.productId !== productId) throw new Error(`no proposal ${proposal} on this product`);
          const epic = p.epicId ? await getEpic(p.epicId) : null;
          return JSON.stringify({
            ...p,
            design: `design:${p.designId}@${p.version}`,
            epic: epic ? `${epic.ref} ${epic.title}` : null,
            epicId: undefined,
          });
        }
        const all = await listProposals(productId);
        const rank = (s: string) => (s === "open" ? 0 : 1);
        return JSON.stringify(
          all
            .sort((a, b) => rank(a.state) - rank(b.state) || b.updatedAt.localeCompare(a.updatedAt))
            .map((p) => ({ id: p.id, title: p.title, state: p.state, version: p.version, updatedAt: p.updatedAt })),
        );
      },
    ),
    defTool(
      "place_next",
      `What to place next (AFK-1952): the list the user places from, in their Inbox, when this product's placed work is about to run out — the roadmap slide and the reminder in one. The platform wakes you for it; you never send one unasked. With no rows, it returns the current state: whether one is asked for (preparing) or open, the run-out, the rows as they are now (ready, placed, or waiting on a proposal), any Redirect the user gave and on which version, and lastDrawing, the design and version the Roadmap was last drawn at. With rows, it prepares it, or refreshes it after a Redirect, in place and unread again: rows are the next epics to place, in order, each with exactly one of epic (an epic's ref on this product's Roadmap, not placed yet, with its acceptance criteria written) or proposal (an open proposal's id, for work with no epic yet), and its milestone (the Roadmap milestone it falls under) and line (one sentence on what it is, for someone arriving cold). design is the Roadmap as drawn, its id or a design: link, only where you redrew it because the Roadmap changed since lastDrawing: name none and the last drawing is shown again. The platform puts each proposal row at its place, so the epic from an accepted proposal lands there among the neighbouring rows. withdraw, a line giving the reason, takes back one asked for or open that no longer applies. You place nothing: Place in this order is the user's press, and Redirect reaches you as a message.`,
      {
        rows: z
          .array(
            z.object({
              epic: z.string().min(1).optional(),
              proposal: z.string().min(1).optional(),
              milestone: guardedText("milestone", SLIDE_TITLE_MAX),
              line: guardedText("line", SLIDE_LINE_MAX),
            }),
          )
          .min(1)
          .max(10)
          .optional(),
        design: z.string().trim().min(1).optional().describe("The Roadmap as drawn, where you redrew it: its id or a design: link"),
        withdraw: z.string().trim().min(1).max(400).optional().describe("Why one asked for or open no longer applies"),
      },
      async ({ rows, design, withdraw }) => {
        const current = await currentPlaceNext(productId);
        const last = await lastDrawnPlaceNext(productId);
        const lastDrawing = last?.designId ? `design:${last.designId}@${last.designVersion}` : null;
        const orders = await readOrders();
        const order = orders.byProduct.get(productId);
        if (!rows && !withdraw) {
          if (design) throw new Error("design comes with rows: name the rows the drawing goes with");
          if (!current) return JSON.stringify({ state: "none", lastDrawing });
          return JSON.stringify({
            id: current.id,
            state: current.state,
            version: current.version,
            runOutAt: current.runOutAt,
            redirects: current.redirects.map((r) => ({ version: r.version, said: r.note, at: r.at })),
            rows: (await placeNextRows(current, order)).map((r) => ({
              position: r.position,
              ...(r.epic ? { epic: r.epic.ref, title: r.epic.title } : {}),
              ...(r.proposal ? { proposal: r.proposal.id, title: r.proposal.title, proposalState: r.proposal.state } : {}),
              milestone: r.milestone,
              line: r.line,
              status: r.status,
            })),
            lastDrawing,
          });
        }
        if (!current) {
          throw new Error("no What to place next is asked for on this product: the platform asks for one when placed work is about to run out, and a Redirect on one has you prepare it again");
        }
        if (withdraw) {
          if (rows || design) throw new Error("withdraw takes nothing else");
          await settlePlaceNext(current.id, "withdrawn", { note: withdraw });
          return JSON.stringify({ id: current.id, state: "withdrawn" });
        }
        const list: PlaceNextRow[] = [];
        const seen = new Set<string>();
        for (const row of rows!) {
          if (!!row.epic === !!row.proposal) throw new Error("each row names exactly one of epic or proposal");
          if (row.epic) {
            const e = await getEpic(row.epic);
            if (!e) throw new Error(`no epic ${row.epic}`);
            const r = order?.rows.find((x) => x.key === epicKey(e.id));
            if (!r) throw new Error(`${e.ref} has no open work on this product, so there is nothing of it to place here`);
            if (r.state === "placed") throw new Error(`${e.ref} is already placed: list only what is to place next`);
            if (r.state === "iced") throw new Error(`the user iced ${e.ref}: thawing it is theirs`);
            if (seen.has(e.id)) throw new Error(`${e.ref} is listed twice`);
            seen.add(e.id);
            list.push({ epicId: e.id, proposalId: null, milestone: row.milestone, line: row.line });
          } else {
            const p = await getProposal(row.proposal!);
            if (!p || p.productId !== productId) throw new Error(`no proposal ${row.proposal} on this product`);
            if (p.state === "rejected" || p.state === "withdrawn") throw new Error(`proposal ${p.id} is ${p.state}: it takes no place`);
            if (seen.has(p.id)) throw new Error(`proposal ${p.id} is listed twice`);
            seen.add(p.id);
            list.push({ epicId: null, proposalId: p.id, milestone: row.milestone, line: row.line });
          }
        }
        let drawing = { designId: last?.designId ?? null, designVersion: last?.designVersion ?? null };
        if (design) {
          const pinned = await pinDesign(design, sessionId);
          await takeDesign(pinned.id, "draw the Roadmap yourself and publish it, then name it here");
          drawing = { designId: pinned.id, designVersion: pinned.version };
        }
        const runOut = order ? await runOutOf(order, orders) : null;
        const prepared = await preparePlaceNext(current.id, {
          rows: list,
          ...drawing,
          runOutAt: runOut?.at ?? current.runOutAt,
          perDay: runOut?.perDay ?? current.perDay,
          sessionId,
        });
        if (!prepared) throw new Error("it was settled while you prepared it");
        // Each proposal's place in the order (AFK-1951's place_position): after what is placed now, at its row.
        const placedNow = order?.rows.filter((r) => r.state === "placed").length ?? 0;
        for (const [i, row] of list.entries()) if (row.proposalId) await setProposalPlace(row.proposalId, placedNow + i + 1);
        return JSON.stringify({
          id: prepared.id,
          version: prepared.version,
          inbox: `place_next:${prepared.id}`,
          drawing: prepared.designId ? `design:${prepared.designId}@${prepared.designVersion}` : null,
        });
      },
    ),
  ];
}

/**
 * The order as a session reads it: the product manager's `read_roadmap`
 * (AFK-1190), and an exploration's `read_plan` (AFK-3594), which names
 * where its placing question offers to put what it files.
 */
function readOrderTool(productId: string, name: string, description: string): HarnessTool {
  return defTool(name, description, {}, async () => {
    const orders = await readOrders();
    const order = orders.byProduct.get(productId);
    if (!order) return JSON.stringify({ rows: [], upkeep: { ordered: 0, unordered: 0, share: 0 } });
    // Each milestone's place in the roadmap's order (AFK-12524), so a kick-off's close matches the roadmap to Plan.
    const positions = await roadmapPositions(productId);
    return JSON.stringify({
      rows: order.rows.map((r) => orderRowView(r, orders, { productId, name, positions })),
      upkeep: { ordered: order.upkeep.ordered.length, unordered: order.upkeep.unordered.length, share: order.upkeep.share },
    });
  });
}

/**
 * One row of the order as `read_roadmap` and `read_plan` read it: what the
 * item is, where it stands, who moved it last, and a milestone's place in the
 * roadmap's order where one is written (AFK-12524).
 */
function orderRowView(
  r: ProductOrder["rows"][number],
  orders: Orders,
  read: { productId: string; name: string; positions: Map<string, number> },
) {
  const { productId, name, positions } = read;
  const e = r.epicId ? orders.epics.get(r.epicId) : undefined;
  const own = r.todoId ? orders.todos.get(r.todoId) : undefined;
  const journey = r.journeyId ? orders.journeys.get(r.journeyId) : undefined;
  return {
    epic: e?.ref ?? null,
    ...(!e ? { ref: own?.ref ?? journey?.ref ?? null } : {}),
    title: e?.title ?? rowName(r, orders),
    ...(e && e.productId !== productId ? { homedOnAnotherProduct: true } : {}),
    kind: r.kind,
    ...(r.kind === "milestone" && own && positions.has(own.id) ? { roadmapPosition: positions.get(own.id) } : {}),
    state: r.state,
    place: r.place,
    openTodos: r.todos.length,
    ...(r.onlyWaiting ? { onlyWaiting: true } : {}),
    lastMoved: r.moved
      ? {
          by: r.moved.by === "product_manager" ? (name === "read_roadmap" ? "you" : "the product manager") : r.moved.by === "exploration" ? "an exploration, on the user's answer" : "user",
          at: r.moved.at,
          ...(r.moved.backWhy ? { why: r.moved.backWhy } : {}),
        }
      : null,
  };
}

/** An exploration's read of the Plan (AFK-3594): where its placing question can offer to put what it files. */
export function readPlanTool(productId: string): HarnessTool {
  return readOrderTool(
    productId,
    "read_plan",
    "Read this product's Plan, the order its work starts in: its items — placed first, in order, then Not placed yet, then iced — each with its kind (milestone, epic, journey, or a todo made an item of its own), its ref and title, its state and place, how many open todos it holds, and who moved it last. Read it before your placing question, so its options name real items to go after or into, and your recommendation weighs what is ahead.",
  );
}
