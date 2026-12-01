import type { ListedTodo } from "@/lib/domain/todos";
import type { Writer } from "./useWrite";

/**
 * The three answers to an open ask that take the user's reason (AFK-864):
 * Can't do this… sends it back to its asker, Send as work… hands it back
 * as work (AFK-464; renamed by AFK-10219, so *Hand back* names only
 * Screens' release of control), and Won't do… declines it. One set of words and
 * one write each, so the pane's inline reason and ⋯'s popover say and do
 * the same thing.
 */
export type AskReasonKind = "sendback" | "handback" | "decline";

export interface AskReason {
  /** The outcome's label, on the pane's row and in ⋯. */
  label: string;
  /** The small caps line over the field. */
  heading: string;
  placeholder: string;
  /** What happens on send, under the field. */
  hint: string;
  button: string;
  busy: string;
  /** What hovering the outcome says. */
  title: string;
}

export const ASK_REASONS: Record<AskReasonKind, AskReason> = {
  sendback: {
    label: "Can't do this…",
    heading: "Can't do this",
    placeholder: "What happened when you tried it",
    hint: "It goes back to the ops manager with your reason, and leaves your Inbox until the ops manager rewrites the steps. The work it holds keeps waiting.",
    button: "Send back",
    busy: "Sending back…",
    title: "You tried, and the steps don't work as written — send it back to the asker with what happened",
  },
  handback: {
    label: "Send as work…",
    heading: "Send as work",
    placeholder: "Why — e.g. the agent can mint this key itself",
    hint: "It stops being an ask for good. The ops manager reads your reason and clears the way, and a Do does the act.",
    button: "Send as work",
    busy: "Sending as work…",
    title: "Send it as work, with your reason — it stops being an ask for good, and the ops manager clears its way",
  },
  decline: {
    label: "Won't do…",
    heading: "Won't do",
    placeholder: "Why you won't do it",
    hint: "It closes as won't do, and the ops manager hears why, so the work it held is re-aimed or closed.",
    button: "Won't do",
    busy: "Closing…",
    title: "Close it without doing it — the ops manager hears your reason and re-aims the work that needed it",
  },
};

/**
 * The words of a reason on an ask (AFK-10219): a click op's *Can't do this…*
 * says the ops manager rewrites the click op, and that nothing is approved,
 * as the click ops design's desk-cant draws it; every other the same.
 */
export function askReasonWords(kind: AskReasonKind, todo: Pick<ListedTodo, "clickOp">): AskReason {
  if (kind === "sendback" && todo.clickOp) {
    return {
      ...ASK_REASONS.sendback,
      hint: "It goes back to the ops manager with your reason, and leaves your Inbox until the ops manager rewrites the click op. Nothing is approved, and the work it holds keeps waiting.",
    };
  }
  return ASK_REASONS[kind];
}

/**
 * The send-back's own fields (AFK-10869), each under its label: the step it
 * went wrong at, what happened (the reason, as the other two take it), and
 * what the command printed.
 */
export const SEND_BACK_LABELS = { step: "At step", reason: "What happened", printed: "What it printed, if anything" } as const;


/**
 * Send one of the three: null once it is written, or the refusal to show
 * under the field. `writer` is its form's (`useWriter`), so the write goes
 * only where the route manifest's need is met at the todo's product (AFK-2771).
 * A send-back carries its step and output in `more` (`sendBackBody`).
 */
export async function sendAskReason(
  writer: Writer,
  kind: AskReasonKind,
  todo: Pick<ListedTodo, "id" | "ref" | "productId">,
  said: { reason: string; more?: { step?: number; output?: string } },
): Promise<string | null> {
  const { reason, more } = said;
  const id = encodeURIComponent(todo.ref);
  const request =
    kind === "decline"
      ? { url: `/api/todos/${id}`, method: "PATCH", body: { state: "closed", outcome: "wont_do", reason } }
      : { url: `/api/todos/${id}/${kind === "sendback" ? "send-back" : "hand-back"}`, method: "POST", body: { reason, ...more } };
  const send = writer(request.method, request.url, todo.productId);
  if (!send) return "Only a Member of its product can answer it.";
  const res = await send<{ error?: string }>({ body: request.body });
  return res.ok ? null : res.line;
}

