import { describe, expect, it } from "vitest";
import { type RoleJob, type SessionJob } from "@/lib/domain/jobs";
import { BY_HUMAN } from "@/lib/domain/todos";
import { noteLandingFlags, openLandingFlagsOf } from "@/lib/store/bound/landing-flags";
import { createProduct, getTodo } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { landingDecisionTools } from "./landing-decision";

const NOW = new Date("2026-11-20T12:00:00.000Z");

/** A product with a standing flag on its `app` repo's suite against its target, and a todo on its list. */
async function flagged(name: string) {
  const product = await createProduct(`${name} ${Math.random().toString(36).slice(2)}`);
  await noteLandingFlags([{ productId: product.id, repo: "app", measure: "check", check: "suite", basis: "target", now: 7 * 60_000, than: 6 * 60_000 }], NOW.toISOString());
  const todo = (await getTodo((await createTodo(product.id, "Make the store tests' fixtures cheaper", BY_HUMAN)).id))!;
  return { product, todo };
}

const decide = (productId: string, args: Record<string, unknown>, sessionId = "tech-lead-session") =>
  landingDecisionTools(productId, sessionId, () => NOW)[0].run({ repo: "app", check: "suite", basis: "target", ...args } as never) as Promise<string>;

/* AFK-3329: the tech lead's decision for each file dominating a flagged check, on its own product's flag. */
describe("decide_landing_flag", () => {
  it("records the decision on the flag, with the session that made it", async () => {
    const { product, todo } = await flagged("Decides");
    const out = JSON.parse(
      await decide(product.id, {
        files: [
          { path: "src/store.test.ts", action: "cheaper_fixtures", todo: todo.ref },
          { path: "src/lander.test.ts", action: "none", reason: "its seam still moves" },
        ],
        back_by: "2026-11-27",
      }),
    );
    expect(out.decided.decision).toMatchObject({ backBy: "2026-11-27", decidedBy: "tech-lead-session" });
    const [flag] = (await openLandingFlagsOf(product.id)).flags;
    expect(flag.decision).toEqual({
      files: [
        { path: "src/store.test.ts", action: "cheaper_fixtures", todo: todo.ref, reason: null },
        { path: "src/lander.test.ts", action: "none", todo: null, reason: "its seam still moves" },
      ],
      backBy: "2026-11-27",
      decidedBy: "tech-lead-session",
      decidedAt: NOW.toISOString(),
    });
    // read_landing_speed shows it on the flag, with whether its day has passed.
    const { readLandingSpeedTools } = await import("./ops-manager");
    const read = JSON.parse(String(await readLandingSpeedTools(product.id)[0].run({} as never)));
    expect(read.flags[0].decision).toMatchObject({ backBy: "2026-11-27", decidedAt: NOW.toISOString(), backByPassed: expect.any(Boolean) });
    expect(read.flags[0].decision).not.toHaveProperty("decidedBy");
    // A new decision replaces it.
    await decide(product.id, { files: [{ path: "src/store.test.ts", action: "push_down", todo: todo.ref }] }, "a later session");
    expect((await openLandingFlagsOf(product.id)).flags[0].decision).toMatchObject({ files: [{ action: "push_down" }], backBy: null, decidedBy: "a later session" });
    // AFK-8395: the edge made cheaper to reach, and narrowing what a file loads, are actions of their own.
    await decide(product.id, { files: [{ path: "src/store.test.ts", action: "cheaper_edge", todo: todo.ref }, { path: "src/lander.test.ts", action: "narrow_loads", todo: todo.ref }] });
    expect((await openLandingFlagsOf(product.id)).flags[0].decision).toMatchObject({ files: [{ action: "cheaper_edge" }, { action: "narrow_loads" }] });
  });

  it("refuses another product's flag, and leaves it undecided", async () => {
    const ours = await flagged("Ours");
    const theirs = await flagged("Theirs");
    // `ours` has a flag of the same name too, so take it away: only `theirs` has one standing.
    await (await import("@/lib/store/bound/landing-flags")).clearLandingFlags([{ productId: ours.product.id, repo: "app", measure: "check", check: "suite", basis: "target" }], NOW.toISOString());
    await expect(decide(ours.product.id, { files: [{ path: "src/store.test.ts", action: "capacity", todo: ours.todo.ref }] })).rejects.toThrow(/has no standing flag on app's suite check's time against target/);
    expect((await openLandingFlagsOf(theirs.product.id)).flags[0].decision).toBeNull();
  });

  it("refuses a todo on another product's list", async () => {
    const ours = await flagged("Ours");
    const theirs = await flagged("Theirs");
    await expect(decide(ours.product.id, { files: [{ path: "src/store.test.ts", action: "push_down", todo: theirs.todo.ref }] })).rejects.toThrow(`no todo ${theirs.todo.ref} on ${ours.product.name}'s list`);
  });

  it("asks a reason and a day after today of a file left as it is, and a todo of a file acted on", async () => {
    const { product, todo } = await flagged("Asks");
    const none = { path: "src/store.test.ts", action: "none", reason: "it clears" };
    await expect(decide(product.id, { files: [none] })).rejects.toThrow(/needs back_by/);
    await expect(decide(product.id, { files: [none], back_by: "2026-11-20" })).rejects.toThrow(/not after today, 2026-11-20/);
    await expect(decide(product.id, { files: [none], back_by: "2026-02-30" })).rejects.toThrow(/is no day/);
    await expect(decide(product.id, { files: [{ path: "a.test.ts", action: "none" }], back_by: "2026-11-27" })).rejects.toThrow(/needs a reason/);
    await expect(decide(product.id, { files: [{ path: "a.test.ts", action: "push_down" }] })).rejects.toThrow(/needs the todo/);
    await expect(decide(product.id, { files: [{ path: "a.test.ts", action: "push_down", todo: todo.ref }, { path: "a.test.ts", action: "capacity", todo: todo.ref }] })).rejects.toThrow(/decided twice/);
    expect((await openLandingFlagsOf(product.id)).flags[0].decision).toBeNull();
  });

  it("refuses any measure but a check's time", async () => {
    const product = await createProduct(`Lost ${Math.random().toString(36).slice(2)}`);
    await noteLandingFlags([{ productId: product.id, repo: "app", measure: "lost", check: "suite", basis: "target", now: 0.1, than: 0.05 }], NOW.toISOString());
    const todo = (await getTodo((await createTodo(product.id, "t", BY_HUMAN)).id))!;
    await expect(decide(product.id, { files: [{ path: "a.test.ts", action: "push_down", todo: todo.ref }] })).rejects.toThrow(/has no standing flag/);
  });

  it("is served to the tech lead with its role on, and to nobody else", async () => {
    const { productSurface } = await import("@/lib/harness-mcp");
    const product = await createProduct(`Seats ${Math.random().toString(36).slice(2)}`);
    const has = async (seat: { job: SessionJob | null; rolesOn: RoleJob[]; todoId?: string }) =>
      (await productSurface({ productId: product.id, sessionId: "probe", ...seat })).some((t) => t.name === "decide_landing_flag");
    expect(await has({ job: "tech_lead", rolesOn: ["tech_lead"] })).toBe(true);
    expect(await has({ job: "tech_lead", rolesOn: [] })).toBe(false);
    expect(await has({ job: "ops_manager", rolesOn: ["ops_manager", "tech_lead"] })).toBe(false);
    expect(await has({ job: "architecture", rolesOn: ["tech_lead"] })).toBe(false);
    expect(await has({ job: null, rolesOn: ["tech_lead"], todoId: "probe-todo" })).toBe(false);
  });
});

/* AFK-4943: a check that runs no test runner is timed whole, and its decision names its command as its one file, as the wake says. */
describe("decide_landing_flag's file path", () => {
  it("tells a typecheck's decision to name its command as its one file", () => {
    const files = landingDecisionTools("product", "session")[0].schema.files as unknown as {
      element: { shape: { path: { description?: string } } };
    };
    expect(files.element.shape.path.description).toContain(
      "for a check whose command runs no test runner, such as a typecheck, which is timed whole, its command, as its one file",
    );
  });
});
