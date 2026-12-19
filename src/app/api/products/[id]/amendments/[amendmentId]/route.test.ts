import { afterEach, describe, expect, it, vi } from "vitest";
import { draftAmendment, getAmendment } from "@/lib/store/bound/amendments";
import { listDecisions } from "@/lib/store/bound/audit";
import { createDoc, getDoc, setDocAccepted, signedDocFor } from "@/lib/store/bound/docs";
import { getArchitectState } from "@/lib/store/bound/architect";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { wireSessionFactories } from "@/lib/session-factories";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { fileFirstDraft } from "@/lib/amendments";
import { PERSON_HEADER } from "@/lib/sign-in";
import { withRequestNote, type RequestNote } from "@/lib/request-note";
import type { AmendedDocument } from "@/lib/domain/amendments";
import { type AmendmentDetail } from "@/lib/domain/activity";
import { type RoleScope } from "@/lib/domain/jobs";
import { ARCHITECTURE_TITLE, SECURITY_STANDARD_TITLE } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { decide, type Lookups } from "@/lib/route-manifest";
import type { Sight } from "@/lib/sight";
import { GET, POST } from "./route";

// Whose document it was hears the answer through a live or woken session, which these tests don't start.
// Each stand-in keeps what reached it, and the request note it ran under, for the test to read.
type Told = { productId: string; whose: AmendedDocument; note: RequestNote | undefined };
type Settled = { trustTodoId: string | undefined; note: RequestNote | undefined };
const { told, settledWidenings, tell, settle } = vi.hoisted(() => {
  const told: Told[] = [];
  const settledWidenings: Settled[] = [];
  return { told, settledWidenings, tell: { hang: false, fail: false }, settle: { hang: false } };
});
vi.mock(import("@/lib/sitting"), async (actual) => {
  const { requestNote } = await import("@/lib/request-note");
  return {
    ...(await actual()),
    tellOwnerOfAmendments: async (productId: string, whose: AmendedDocument) => {
      told.push({ productId, whose, note: requestNote() });
      if (tell.hang) await new Promise(() => {});
      if (tell.fail) throw new Error("the role's session could not be woken");
    },
  };
});
vi.mock(import("@/lib/guardrails/hold"), async (actual) => {
  const { requestNote } = await import("@/lib/request-note");
  return {
    ...(await actual()),
    settleWidenings: async (trustTodoId?: string) => {
      settledWidenings.push({ trustTodoId, note: requestNote() });
      if (settle.hang) await new Promise(() => {});
    },
  };
});

// The architect's check after a first draft's Accept (AFK-4501) runs for real: only the role tell, the session code's boundary, is stood in for.
const { roleTells } = vi.hoisted(() => ({ roleTells: [] as { productId: string; key: string; label: string; message: string; toldBefore: number }[] }));
wireSessionFactories({
  tellRole: async (to, key, said, opts) => {
    roleTells.push({ productId: to.productId, key, label: opts.wakeLabel, message: String(said.message), toldBefore: told.length });
    return { woke: null };
  },
});

afterEach(() => {
  roleTells.length = 0;
  told.length = 0;
  settledWidenings.length = 0;
  Object.assign(tell, { hang: false, fail: false });
  settle.hang = false;
});

/**
 * One amendment as its Inbox pane reads it as it opens (AFK-2116), now that
 * the lean Inbox sends only which amendment an item is.
 */
async function board() {
  const product = await createProduct(`Amending ${Math.random().toString(36).slice(2)}`);
  const ops = await createSession("product", product.id, "Readiness", "ops_manager");
  const policy = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "## Allowed\n\nOn stg: kubectl logs and get.\n");
  await setDocAccepted(policy.id, true);
  const trust = await createTodo(product.id, "Read events on stg", BY_HUMAN, "The Do needs `kubectl get events` to see why a pod restarts.");
  const amendment = await draftAmendment({
    productId: product.id,
    trustTodoId: trust.id,
    sessionId: ops.id,
    oldString: "kubectl logs and get.",
    newString: "kubectl logs, get and events.",
    replaceAll: false,
  });
  return { product, trust, amendment };
}

const get = async (productId: string, amendmentId: string) =>
  await GET(new Request(`http://x/api/products/${productId}/amendments/${amendmentId}`), {
    params: Promise.resolve({ id: productId, amendmentId }),
  });

describe("GET /api/products/[id]/amendments/[amendmentId] (AFK-2116)", () => {
  it("answers the edit and its trust todo's why, and no entry writes (AFK-1010)", async () => {
    const { product, trust, amendment } = await board();
    const res = await get(product.id, amendment.id);
    expect(res.status).toBe(200);
    expect((await res.json()) as AmendmentDetail).toEqual({
      // Its trust todo, and that it names no earlier decision (AFK-13045).
      trust: { ref: trust.ref, title: "Read events on stg" },
      decision: null,
      id: amendment.id,
      document: "ops_manager",
      oldString: "kubectl logs and get.",
      newString: "kubectl logs, get and events.",
      replaceAll: false,
      why: "The Do needs `kubectl get events` to see why a pod restarts.",
      held: [],
    });
  });

  it("carries an Architecture change's document whole, as accepted and as Accept would write it (AFK-2427)", async () => {
    const product = await createProduct(`Architecture ${Math.random().toString(36).slice(2)}`);
    const architect = await createSession("product", product.id, "Architect", "architect");
    const doc = await createDoc({ productId: product.id, roleJob: "architect" }, ARCHITECTURE_TITLE, "C4Container\n  Container(web, \"Server\")\n");
    await setDocAccepted(doc.id, true);
    const trust = await createTodo(product.id, "Add the website", BY_HUMAN, "site/Dockerfile");
    const amendment = await draftAmendment({
      productId: product.id,
      trustTodoId: trust.id,
      sessionId: architect.id,
      oldString: '  Container(web, "Server")\n',
      newString: '  Container(web, "Server")\n  Container(site, "Website")\n',
      replaceAll: false,
      document: "architect",
    });
    const detail = (await (await get(product.id, amendment.id)).json()) as AmendmentDetail;
    expect(detail.views).toEqual({
      before: 'C4Container\n  Container(web, "Server")\n',
      after: 'C4Container\n  Container(web, "Server")\n  Container(site, "Website")\n',
    });
    // Any other document's detail carries none.
    const { product: ops, amendment: opsAmendment } = await board();
    expect(((await (await get(ops.id, opsAmendment.id)).json()) as AmendmentDetail).views).toBeUndefined();
  });

  it("is 404 for an amendment on another product, so a product's readers reach only its own", async () => {
    const { amendment } = await board();
    const other = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    expect((await get(other.id, amendment.id)).status).toBe(404);
    expect((await get(amendment.productId, "no-such-amendment")).status).toBe(404);
  });

  it("is refused to someone whose sight doesn't reach the amendment's product, and read by a Viewer of it", async () => {
    const lookups: Lookups = {
      async scopeOf(_kind, key): Promise<RoleScope> {
        return { kind: "product", id: key };
      },
      async home() {
        return null;
      },
      async clientOf() {
        return null;
      },
    };
    const viewerOf = (productId: string): Sight => ({ all: null, clients: {}, products: { [productId]: "viewer" } });
    const url = new URL("http://x/api/products/p-amended/amendments/a-1");
    expect((await decide("GET", url, viewerOf("p-elsewhere"), lookups)).ok).toBe(false);
    expect((await decide("GET", url, viewerOf("p-amended"), lookups)).ok).toBe(true);
    // Answering it stays an Admin's.
    expect((await decide("POST", url, viewerOf("p-amended"), lookups)).ok).toBe(false);
  });
});

describe("POST /api/products/[id]/amendments/[amendmentId] (AFK-3019)", () => {
  it("records an Accept of a Security standard amendment against the Security standard, not the Ops policy", async () => {
    const { product, trust } = await board();
    const security = await createSession("product", product.id, "Security", "security_lead");
    const standard = await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## Routes\n\nNo route reads a secret.\n");
    await setDocAccepted(standard.id, true);
    const acceptedAt = (await getDoc(standard.id))!.acceptedAt;
    const amendment = await draftAmendment({
      productId: product.id,
      trustTodoId: trust.id,
      sessionId: security.id,
      oldString: "No route reads a secret.",
      newString: "No route reads or logs a secret.",
      replaceAll: false,
      document: "security_lead",
    });
    const res = await answer(product.id, amendment.id, "loopback");
    expect(res.status).toBe(200);
    const row = (await listDecisions({ productId: product.id })).find((d) => d.gate === `amendment:${amendment.id}`);
    expect(row).toMatchObject({ verdict: "approve", policyDocId: standard.id, policyAcceptedAt: acceptedAt });
  });

  /* AFK-3547: what makes a signed document is a person's press alone. */
  it("refuses anything the proxy didn't name as a person, writing nothing", async () => {
    const { product, amendment } = await board();
    const res = await answer(product.id, amendment.id, null);
    expect(res.status).toBe(403);
    expect((await getAmendment(amendment.id))!.outcome).toBeNull();
  });

  it("accepts a first draft into its document, the gate reading it as a first draft (AFK-3547)", async () => {
    const product = await createProduct(`First draft ${Math.random().toString(36).slice(2)}`);
    const lead = await createSession("product", product.id, "Security", "security_lead");
    const { amendment } = await fileFirstDraft({ productId: product.id, document: "security_lead", sessionId: lead.id, content: "## Secrets\n\nNone in logs.\n" });
    const res = await answer(product.id, amendment.id, "loopback");
    expect(res.status).toBe(200);
    const meta = (await signedDocFor(product.id, "security_lead"))!;
    expect((await getDoc(meta.id))!).toMatchObject({ title: SECURITY_STANDARD_TITLE, content: "## Secrets\n\nNone in logs.\n", acceptedAt: expect.any(String) });
    const row = (await listDecisions({ productId: product.id })).find((d) => d.gate === `amendment:${amendment.id}`);
    expect(row).toMatchObject({ verdict: "approve", what: `Approved ${product.name}'s Security standard, first draft` });
  });
});

describe("an Architecture's first draft accepted (AFK-4501)", () => {
  const drawing = (own: string, ...others: string[]) =>
    ["## Context", "", "```mermaid", "C4Context", `  System(own, "${own}", "the product")`, ...others.map((o, i) => `  System(other${i}, "${o}", "another product")`), "```", ""].join("\n");

  /** A client of two products with the architect on in the first, whose drawing draws the second. */
  async function drawn() {
    const tag = Math.random().toString(36).slice(2);
    const client = await createClient(`Drawn ${tag}`);
    const product = await createProduct(`Drawn orders ${tag}`, { clientId: client.id });
    const other = await createProduct(`Drawn till ${tag}`, { clientId: client.id });
    await setProductRole(product.id, "architect", true);
    const architect = await createSession("product", product.id, "Architect", "architect");
    return { product, other, architect, content: drawing(product.name, other.name) };
  }

  it("checks the views at once, after the architect hears the answer, and tells it of each product drawn with nothing recorded", async () => {
    const { product, other, architect, content } = await drawn();
    const first = await fileFirstDraft({ productId: product.id, document: "architect", sessionId: architect.id, content });
    expect((await answer(product.id, first.amendment.id, "loopback")).status).toBe(200);
    await vi.waitFor(async () => expect((await getArchitectState(product.id))?.driftWokeAt).toEqual(expect.any(String)));
    const state = (await getArchitectState(product.id))!;
    expect(state.checkedAt).toEqual(expect.any(String));
    expect(state.drift).toMatchObject({ unrecorded: [other.name] });
    expect(roleTells).toEqual([{ productId: product.id, key: "architect_drift", label: "First draft accepted", message: expect.stringContaining(`- ${other.name}`), toldBefore: 1 }]);
    expect(told.map((t) => t.whose)).toEqual(["architect"]);
  });

  it("leaves a change to an accepted Architecture, and a declined first draft, to the weekly check", async () => {
    const { product, architect, content } = await drawn();
    const doc = await createDoc({ productId: product.id, roleJob: "architect" }, ARCHITECTURE_TITLE, content);
    await setDocAccepted(doc.id, true);
    const trust = await createTodo(product.id, "Rename it", BY_HUMAN, "why");
    const change = await draftAmendment({ productId: product.id, trustTodoId: trust.id, sessionId: architect.id, oldString: "the product", newString: "the app", replaceAll: false, document: "architect" });
    expect((await answer(product.id, change.id, "loopback")).status).toBe(200);

    const declined = await drawn();
    const first = await fileFirstDraft({ productId: declined.product.id, document: "architect", sessionId: declined.architect.id, content: declined.content });
    expect((await answer(declined.product.id, first.amendment.id, "loopback", "rejected", "Not yet")).status).toBe(200);

    await vi.waitFor(() => expect(told).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 100));
    expect((await getArchitectState(product.id))?.checkedAt ?? null).toBeNull();
    expect((await getArchitectState(declined.product.id))?.checkedAt ?? null).toBeNull();
    expect(roleTells).toEqual([]);
  });
});

/*
 * AFK-4710: telling the owner can wake its role's session, a wait on
 * another session past the door's 15 s cut. The vote and the settled
 * amendment are written first, so the route replies then, and the tell and
 * the widenings go on after it.
 */
describe("POST /api/products/[id]/amendments/[amendmentId] replies inside the door's cut (AFK-4710)", () => {
  async function securityAmendment() {
    const { product, trust } = await board();
    const security = await createSession("product", product.id, "Security", "security_lead");
    const standard = await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## Routes\n\nNo route reads a secret.\n");
    await setDocAccepted(standard.id, true);
    const amendment = await draftAmendment({
      productId: product.id,
      trustTodoId: trust.id,
      sessionId: security.id,
      oldString: "No route reads a secret.",
      newString: "No route reads or logs a secret.",
      replaceAll: false,
      document: "security_lead",
    });
    return { product, trust, amendment };
  }

  it("replies once the vote and the settled amendment are written, however long the tell and the widenings wait", async () => {
    const { product, amendment } = await securityAmendment();
    tell.hang = true;
    settle.hang = true;
    const began = Date.now();
    const res = await answer(product.id, amendment.id, "loopback");
    expect(Date.now() - began).toBeLessThan(15_000);
    expect(res.status).toBe(200);
    expect((await getAmendment(amendment.id))!.outcome).toBe("accepted");
    expect((await listDecisions({ productId: product.id })).some((d) => d.gate === `amendment:${amendment.id}`)).toBe(true);
    expect(told.map(({ productId, whose }) => ({ productId, whose }))).toEqual([{ productId: product.id, whose: "security_lead" }]);
    // The widenings wait their turn behind the tell, which never ends here.
    expect(settledWidenings).toEqual([]);
  });

  it("still tells the owner and then settles the widenings, and replies the same where the tell fails", async () => {
    const { product, trust, amendment } = await securityAmendment();
    tell.fail = true;
    const res = await answer(product.id, amendment.id, "loopback");
    expect(res.status).toBe(200);
    expect(told.map((t) => t.whose)).toEqual(["security_lead"]);
    await vi.waitFor(() => expect(settledWidenings.map((s) => s.trustTodoId)).toEqual([trust.id]));
  });

  it("settles no widenings for any other document", async () => {
    const { product, amendment } = await board();
    const res = await answer(product.id, amendment.id, "loopback");
    expect(res.status).toBe(200);
    expect(told.map((t) => t.whose)).toEqual(["ops_manager"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(settledWidenings).toEqual([]);
  });

  /* Verification standard 2.44: what goes on after the reply is the server's own work, never the person's request. */
  it("tells and settles outside the request's note", async () => {
    const { product, trust, amendment } = await securityAmendment();
    const note: RequestNote = { statements: 0, bytes: null, source: "person" };
    const res = await withRequestNote(note, () => answer(product.id, amendment.id, "loopback"));
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(settledWidenings.map((s) => s.trustTodoId)).toEqual([trust.id]));
    expect(told.map((t) => t.note)).toEqual([undefined]);
    expect(settledWidenings.map((s) => s.note)).toEqual([undefined]);
  });
});

/* AFK-13045: amendments named together are answered once, held to the ids the pane showed. */
describe("answering a set of amendments", () => {
  async function set() {
    const { product, trust, amendment } = await board();
    const standard = await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n\nSessions read stg's logs.\n");
    await setDocAccepted(standard.id, true);
    const security = await createSession("product", product.id, "Security", "security_lead");
    const other = await createTodo(product.id, "Fence stg's events", BY_HUMAN);
    const fenced = await draftAmendment({
      productId: product.id,
      trustTodoId: other.id,
      sessionId: security.id,
      oldString: "read stg's logs.",
      newString: "read stg's logs and events.",
      replaceAll: false,
      document: "security_lead",
      with: [trust.id],
    });
    return { product, amendment, fenced, standard };
  }

  it("refuses an answer to fewer amendments than the set holds, recording nothing", async () => {
    const { product, amendment, fenced } = await set();
    const res = await answer(product.id, amendment.id, "loopback");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "the amendments answered together have changed since this was opened: open it again" });
    expect((await getAmendment(fenced.id))!.outcome).toBeNull();
    expect((await listDecisions({ productId: product.id })).filter((d) => d.gate?.startsWith("amendment:"))).toEqual([]);
  });

  it("writes every member on one Accept, and tells each document's role", async () => {
    const { product, amendment, fenced, standard } = await set();
    const res = await answer(product.id, amendment.id, "loopback", "accepted", undefined, [fenced.id, amendment.id]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { amendment: { id: string; outcome: string }; amendments: { id: string; outcome: string }[] };
    expect(body.amendment).toMatchObject({ id: amendment.id, outcome: "accepted" });
    expect(body.amendments.map((a) => a.outcome)).toEqual(["accepted", "accepted"]);
    expect((await getDoc(standard.id))!.content).toBe("## The fence\n\nSessions read stg's logs and events.\n");
    await vi.waitFor(() => expect(told.map((t) => t.whose).sort()).toEqual(["ops_manager", "security_lead"]));
  });
});

describe("answering amendments carrying one decision (AFK-14538)", () => {
  it("answers two nobody linked as one set, refusing an answer to one alone", async () => {
    // The board's own amendment names no decision, so it stays apart.
    const { product } = await board();
    const decision = { kind: "plan" as const, id: "plan-1" };
    const draft = async (title: string, oldString: string, newString: string) =>
      await draftAmendment({ productId: product.id, trustTodoId: (await createTodo(product.id, title, BY_HUMAN)).id, sessionId: null, oldString, newString, replaceAll: false, decision });
    const events = await draft("Read events on stg", "## Allowed", "## Allowed on stg");
    const pods = await draft("Read pods on stg", "On stg:", "On stg, pods included:");
    expect((await answer(product.id, pods.id, "loopback")).status).toBe(409);
    const res = await answer(product.id, pods.id, "loopback", "accepted", undefined, [events.id, pods.id]);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { amendments: { id: string; outcome: string }[] }).amendments.map((a) => [a.id, a.outcome])).toEqual([
      [events.id, "accepted"],
      [pods.id, "accepted"],
    ]);
  });
});

function answer(productId: string, amendmentId: string, who: string | null, outcome = "accepted", note?: string, set?: string[]) {
  return POST(
    new Request(`http://x/api/products/${productId}/amendments/${amendmentId}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(who ? { [PERSON_HEADER]: who } : {}) },
      body: JSON.stringify({ outcome, ...(note ? { note } : {}), ...(set ? { set } : {}) }),
    }),
    { params: Promise.resolve({ id: productId, amendmentId }) },
  );
}
