import { describe, expect, it } from "vitest";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { createProduct } from "@/lib/store/bound/products";
import { noteRouteFlag, routeHolds } from "@/lib/store/bound/route-readings";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { routeDecisionTools } from "./route-decision";

const NOW = new Date("2026-11-20T12:00:00.000Z");

/** afk's product, another product, a standing Q1 row on a route of its own, and an open todo on each list. */
async function standing() {
  const id = Math.random().toString(36).slice(2);
  const [afk, other] = [await createProduct(`afk ${id}`), await createProduct(`Other ${id}`)];
  const route = `/api/decided-${id}`;
  await noteRouteFlag({ version: `v-${id}`, method: "GET", route, kind: "target", quality: "Q1", reading: { p95: 1800, beforeP95: null, beforeVersion: null, requests: 40, errors: 0, target: 1000 } }, NOW.toISOString());
  const [mine, theirs] = [await createTodo(afk.id, `Make ${route} fast`, BY_HUMAN), await createTodo(other.id, `Make ${route} fast`, BY_HUMAN)];
  return { afk, route, mine, theirs };
}

const decide = (afk: { id: string; name: string }, args: Record<string, unknown>) =>
  routeDecisionTools("tech-lead-session", async () => afk as never, () => NOW)[0].run({ method: "GET", kind: "target", quality: "Q1", ...args } as never) as Promise<string>;

/* AFK-7384: an open todo on afk's own list holds a standing route row's fix. */
describe("decide_route_flag", () => {
  it("records the hold, with the row's reading and the session that decided it", async () => {
    const t = await standing();
    const out = JSON.parse(await decide(t.afk, { route: t.route, todo: t.mine.ref }));
    expect(out.decided).toMatchObject({ route: t.route, todo: t.mine.ref, reading: { p95: 1800 }, decidedAt: NOW.toISOString() });
    expect((await routeHolds()).find((h) => h.route === t.route)).toMatchObject({ todo: t.mine.ref, open: true, decidedBy: "tech-lead-session", liftedAt: null });
  });

  it("refuses a todo on another product's list", async () => {
    const t = await standing();
    await expect(decide(t.afk, { route: t.route, todo: t.theirs.ref })).rejects.toThrow(`no todo ${t.theirs.ref} on ${t.afk.name}'s list`);
    expect((await routeHolds()).some((h) => h.route === t.route)).toBe(false);
  });

  it("refuses a closed todo", async () => {
    const t = await standing();
    await setTodoState(BY_PLATFORM, t.mine.id, "closed");
    await expect(decide(t.afk, { route: t.route, todo: t.mine.ref })).rejects.toThrow(`${t.mine.ref} is closed`);
    expect((await routeHolds()).some((h) => h.route === t.route)).toBe(false);
  });

  it("refuses a route with no row standing", async () => {
    const t = await standing();
    await expect(decide(t.afk, { route: `${t.route}/none`, todo: t.mine.ref })).rejects.toThrow("no Q1 target row stands");
  });
});
