import { z } from "zod";
import { consultationsOfChange, getConsultation } from "../store/bound/consultations";
import { getProduct, getTodo, listProducts } from "../store/bound/products";
import { relationshipByKey } from "../store/bound/relationships";
import { ROLE_LABEL } from "../domain/jobs";
import { CONSULT_VERDICTS, RELATIONSHIP_KINDS, consultationAnswered, type Consultation, type RelationshipKey } from "../domain/relationships";
import { answerConsultation, consult, owing } from "../consultations";
import { checkRelationshipWrites, type RelationshipWriteInput } from "../relationships";
import { callerFor, readableProducts } from "../reach";
import { relationshipWritesSchema } from "./signed-amendments";
import { defTool, type HarnessTool } from "../harness-tool";

/** The longest answer a role gives, as the card shows it. */
export const CONSULT_WORDS_MAX = 600;

/** A consultation as the tools hand it back: each role asked, and what it said. */
async function consultationOut(c: Consultation) {
  const todo = c.todoId ? await getTodo(c.todoId) : undefined;
  return {
    consultation: c.id,
    subject: c.subject,
    ...(todo ? { todo: todo.ref } : {}),
    ...(c.branch ? { branch: c.branch } : {}),
    what: c.what,
    answered: consultationAnswered(c),
    asked: c.asks.map((a) => ({
      product: a.productName,
      role: ROLE_LABEL[a.role],
      ...(a.state === "asked" ? { answer: a.verdict ?? "owing", ...(a.words ? { words: a.words } : {}) } : { notAsked: a.state === "off" ? "not taking questions there" : "could not be reached" }),
    })),
  };
}

/** A product of the asker's client named by id or name. */
async function named(clientId: string, wanted: string) {
  const w = wanted.trim();
  const byId = await getProduct(w);
  if (byId) return byId.clientId === clientId ? byId : null;
  return (await listProducts()).find((p) => p.clientId === clientId && (p.slug === w.toLowerCase() || p.name.toLowerCase() === w.toLowerCase())) ?? null;
}

/**
 * The architect's `consult` (AFK-2429): ask the roles on the other side of a
 * relationship before its change goes on. Who is asked comes from the
 * records alone.
 */
export function consultTools(productId: string, sessionId: string): HarnessTool[] {
  return [
    defTool(
      "consult",
      "Ask the roles on the other side of a relationship before the change goes on: the product at the other end of each one from this product, and the roles the relationship record lists (the architect always, the ops manager on hosting, the Security lead on access and data, and any other listed there). Who is asked comes from the records, never from you. Every role is asked at once and answers with agree or object and a reason. A role off there is recorded as not asked, and one the question couldn't reach as could not be reached; neither blocks anything. For an Architecture change, pass `relationships` exactly as you will file them: file_trust and draft_amendment refuse until a consultation over exactly those writes has every answer, and the card shows who was asked and what each said. For a change that touches a relationship's evidence without changing it, pass `todo`, `branch` and `touches`: the consultation is recorded against that change, and the Verify of that change reads it with read_consultations. Calling it again over the same subject re-asks only the roles that haven't answered. You are told once every role has answered. Returns the consultation and who was asked.",
      {
        what: z.string().min(1).max(2000).describe("What changes and why, in a few sentences, as each role will read it"),
        relationships: relationshipWritesSchema.optional().describe("An Architecture change's relationship writes, exactly as you will file them with file_trust"),
        todo: z.string().min(1).optional().describe("A touching change: the todo whose change it is, by ref"),
        branch: z.string().min(1).max(200).optional().describe("A touching change: the branch, as the Do pushed it"),
        touches: z
          .array(z.object({ provider: z.string().min(1).max(200), consumer: z.string().min(1).max(200), kind: z.enum(RELATIONSHIP_KINDS) }))
          .max(20)
          .optional()
          .describe("A touching change: each recorded relationship it touches, by provider, consumer and kind"),
      },
      async (args) => {
        const own = await getProduct(productId);
        if (!own) throw new Error(`no product ${productId}`);
        const change = args.todo !== undefined || args.branch !== undefined || args.touches !== undefined;
        if (change && args.relationships?.length) throw new Error("pass relationships for an Architecture change, or todo, branch and touches for a change touching one — not both");
        if (!change) {
          if (!args.relationships?.length) throw new Error("name what to consult on: relationships for an Architecture change, or todo, branch and touches for a change touching one");
          const writes = await checkRelationshipWrites(productId, args.relationships as RelationshipWriteInput[], null);
          return JSON.stringify(await consultationOut(await consult({ productId, sessionId, what: args.what, writes })));
        }
        if (!args.todo || !args.branch || !args.touches?.length) throw new Error("a change touching a relationship needs todo, branch and touches (the relationships it touches)");
        const todo = await getTodo(args.todo);
        if (!todo) throw new Error(`no todo ${args.todo}`);
        const touches: RelationshipKey[] = [];
        for (const [i, t] of args.touches.entries()) {
          const provider = await named(own.clientId, t.provider);
          const consumer = await named(own.clientId, t.consumer);
          const recorded = provider && consumer ? await relationshipByKey(provider.id, consumer.id, t.kind) : null;
          if (!provider || !consumer || !recorded) throw new Error(`touches[${i}]: no ${t.kind} relationship from ${t.provider} to ${t.consumer} is recorded — read_relationships lists them`);
          if (provider.id !== productId && consumer.id !== productId) throw new Error(`touches[${i}]: ${own.name}'s architect consults only on relationships ${own.name} gives or uses`);
          touches.push({ providerId: provider.id, consumerId: consumer.id, kind: t.kind });
        }
        return JSON.stringify(await consultationOut(await consult({ productId, sessionId, what: args.what, change: { todoId: todo.id, branch: args.branch, touches } })));
      },
    ),
  ];
}

/** A role's `answer_consultation` (AFK-2429): its verdict on a relationship's change, recorded and shown beside it. */
export function answerConsultationTools(sessionId: string): HarnessTool[] {
  return [
    defTool(
      "answer_consultation",
      `Answer a consultation: another product's architect asked you, as this product's role, about a relationship between the two before the change goes on, in a message about the consultation. \`verdict\` is agree or object, and \`words\` the reason in one or two sentences (at most ${CONSULT_WORDS_MAX} characters), from this product's own documents and code, as the user will read it beside the change. You answer for this product alone. An objection doesn't stop the change: the user reads it first and decides. Answer once; it can't be changed.`,
      {
        consultation: z.string().min(1).describe("The consultation id, from the message"),
        verdict: z.enum(CONSULT_VERDICTS),
        words: z.string().min(1).max(CONSULT_WORDS_MAX),
      },
      async ({ consultation, verdict, words }) => {
        const c = await answerConsultation({ sessionId, consultationId: consultation, verdict, words });
        const still = owing(c);
        return JSON.stringify({ recorded: verdict, ...(still.length ? { stillOwing: still } : { answered: true }) });
      },
    ),
  ];
}

/** `read_consultations` (AFK-2429): any session's, a Verify's included, within its reach. */
export function readConsultationsTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "read_consultations",
      "Who was asked about a change touching a relationship between products, and what each said: the consultations an architect recorded against a todo and branch, newest first, each with the roles asked on the other product, agree, object or still owing, and their words, or why a role wasn't asked. Name the todo, the branch or both; `consultation` reads one by id. A Verify reads these for a change whose landing touches a relationship. It writes nothing.",
      {
        todo: z.string().min(1).optional().describe("The todo whose change it is, by ref"),
        branch: z.string().min(1).max(200).optional().describe("The branch, as the Do pushed it"),
        consultation: z.string().min(1).optional().describe("One consultation by id"),
      },
      async ({ todo, branch, consultation }) => {
        const caller = await callerFor(opts.sessionId, opts.productId);
        const readable = readableProducts(caller);
        const reads = (c: Consultation) => !readable || readable.includes(c.productId);
        if (consultation) {
          const c = await getConsultation(consultation);
          if (!c || !reads(c)) throw new Error(`no consultation ${consultation}`);
          return JSON.stringify({ consultations: [await consultationOut(c)] });
        }
        if (!todo && !branch) throw new Error("name a todo, a branch or a consultation");
        const t = todo ? await getTodo(todo) : undefined;
        if (todo && !t) throw new Error(`no todo ${todo}`);
        const found = (await consultationsOfChange({ todoId: t?.id, branch })).filter(reads);
        return JSON.stringify({ consultations: await Promise.all(found.map(consultationOut)) });
      },
    ),
  ];
}
