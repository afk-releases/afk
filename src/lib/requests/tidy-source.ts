import type { AnswerSource } from "../domain/requests";
import { getTodo, listProductNames } from "../store/bound/products";
import type { StoredRequest } from "../store/requests";
import { PressRefused } from "./team-press";

const refuse = (words: string): never => {
  throw new PressRefused(words, 400);
};

export async function sourceOf(where: string, { clientId, answers, tidiedFor }: { clientId: string; answers: StoredRequest; tidiedFor: string }): Promise<AnswerSource> {
  const names = await listProductNames();
  const ofClient = (productId: string | null) => names.some((p) => p.id === productId && p.clientId === clientId);
  const id = where.replace(/^doc:/, "");
  if (/^[0-9a-f-]{36}$/i.test(id)) return await docSource(id, { where, clientId, ofClient, tidiedFor });
  const todo = await getTodo(where);
  const request = todo?.hold === "request" && ofClient(todo.productId) ? todo : null;
  if (!request) return refuse(`${where} is neither a document's id nor a request of this client: name a document search_docs found, or a request read_team_requests lists as answered.`);
  if (request.id === answers.id) refuse(`${answers.ref} can't be answered by itself.`);
  return { kind: "todo", todoId: request.id, ref: request.ref, productId: request.productId, productName: names.find((p) => p.id === request.productId)?.name ?? null, tidiedFor };
}

/** A document of the team's client, or of one of its products or their todos, as where an answer was found. */
async function docSource(id: string, { where, clientId, ofClient, tidiedFor }: { where: string; clientId: string; ofClient: (productId: string | null) => boolean; tidiedFor: string }): Promise<AnswerSource> {
  const { getDoc } = await import("../store/bound/docs");
  const doc = await getDoc(id);
  const todoProduct = doc?.todoId ? ((await getTodo(doc.todoId))?.productId ?? null) : null;
  const productId = doc?.productId ?? todoProduct;
  const ours = doc?.clientId === clientId || ofClient(productId);
  if (!doc || !ours) return refuse(`${where} isn't a document of this client or its products: name one search_docs found.`);
  return { kind: "doc", docId: doc.id, title: doc.title, productId: doc.clientId ? null : productId, clientId: doc.clientId, tidiedFor };
}

/** What a tidy did, as the session is told it. */
