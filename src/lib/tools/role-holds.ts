import { z } from "zod";
import { dropRoleHold, openRoleHolds, storeRoleHold } from "../store/bound/role-holds";
import { getProduct, getTodo } from "../store/bound/products";
import type { RoleHold, RoleHoldEvent } from "../store/role-holds";
import type { Product } from "../domain/products";
import type { Todo } from "../domain/todos";
import { holdEventWords, holdLabel } from "../stored-hold-words";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * A standing role's stored holds (AFK-11121): `store_hold`, `list_holds`
 * and `drop_hold`, served to a role's own session alone (`harness-mcp.ts`).
 * The stored-holds sweep (`role-holds.ts`) tells each at its event.
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const HOLD_LINE_MAX = 2000;

const EVENTS = ["closes", "lands", "ask_closes", "delivery", "date", "question"] as const;

/** A hold as the tools answer with it. */
function shown(h: RoleHold) {
  return { id: h.id, line: h.line, event: h.event, when: holdEventWords(h.event), wakesAs: holdLabel(h, "due"), cut: h.cut, stored: h.createdAt };
}

type EventArgs = { event: (typeof EVENTS)[number]; todo?: string; target?: string; repo?: string; commit?: string; day?: string };

/** A date hold's day, or why it is refused: written as a day, and not yet past. */
function dateEvent(day: string | undefined, today: string): RoleHoldEvent | string {
  if (!day || !DAY.test(day)) return "a date hold names its `day`, YYYY-MM-DD";
  return day < today ? `${day} has passed: a date hold names today or a later day` : { kind: "date", day };
}

/** A delivery hold, as a delivery wait would be written, or why it is refused. */
async function deliveryEvent(product: Product, args: EventArgs): Promise<RoleHoldEvent | string> {
  const { target, repo, commit } = args;
  if ([target, repo, commit].some((v) => !v)) return "a delivery hold names its `target`, `repo` and `commit`";
  const { deliveryWaitFor } = await import("../delivery-wait");
  const wait = await deliveryWaitFor(product, { target: target!, repo: repo!, commit: commit! });
  return typeof wait === "string" ? wait : { kind: "delivery", target: wait.target, repo: wait.repo, commit: wait.commit };
}

/** Why a todo can't carry this hold, or null: an open todo of this product's, and an ask for an ask's close. */
function todoRefusal(product: Product, ref: string, todo: Todo | null, kind: string): string | null {
  if (todo?.productId !== product.id) return `no todo ${ref} on ${product.name}'s list: a hold waits on this product's own todos`;
  if (todo.state !== "open") return `${todo.ref} is closed already: act on the line now rather than store it`;
  return kind === "ask_closes" && !todo.hold ? `${todo.ref} is no ask: a hold on its close is \`closes\`` : null;
}

/** A hold on a todo, or why it is refused. */
async function todoEvent(product: Product, kind: "closes" | "lands" | "ask_closes" | "question", ref: string | undefined): Promise<RoleHoldEvent | string> {
  if (!ref) return `a ${kind} hold names its \`todo\`, by ref`;
  const todo = await getTodo(ref);
  return todoRefusal(product, ref, todo, kind) ?? { kind, todo: todo!.ref };
}

/** Why a cut can't stand, or null: none on a date hold, written as a day, and not yet past. */
function cutRefusal(cut: string | undefined, event: EventArgs["event"], today: string): string | null {
  if (cut === undefined) return null;
  if (event === "date") return "a date hold has no cut: its day is its event";
  if (!DAY.test(cut)) return "`cut` is a day, YYYY-MM-DD";
  return cut < today ? `${cut} has passed: a cut names today or a later day` : null;
}

/** The event a store_hold call names, checked against the product, or why it is refused. */
async function eventOf(product: Product, args: EventArgs, today: string): Promise<RoleHoldEvent | string> {
  if (args.event === "date") return dateEvent(args.day, today);
  if (args.event === "delivery") return await deliveryEvent(product, args);
  return await todoEvent(product, args.event, args.todo);
}

export function roleHoldTools(productId: string, job: string, sessionId: string, now: () => Date = () => new Date()): HarnessTool[] {
  const of = { productId, job };
  return [
    defTool(
      "store_hold",
      "Store a hold: a line you owe at an event afk records, so afk wakes you with that line alone when the event comes, in place of a line every wake reads in your documents. It is your own standing hold, not an ask and not a release or target hold. The events: `closes`, the todo closes done; `lands`, a landing of the todo reaches main; \"ask_closes\", the ask closes, whatever its outcome; `delivery`, the newest delivery to `target` carries `repo`'s `commit`, as wait_for's delivery reads it; `date`, the UTC day `day` begins; `question`, that todo's Do puts a question to you, and the line goes in front of that question rather than waking you apart. At the event afk tells a live session of yours, or wakes one titled by the event (\"Owed when AFK-12 is done\"). Where the event can no longer come (the todo closes won't do, or closes before its Do asks), or the optional `cut` day passes first, you are told once that it lapsed. Each hold is told once. Store only a line that owes an act at the event: a line telling a wake to leave something alone until an event stays in your documents, where every wake reads it.",
      {
        line: z.string().min(1).max(HOLD_LINE_MAX).describe("What you owe at the event, as the wake should read it with nothing else: the act, and what it touches"),
        event: z.enum(EVENTS).describe("What the hold waits for"),
        todo: z.string().optional().describe("With closes, lands, ask_closes or question: the open todo on this product's list, by ref"),
        target: z.string().optional().describe("With delivery: the delivery target, as list_deliveries names it"),
        repo: z.string().optional().describe("With delivery: the repo whose commit it must carry"),
        commit: z.string().optional().describe("With delivery: a commit on that repo's main"),
        day: z.string().optional().describe("With date: the UTC day, YYYY-MM-DD, today or later"),
        cut: z.string().optional().describe("Optional, not with date: the UTC day, YYYY-MM-DD, after which a hold whose event never came lapses"),
      },
      async (args) => {
        const product = await getProduct(productId);
        if (!product) throw new Error("this session's product is gone");
        const today = now().toISOString().slice(0, 10);
        const refused = cutRefusal(args.cut, args.event, today);
        if (refused) throw new Error(refused);
        const event = await eventOf(product, args, today);
        if (typeof event === "string") throw new Error(event);
        const hold = await storeRoleHold({ ...of, line: args.line.trim(), event, cut: args.cut ?? null, storedBy: sessionId });
        return JSON.stringify({ stored: shown(hold) });
      },
    ),
    defTool(
      "list_holds",
      "List the holds you stored with store_hold that afk has not yet told you: each with its id, line, event, when it wakes you and its cut, oldest first. A hold leaves the list once told, at its event or as lapsed, or once you drop it.",
      {},
      async () => JSON.stringify({ holds: (await openRoleHolds(of)).map(shown) }),
    ),
    defTool(
      "drop_hold",
      "Drop a hold you stored, by its id from list_holds, where you no longer owe its act: afk then tells you nothing for it.",
      { id: z.string().min(1).describe("The hold's id, from list_holds") },
      async (args) => {
        if (!(await dropRoleHold(args.id, of))) throw new Error(`no hold ${args.id} waits for you: list_holds lists those that do`);
        return JSON.stringify({ dropped: args.id });
      },
    ),
  ];
}
