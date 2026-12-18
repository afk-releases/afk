import type { PersonState } from "@/lib/domain/person-state";

/**
 * What the tests of a person's state (AFK-14300) share: what each read
 * answers, the nav naming the client, the Ask, Jo, and a sender that keeps
 * each body it sends.
 */

/** What each read the dialogs make answers: who can act on the Ask, the client's teams, and the open requests of one. */
export const READS: Record<string, unknown> = {
  "/api/todos/a1/owner": {
    current: null,
    heading: "",
    people: [
      { id: "jo", name: "Jo Bell", role: "Member at acme-shop" },
      { id: "ana", name: "Ana Ruiz", role: "Member at acme-shop" },
      { id: "sam", name: "Sam Okafor", role: "Admin at Acme Ltd" },
    ],
  },
  "/api/clients/c1/teams": { client: { id: "c1", slug: "acme", name: "Acme Ltd" }, teams: [{ id: "t1", name: "Payments platform" }], apart: false, steers: true, admin: false },
  "/api/teams/t1/brief": { requests: [{ id: "r1", ref: "ACME-160", title: "Which refund API version stays supported after March?" }] },
};

/** The nav, naming acme-shop's client. */
export const NAV = { nav: { clients: [{ id: "c1", name: "Acme Ltd", slug: "acme", products: [{ id: "p1", name: "acme-shop", slug: "acme-shop" }] }] } };

export const TODO = { id: "a1", ref: "ACME-150", title: "Submit the payment provider's change form for the refund webhook", productId: "p1" };
export const JO = { id: "jo", name: "Jo Bell" };
export const AT = new Date().toISOString();

/** A sender that keeps each body it sends, and answers with the state afk wrote. */
export function sender(answer: PersonState | null = null) {
  const bodies: unknown[] = [];
  const send = (async (opts?: { body?: unknown }) => {
    bodies.push(opts?.body);
    return { ok: true, status: 200, data: { person: answer } };
  }) as never;
  return { send, bodies };
}
