import { describe, expect, it } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc, updateDoc } from "@/lib/store/bound/docs";
import { createEpic } from "@/lib/store/bound/epics";
import { addJourney } from "@/lib/store/bound/journeys";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, setProductRole, setTodoAcceptance, setTodoOnActivity } from "@/lib/store/bound/products";
import { placeRow, setMilestone, setRoadmapPosition } from "@/lib/store/bound/roadmap";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { milestoneKey } from "@/lib/order";
import { measure } from "@/lib/statement-budget";
import { type ManagersPayload } from "@/lib/domain/role-pages";
import { OPS_POLICY_TITLE } from "@/lib/domain/sessions";
import { GET } from "./route";

const tag = () => Math.random().toString(36).slice(2);

/** A product with the product manager, the tech lead and the ops manager on, each with a document of its own. */
async function board(clientId?: string) {
  const product = await createProduct(`Roles ${tag()}`, clientId ? { clientId } : {});
  for (const role of ["product_manager", "tech_lead", "ops_manager"] as const) await setProductRole(product.id, role, true);
  await createDoc({ productId: product.id, roleJob: "product_manager" }, "Roadmap", "# Roadmap");
  const standard = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", "# Verification");
  await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Quality register", "# Quality");
  await createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "# Ops policy");
  return { product, standard };
}

async function read(productId: string, query: string, headers: Record<string, string> = {}) {
  const res = await GET(new Request(`http://x/api/products/${productId}/managers${query}`, { headers }), {
    params: Promise.resolve({ id: productId }),
  });
  return { res, body: res.status === 200 ? ((await res.json()) as ManagersPayload) : null };
}

/* AFK-2566. Each role's tab names its role and is sent only what it draws. */
describe("GET /api/products/[id]/managers", () => {
  it("sends a role's tab that role's documents alone", async () => {
    const { product } = await board();
    const { body } = await read(product.id, "?role=tech_lead");
    expect(body!.otherRoles.map((r) => r.role)).toEqual(["tech_lead"]);
    expect(body!.otherRoles[0].docs.map((d) => [d.title, d.content])).toEqual([
      ["Quality register", "# Quality"],
      ["Verification standard", "# Verification"],
    ]);
    expect(body!.roadmap).toBeNull();
    expect(body).not.toHaveProperty("trust");
    expect(body!.since).toBeNull();
  });

  it("sends the product manager's tab the Roadmap and what it did since, and the ops manager's its documents, with no trust (AFK-1010)", async () => {
    const { product } = await board();
    const pm = (await read(product.id, "?role=product_manager")).body!;
    expect(pm.roadmap?.content).toBe("# Roadmap");
    expect(pm.otherRoles).toEqual([]);
    expect(pm).not.toHaveProperty("trust");
    expect(pm.since).toMatchObject({ placed: [], movedBack: [], filed: [], looseEnds: [] });
    const ops = (await read(product.id, "?role=ops_manager")).body!;
    expect(ops.otherRoles.map((r) => [r.role, r.docs.map((d) => d.title)])).toEqual([["ops_manager", [OPS_POLICY_TITLE]]]);
    expect(ops).not.toHaveProperty("trust");
    expect(ops.roadmap).toBeNull();
    expect(ops.since).toBeNull();
  });

  it("sends a tab that names no role, as the release before's does, the whole answer", async () => {
    const { product } = await board();
    const body = (await read(product.id, "")).body!;
    expect(body.roadmap?.title).toBe("Roadmap");
    expect(body.otherRoles.map((r) => r.role)).toEqual(["tech_lead", "ops_manager"]);
    // Auto-mode entries are retired (AFK-1010), and no release still reading the key runs.
    expect(body).not.toHaveProperty("trust");
    expect(body.since).not.toBeNull();
  });

  it("answers a nudge with nothing changed 304, and a document's edit with its new answer", async () => {
    const { product, standard } = await board();
    const first = await read(product.id, "?role=tech_lead");
    const etag = first.res.headers.get("etag")!;
    expect(etag).toBeTruthy();
    const again = await read(product.id, "?role=tech_lead", { "if-none-match": etag });
    expect(again.res.status).toBe(304);
    await updateDoc(standard.id, { content: "# Verification, edited" });
    const edited = await read(product.id, "?role=tech_lead", { "if-none-match": etag });
    expect(edited.res.status).toBe(200);
    expect(edited.body!.otherRoles[0].docs.find((d) => d.id === standard.id)?.content).toBe("# Verification, edited");
  });

  it("reads what the product manager did since in the same statements at a few lines and at many", async () => {
    const { product } = await board();
    const pm = await createSession("product", product.id, "Sitting", "product_manager");
    /** `n` more of each kind of line: a todo it filed, one it placed, an epic it placed and one it moved back. */
    const more = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await createTodo(product.id, `Filed ${i}`, { creator: "agent", sessionId: pm.id });
        const placed = await createTodo(product.id, `Placed ${i}`, { creator: "human" });
        await appendSessionEvent(pm.id, "todo_readied", { todoIds: [placed.id] });
        const epic = await createEpic({ productId: product.id, title: `Epic ${i}` });
        await appendSessionEvent(pm.id, "epic_placed", { epicId: epic.id, at: "front", back: false });
        await appendSessionEvent(pm.id, "epic_placed", { epicId: epic.id, at: "out", back: true, why: "Not now" });
      }
    };
    const look = () => GET(new Request(`http://x/api/products/${product.id}/managers?role=product_manager`), { params: Promise.resolve({ id: product.id }) });
    await more(2);
    const few = await measure(look);
    await more(8);
    const many = await measure(look);
    const lines = (await (await look()).json()) as ManagersPayload;
    expect(lines.since!.filed).toHaveLength(10);
    expect(lines.since!.placed.length).toBeGreaterThanOrEqual(20);
    expect(lines.since!.movedBack).toHaveLength(10);
    expect(many.count).toBe(few.count);
  });

  /*
   * AFK-3786. What the product manager did since can name work on a product
   * of the same client that the reader holds no role on: a todo it filed
   * there, an epic homed there that it placed here or pushed back, and a
   * pushed row named only by its stored name. Each section says those as a
   * count; a Member of both is sent them whole.
   */
  describe("what the product manager did since, cut by the reader's sight", () => {
    async function twoProducts() {
      const client = await createClient(`Client ${tag()}`);
      const { product: here } = await board(client.id);
      const there = await createProduct(`Elsewhere ${tag()}`, { clientId: client.id });
      const pm = await createSession("product", here.id, "Sitting", "product_manager");
      // This product's own: a todo filed, an epic placed, a milestone and a journey pushed back.
      await createTodo(here.id, "Our filing", { creator: "agent", sessionId: pm.id });
      const ours = await createEpic({ productId: here.id, title: "Our epic" });
      const ourMilestone = await createTodo(here.id, "Our milestone", { creator: "human" });
      // The other product's: a todo filed there, an epic homed there placed and moved back, its milestone pushed back.
      const secret = `Secret ${tag()}`;
      const theirs = await createTodo(there.id, `${secret} filing`, { creator: "agent", sessionId: pm.id });
      const theirEpic = await createEpic({ productId: there.id, title: `${secret} epic` });
      const theirMilestone = await createTodo(there.id, `${secret} milestone`, { creator: "human" });
      await appendSessionEvent(pm.id, "epic_placed", { epicId: ours.id, at: "front", back: false });
      await appendSessionEvent(pm.id, "epic_placed", { epicId: theirEpic.id, at: "end", back: false });
      await appendSessionEvent(pm.id, "epic_placed", {
        epicId: ours.id,
        at: "front",
        back: false,
        why: "Ahead on purpose",
        pushed: [
          { key: `milestone:${ourMilestone.id}`, name: `${ourMilestone.ref} Our milestone` },
          { key: "journey:j1", name: "J-1 Our journey" },
          { key: `milestone:${theirMilestone.id}`, name: `${theirMilestone.ref} ${secret} milestone` },
          // A row the memo can't place on any product, such as an exploration's from before epics: cut, never shown.
          { key: "exploration:x1", name: `${secret} exploration` },
        ],
      });
      await appendSessionEvent(pm.id, "epic_placed", { epicId: theirEpic.id, at: "out", back: true, why: `${secret} can wait` });
      const person = (products: Record<string, string>) => ({
        [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products }),
        [PERSON_HEADER]: "person:sam",
      });
      return {
        here,
        there,
        secret,
        refs: [theirs.ref, theirEpic.ref, theirMilestone.ref],
        alone: person({ [here.id]: "member" }),
        both: person({ [here.id]: "member", [there.id]: "member" }),
      };
    }

    it("sends a Member of this product alone a count in place of each section's lines on the other", async () => {
      const w = await twoProducts();
      const { res, body } = await read(w.here.id, "?role=product_manager", w.alone);
      const raw = JSON.stringify(body);
      for (const word of [w.secret, ...w.refs, w.there.name, w.there.id]) expect(raw).not.toContain(word);
      const since = body!.since!;
      expect(since.filed.map((l) => [l.title, l.hidden])).toEqual([
        ["Our filing", undefined],
        ["1 todo on a product you can't see", 1],
      ]);
      expect(since.placed.map((l) => [l.title, l.hidden ?? 0])).toEqual([
        ["Our epic", 0],
        ["Our epic", 0],
        ["1 epic on a product you can't see", 1],
      ]);
      const cut = since.movedBack.find((l) => l.hidden);
      expect(cut).toEqual({ ref: "", title: "3 epics on products you can't see", at: expect.any(String), hidden: 3, why: "", out: false });
      expect(since.movedBack.filter((l) => !l.hidden).map((l) => l.title)).toEqual(["Our milestone", "J-1 Our journey"]);
      expect(res.headers.get("etag")).toBeTruthy();
    });

    it("sends a Member of both products every line it can place whole, and a different ETag from the one cut", async () => {
      const w = await twoProducts();
      const alone = await read(w.here.id, "?role=product_manager", w.alone);
      const { res, body } = await read(w.here.id, "?role=product_manager", w.both);
      const since = body!.since!;
      expect([...since.filed, ...since.placed].some((l) => l.hidden)).toBe(false);
      expect(since.filed.map((l) => l.title)).toEqual(["Our filing", `${w.secret} filing`]);
      expect(since.placed.map((l) => l.title)).toEqual(["Our epic", `${w.secret} epic`, "Our epic"]);
      expect(since.movedBack.map((l) => l.title)).toEqual([
        "Our milestone",
        "J-1 Our journey",
        `${w.secret} milestone`,
        `${w.secret} epic`,
        // Named by its stored name alone, on no product the memo knows: only someone who sees everything is sent it.
        "1 epic on a product you can't see",
      ]);
      expect(res.headers.get("etag")).not.toBe(alone.res.headers.get("etag"));
    });
  });
});

/* AFK-12522. The product manager's tab carries the roadmap's milestones in its order. */
describe("the roadmap's milestones on the managers read", () => {
  async function milestone(productId: string, title: string) {
    const m = await createTodo(productId, title, BY_HUMAN);
    await setMilestone(BY_PLATFORM, m.id, true);
    return m;
  }

  it("lists reached, placed and waiting milestones in order, with their counts and journeys, a reached one with no work unbarred, and leaves out one closed as won't do", async () => {
    const { product } = await board();
    const journey = await addJourney({ productId: product.id, title: "A member books a class", roles: ["Member"], why: "Classes fill without a call." });

    const reached = await milestone(product.id, "Timetable on the web");
    const built = await createTodo(product.id, "The timetable", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, reached.id, built.id);
    await setTodoState(BY_PLATFORM, built.id, "closed", "done");
    // A need closed as won't do counts in neither figure.
    const droppedNeed = await createTodo(product.id, "A dropped step", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, reached.id, droppedNeed.id);
    await setTodoState(BY_PLATFORM, droppedNeed.id, "closed", "wont_do");
    await setTodoState(BY_PLATFORM, reached.id, "closed", "done");
    // Reached with nothing ever in it: no bar, so its row reads No work in it yet.
    const bare = await milestone(product.id, "Reached with no work");
    await setTodoState(BY_PLATFORM, bare.id, "closed", "done");

    const later = await milestone(product.id, "Instructors run their day");
    const waiting = await milestone(product.id, "Payments at the door");
    await setTodoAcceptance(BY_PLATFORM, waiting.id, `1. A walk-in pays.\nJourney: ${journey.ref}`);
    await setRoadmapPosition(later.id, 4);
    await setRoadmapPosition(waiting.id, 3);

    const placed = await milestone(product.id, "Members book online");
    const work = await createTodo(product.id, "Booking a class", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, placed.id, work.id);
    await setTodoOnActivity(BY_PLATFORM, work.id, true);
    await placeRow(BY_PLATFORM, product.id, milestoneKey(placed.id));

    const dropped = await milestone(product.id, "Dropped at a rethink");
    await setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");

    const { body } = await read(product.id, "?role=product_manager");
    expect(body!.milestones!.map((m) => [m.ref, m.stands.kind, m.status && [m.status.done, m.status.running], m.journeys])).toEqual([
      [reached.ref, "reached", [1, 0], []],
      [bare.ref, "reached", null, []],
      [placed.ref, "under_way", [0, 1], []],
      [waiting.ref, "waiting", null, ["being_built"]],
      [later.ref, "waiting", null, []],
    ]);
    expect((await read(product.id, "?role=tech_lead")).body!.milestones).toBeNull();
  });

  it("sends an empty list where the product has no milestone", async () => {
    const { product } = await board();
    expect((await read(product.id, "?role=product_manager")).body!.milestones).toEqual([]);
  });
});
