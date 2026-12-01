import { describe, expect, it } from "vitest";
import { draftAmendment } from "@/lib/store/bound/amendments";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { addJourney } from "@/lib/store/bound/journeys";
import { createProduct, setTodoHold, setTodoIncident, setTodoReading } from "@/lib/store/bound/products";
import { placeRow, setMilestone } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { type EpicPreview, type ExplorationPreview, type TodoPreview } from "@/lib/domain/journeys";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { milestoneKey } from "@/lib/order";
import { GET } from "./route";

const tag = () => Math.random().toString(36).slice(2);

async function read(ref: string, headers: Record<string, string> = {}) {
  const res = await GET(new Request(`http://x/api/todos/${ref}/preview`, { headers }), { params: Promise.resolve({ id: ref }) });
  return { status: res.status, body: await res.json() };
}

describe("GET /api/todos/[id]/preview", () => {
  /* AFK-1825. A manager's session is minted a ref like an exploration's, and
     its card names its role, so the preview says which role it is. */
  it("says a manager's session is that role's, not an exploration", async () => {
    const product = await createProduct(`Website ${tag()}`);
    const lead = await createSession("product", product.id, "Upkeep ran dry", "delivery_lead");
    const { status, body } = await read(lead.ref!);
    expect(status).toBe(200);
    const preview = body as ExplorationPreview;
    expect(preview).toMatchObject({
      names: "exploration",
      ref: lead.ref,
      title: "Upkeep ran dry",
      where: { altitude: "product", id: product.id, name: product.name },
      role: "delivery_lead",
      pass: null,
    });
  });

  it("tells a pass and an exploration apart from a manager", async () => {
    const product = await createProduct(`Website ${tag()}`);
    const pass = await createSession("product", product.id, "Codebase pass", "architecture");
    const exploration = await createSession("product", product.id, "Exploring");
    expect((await read(pass.ref!)).body).toMatchObject({ pass: "architecture", role: null });
    expect((await read(exploration.ref!)).body).toMatchObject({ pass: null, role: null });
  });

  /* AFK-1825. An ask or a trust todo wears its hold's icon on the card. */
  it("carries a todo's hold beside its kind", async () => {
    const product = await createProduct(`Website ${tag()}`);
    const ask = await createTodo(product.id, "An ask", BY_HUMAN);
    await setTodoReading(ask.id, { kind: "proof", size: "M", landsCode: true, reason: null, model: "Sonnet" });
    await setTodoHold(ask.id, "ask", null, null);
    const plain = await createTodo(product.id, "A todo", BY_HUMAN);
    expect((await read(ask.ref)).body as TodoPreview).toMatchObject({ names: "todo", kind: "proof", hold: "ask" });
    expect((await read(plain.ref)).body as TodoPreview).toMatchObject({ names: "todo", hold: null });
  });

  /* AFK-11181. A trust todo's icon on the card names the document its amendment edits. */
  it("carries the document a trust todo amends, for its icon's word", async () => {
    const product = await createProduct(`Website ${tag()}`);
    const ops = await createSession("product", product.id, "Readiness", "ops_manager");
    const trust = await createTodo(product.id, "A Security standard trust todo", BY_HUMAN);
    await setTodoHold(trust.id, "trust", null, null);
    const bare = await createTodo(product.id, "A trust todo with nothing drafted", BY_HUMAN);
    await setTodoHold(bare.id, "trust", null, null);
    await draftAmendment({ productId: product.id, trustTodoId: trust.id, sessionId: ops.id, oldString: "a", newString: "b", replaceAll: false, document: "security_lead" });
    const card = (await read(trust.ref)).body as TodoPreview;
    expect(card).toMatchObject({ hold: "trust", amends: "security_lead" });
    expect(card).not.toHaveProperty("agreement");
    expect((await read(bare.ref)).body).not.toHaveProperty("amends");
  });

  /* AFK-11833. The badge names a Working agreement where the icon does, so the place carries it too. */
  it("puts a Working agreement's word on an unmanaged product's trust place", async () => {
    const product = await createProduct(`Payments ${tag()}`, { managed: false });
    const ops = await createSession("product", product.id, "Readiness", "ops_manager");
    const trust = await createTodo(product.id, "An agreement trust todo", BY_HUMAN);
    await setTodoHold(trust.id, "trust", null, null);
    await draftAmendment({ productId: product.id, trustTodoId: trust.id, sessionId: ops.id, oldString: "a", newString: "b", replaceAll: false, document: "ops_manager" });
    const card = (await read(trust.ref)).body as TodoPreview;
    expect(card).toMatchObject({ hold: "trust", amends: "ops_manager", agreement: true, place: { on: "trust", amends: "ops_manager", agreement: true } });
  });

  /* AFK-4028. The card wears the incident badge, so it carries the line. */
  it("carries a todo's incident line, and null once it is cleared", async () => {
    const product = await createProduct(`Website ${tag()}`);
    const t = await createTodo(product.id, "An incident", BY_HUMAN);
    await setTodoIncident(BY_PLATFORM, t.id, "stg returns 502");
    expect((await read(t.ref)).body as TodoPreview).toMatchObject({ names: "todo", incident: "stg returns 502" });
    await setTodoIncident(BY_PLATFORM, t.id, null);
    expect((await read(t.ref)).body as TodoPreview).toMatchObject({ names: "todo", incident: null });
  });

  it("answers an epic's ref with its card, and a ref naming nothing with a 404", async () => {
    const product = await createProduct(`Website ${tag()}`);
    const epic = await createEpic({ productId: product.id, title: "An epic" });
    expect((await read(epic.ref)).body).toMatchObject({ names: "epic", ref: epic.ref, colour: epic.colour });
    expect((await read("ZZZZ-999999")).status).toBe(404);
  });

  /* AFK-1850: a journey's card is its title, where it stands and its roles. */
  it("answers a journey's ref with its card", async () => {
    const product = await createProduct(`Website ${tag()}`);
    const journey = await addJourney({ productId: product.id, title: "A guest pays", roles: ["Guest", "Server"], why: "Money." });
    expect((await read(journey.ref)).body).toEqual({
      names: "journey",
      ref: journey.ref,
      title: "A guest pays",
      state: "being_built",
      roles: ["Guest", "Server"],
      productId: product.id,
      productName: product.name,
    });
  });

  /* AFK-3455: an open milestone's card says its place on Plan, from 1, and
     null while its row isn't placed; no other todo carries one. */
  it("carries an open milestone's place on Plan", async () => {
    const product = await createProduct(`Website ${tag()}`);
    const m = await createTodo(product.id, "The line works", BY_HUMAN);
    await setMilestone(BY_PLATFORM, m.id, true);
    expect((await read(m.ref)).body as TodoPreview).toMatchObject({ milestone: true, planPlace: null });
    await placeRow(BY_PLATFORM, product.id, milestoneKey(m.id), "end");
    expect((await read(m.ref)).body as TodoPreview).toMatchObject({ planPlace: 1 });
    const plain = await createTodo(product.id, "A todo", BY_HUMAN);
    expect((await read(plain.ref)).body).not.toHaveProperty("planPlace");
  });

  /* AFK-3455: an epic's card names the one session that drew it, cut for a
     reader who can't see that session's scope; several drawers are counted. */
  it("names an epic's one drawer, cut by sight, and counts several", async () => {
    const product = await createProduct(`Website ${tag()}`);
    const elsewhere = await createProduct(`Elsewhere ${tag()}`);
    const exploration = await createSession("product", product.id, "Watched in production");
    const epic = await createEpic({ productId: product.id, title: "Watched" });
    for (const title of ["one", "two"]) {
      const t = await createTodo(product.id, title, { creator: "agent", sessionId: exploration.id });
      await setTodoEpic(BY_PLATFORM, t.id, epic.id);
    }
    const seen = (await read(epic.ref)).body as EpicPreview;
    expect(seen).toMatchObject({ drawnBy: 1, drawer: { ref: exploration.ref, sessionId: exploration.id } });
    const viewer = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [elsewhere.id]: "viewer" } }), [PERSON_HEADER]: "person:ann" };
    expect(((await read(epic.ref, viewer)).body as EpicPreview).drawer).toBeNull();

    const other = await createSession("product", product.id, "Another look");
    const third = await createTodo(product.id, "three", { creator: "agent", sessionId: other.id });
    await setTodoEpic(BY_PLATFORM, third.id, epic.id);
    expect((await read(epic.ref)).body).toMatchObject({ drawnBy: 2, drawer: null });
  });
});
