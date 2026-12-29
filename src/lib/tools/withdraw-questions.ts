import { z } from "zod";
import { clientQuestionsByText, deferredQuestionsByText, getDeferredQuestion, withdrawDeferredQuestion } from "../store/bound/deferred-questions";
import { getTodo } from "../store/bound/products";
import { getSession, sessionsByIds } from "../store/bound/sessions";
import { HELD_FOR_ORIGIN, type DeferredQuestion } from "../domain/cards";
import { asksAsRole, sameRole } from "../asker";
import { QUESTION_MAX } from "./question-caps";
import { cappedText } from "./catalogue";
import { defTool, type HarnessTool } from "../harness-tool";
import { log } from "../log";

/** How long a withdrawal's reason may run: one line, as a slide's note carries it. */
export const WITHDRAW_REASON_MAX = 300;

export const WITHDRAW_QUESTIONS_DESCRIPTION = `Take back questions you stored for the user — ones \`ask_questions\` returned as \`deferred\` — once the conversation has settled them some other way, so their cards leave the user's Inbox rather than reading as something the user still owes. Withdraw as soon as a stored question stops applying: answered in the conversation, overtaken by a later answer, or no longer worth asking. Name each question by exact text, as \`deferred\` listed it, or by stored id, and give one line of \`reason\`, which is recorded with the withdrawal. Only your own stored questions that are still unanswered are taken back — a Do's include those an earlier session on the same todo stored, since the user reads them as one Do's, and a pass's or a standing role's include those any earlier session in the same role stored on this product, since the session asks as the role. Each one comes back \`withdrawn\` or \`refused\` with why: already answered (the answer is on the way to you, or has reached you), already withdrawn, held with a role rather than in the Inbox, asked by another session, or no stored question reads that way. A command \`request_command\` stored rather than placed is taken back the same way, by title or by the id returned. A question you are still waiting on is not one to withdraw: the user's answer is what you are waiting for.`;

type Outcome = { question: string; withdrawn: true } | { question: string; refused: string };

/**
 * `withdraw_questions` (AFK-743): a session takes back what it stored for
 * the user once the conversation settles it another way. Before it, a stored
 * card left the Inbox only when its todo closed, when the user ended its
 * exploration, or when AFK-721's sweep found nobody waiting on it — so a
 * live session's superseded card read to the user as still owed.
 *
 * Mine is what the user reads as the asker's: this session's own, and on a
 * Do, its todo's — whichever of that todo's sessions stored it, as
 * `storedCardsForSession` draws them. A question held for a role is out with
 * that role, not in the Inbox, and stays that hold's to settle.
 *
 * `at` is the product the session asks on, or the client a client session
 * asks at (AFK-8606), whose questions are stored there.
 */
export function withdrawQuestionsTools(at: string | { clientId: string }, sessionId: string, attached?: string): HarnessTool[] {
  const here = (q: DeferredQuestion) => (typeof at === "string" ? q.productId === at : q.clientId === at.clientId);
  const byText = async (question: string) =>
    typeof at === "string" ? await deferredQuestionsByText(at, question) : await clientQuestionsByText(at.clientId, question);
  const where = typeof at === "string" ? "this product" : "this client";
  return [
    defTool(
      "withdraw_questions",
      WITHDRAW_QUESTIONS_DESCRIPTION,
      {
        questions: z
          .array(cappedText("a question", QUESTION_MAX).trim().min(1))
          .min(1)
          .max(20)
          .describe("Each stored question to take back: the exact text as `deferred` listed it, or the stored id"),
        reason: cappedText("a reason", WITHDRAW_REASON_MAX)
          .trim()
          .min(1)
          .describe("One line: what settled them, recorded with the withdrawal"),
      },
      async ({ questions, reason }) => {
        const session = await getSession(sessionId);
        const todoId =
          session?.altitude === "todo" && session.mode === "do" && attached ? ((await getTodo(attached))?.id ?? null) : null;
        // A role asks as the role (AFK-1231): its questions are any session
        // of its role's, so a fresh pass can take back what an ended one left
        // in the Inbox. Every standing role does, as asker.ts reads one asker
        // (AFK-4457): an ops manager wake is a fresh session, and its cards
        // outlive it.
        const role = session?.altitude === "product" && asksAsRole(session.job) ? session.job : null;
        const mine = (q: DeferredQuestion, askers: Awaited<ReturnType<typeof sessionsByIds>>) => {
          if (q.sessionId === sessionId || (todoId !== null && q.todoId === todoId)) return true;
          const asker = askers.get(q.sessionId);
          return role !== null && q.todoId === null && !!asker && asker.altitude === "product" && sameRole(asker.job, role);
        };
        const outcomes: Outcome[] = [];
        const batched: DeferredQuestion[] = [];
        for (const named of questions) {
          const byId = await getDeferredQuestion(named);
          const rows = byId && here(byId) ? [byId] : await byText(named);
          const askers = role ? await sessionsByIds(rows.map((q) => q.sessionId)) : new Map();
          const own = rows.filter((q) => mine(q, askers));
          outcomes.push(...(await withdrawNamed(named, own, rows.length > 0, reason, where)));
          batched.push(...own.filter((q) => q.batchId));
        }
        const withdrawn = outcomes.filter((o) => "withdrawn" in o).length;
        // A batch's answers wait for the rest of it (AFK-761): taking back
        // its last open question settles it, so what was answered is told.
        if (withdrawn > 0 && batched.length > 0) {
          const { answerDelivery } = await import("../answer-delivery");
          for (const q of batched) await answerDelivery.deliverAnswersOf(q);
        }
        return JSON.stringify({
          withdrawn,
          outcomes,
          ...(withdrawn > 0 ? { note: "Their cards have left the user's Inbox." } : {}),
        });
      },
    ),
  ];
}

/** Withdraw every open one of mine that reads so; else say why none could be. */
async function withdrawNamed(named: string, mine: DeferredQuestion[], anyone: boolean, reason: string, where: string): Promise<Outcome[]> {
  const open = mine.filter((q) => !q.answeredAt && !q.withdrawnAt && !q.heldFor);
  if (open.length > 0) {
    const out: Outcome[] = [];
    for (const q of open) {
      const withdrawn = await withdrawDeferredQuestion(q.id, reason);
      if (withdrawn) await joinReplacing(q, reason);
      out.push(withdrawn ? { question: q.question, withdrawn: true } : { question: q.question, refused: "it was answered or withdrawn while this call ran" });
    }
    return out;
  }
  return [{ question: mine[0]?.question ?? named, refused: refusal(mine, anyone, where) }];
}

/**
 * A question this withdrawal names as its re-placing joins the withdrawn
 * one's Inbox item (AFK-14540). The withdrawal has happened whatever
 * becomes of this, so a failure is logged and never refuses it.
 */
async function joinReplacing(q: DeferredQuestion, reason: string): Promise<void> {
  try {
    const { joinReplaced } = await import("../inbox-replaces");
    await joinReplaced(q, reason);
  } catch (e) {
    log.error("withdraw-questions", `could not join ${q.id}'s re-placing to its Inbox item`, e);
  }
}

function refusal(mine: DeferredQuestion[], anyone: boolean, where: string): string {
  const q = mine[0];
  if (!q) {
    return anyone
      ? "another session asked it, not this one — only the session that stored a question may take it back"
      : `no stored question of ${where} reads exactly that, nor has that id — name it as \`deferred\` listed it`;
  }
  if (q.answeredAt) return `the user already answered it (${q.answeredAt}), so there is nothing to take back`;
  if (q.withdrawnAt) return `it was already withdrawn (${q.withdrawnAt})`;
  const held = q.heldFor === HELD_FOR_ORIGIN ? "the session it was routed to" : `the ${q.heldFor?.replace(/_/g, " ")}`;
  return `it is held with ${held}, not on a card in the user's Inbox, so the answer comes from there`;
}
