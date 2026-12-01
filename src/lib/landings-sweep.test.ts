import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { connection } from "./store/bound/connection";
import { createProduct, getProduct, setProductRole, setTodoRest, setTodoWait } from "./store/bound/products";
import { createTodo, updateTodo } from "./store/bound/todo-writes";
import { landingsSweepSaidAt, moveSweepMark, stampLandingsSweep } from "./store/bound/sweep-reads";
import { BY_PLATFORM, bySession } from "./domain/todos";
import { wakeTitle } from "./domain/sessions";
import { formatDay } from "./scheduled";
import { dayKey } from "./board-calendar";
import type { Product } from "./domain/products";
import { LANDINGS_SWEEP_DAY_MS, LANDINGS_SWEEP_LABEL, readsBootLog, tickLandingsSweep, type LandingsSweepWorld } from "./landings-sweep";

/**
 * The tech lead's Landings sweep (AFK-10940): when its clock says it (a
 * delivery that lifted a live check's wait, whatever its target; a `hub`
 * delivery; a day with neither; never yet), each on both sides, and what its
 * words say: the boot and handover checks first, the mark as the bound, and
 * no roll-up rule. The suite's world keeps the words it was asked to say.
 */

const n = () => Math.random().toString(36).slice(2, 8);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 3_600_000;

async function leadProduct(on = true): Promise<Product> {
  const product = await createProduct(`Landings sweep ${n()}`);
  if (on) await setProductRole(product.id, "tech_lead", true);
  return (await getProduct(product.id))!;
}

function world() {
  const said: { productId: string; task: string }[] = [];
  const w: LandingsSweepWorld = {
    tell: async (productId, task) => void said.push({ productId, task }),
  };
  return { w, said };
}

/** A delivery to `target` that finished delivered now. */
async function delivered(productId: string, target: string, version = randomUUID().replace(/-/g, "")): Promise<string> {
  await connection.db
    .prepare(`INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, created_at, finished_at) VALUES (?, ?, ?, ?, 'delivered', '[]', '', statement_timestamp(), statement_timestamp())`)
    .run(randomUUID(), productId, target, version);
  return version;
}

/** A live check parked on a delivery to `target`, lifted by one now: its ref. */
async function lifted(productId: string, target: string, title: string, body = ""): Promise<string> {
  const check = await createTodo(productId, title, { creator: "agent" });
  if (body) await updateTodo(BY_PLATFORM, check.id, { body });
  await setTodoWait(bySession(`s-${n()}`), check.id, { on: { kind: "delivery", target, repo: "app", commit: "a".repeat(40) } as never, why: "waits" });
  await delivered(productId, target);
  await setTodoRest(BY_PLATFORM, check.id, null);
  return check.ref;
}

const later = () => new Date(Date.now() + 1000);

describe("when the Landings sweep is said", () => {
  it("is said at once on a product where it never was, and stamped", async () => {
    const product = await leadProduct();
    const { w, said } = world();
    const now = later();
    expect(await tickLandingsSweep(product, now, w)).toBe(true);
    expect(said).toHaveLength(1);
    expect(said[0].task).toContain("no Landings sweep has run on this product before");
    expect(await landingsSweepSaidAt(product.id)).toBe(now.toISOString());
  });

  it("is said nowhere the tech lead is off", async () => {
    const product = await leadProduct(false);
    const { w, said } = world();
    expect(await tickLandingsSweep(product, later(), w)).toBe(false);
    expect(said).toEqual([]);
    expect(await landingsSweepSaidAt(product.id)).toBeNull();
  });

  it("waits out a quiet hour, and is said once a day has passed", async () => {
    const product = await leadProduct();
    const stamp = ago(HOUR);
    await stampLandingsSweep(product.id, stamp);
    const { w, said } = world();
    expect(await tickLandingsSweep(product, later(), w)).toBe(false);
    expect(said).toEqual([]);
    expect(await landingsSweepSaidAt(product.id)).toBe(stamp);

    const dayOn = new Date(Date.parse(stamp) + LANDINGS_SWEEP_DAY_MS);
    expect(await tickLandingsSweep(product, dayOn, w)).toBe(true);
    expect(said[0].task).toContain(`a day has passed since the last one, at ${stamp}`);
    expect(await landingsSweepSaidAt(product.id)).toBe(dayOn.toISOString());
  });

  it("is said at a delivery to any target that lifted a live check's wait, and not at one that lifted none", async () => {
    const product = await leadProduct();
    await stampLandingsSweep(product.id, ago(HOUR));
    const { w, said } = world();
    await delivered(product.id, "stg-cell-fence");
    expect(await tickLandingsSweep(product, later(), w)).toBe(false);
    expect(said).toEqual([]);

    const ref = await lifted(product.id, "stg-cell-fence", "Live check: the fence on staging");
    expect(await tickLandingsSweep(product, later(), w)).toBe(true);
    expect(said[0].task).toContain("a delivery lifted a live check's wait since the last one");
    expect(said[0].task).toContain(`- ${ref} "Live check: the fence on staging", lifted by the delivery of`);
    expect(said[0].task).toContain(" to stg-cell-fence at ");
  });

  it("is said at each `hub` delivery, listing it", async () => {
    const product = await leadProduct();
    await stampLandingsSweep(product.id, ago(HOUR));
    const { w, said } = world();
    const version = await delivered(product.id, "hub");
    expect(await tickLandingsSweep(product, later(), w)).toBe(true);
    expect(said[0].task).toContain("`hub` took a delivery since the last one");
    expect(said[0].task).toContain(`- ${version.slice(0, 12)} at `);
  });
});

describe("what the Landings sweep's words say", () => {
  it("puts first the lifted checks that read a boot's or a handover's log lines, and tells the tech lead to put any other such check first", async () => {
    const product = await leadProduct();
    await stampLandingsSweep(product.id, ago(HOUR));
    const plain = await lifted(product.id, "stg-hub", "Live check: the Spend page on staging", "Read the page's figures.");
    const boot = await lifted(product.id, "hub", "Live check: the hub's restart", "Read the hub's log lines from its first boot after the delivery.");
    const { w, said } = world();
    await tickLandingsSweep(product, later(), w);
    const task = said[0].task;
    const first = task.indexOf("Read these lifted checks first");
    expect(first).toBeGreaterThan(-1);
    expect(task.indexOf(`- ${boot} `)).toBeGreaterThan(first);
    expect(task.indexOf("Then the other checks lifted since then:")).toBeGreaterThan(task.indexOf(`- ${boot} `));
    expect(task.indexOf(`- ${plain} `)).toBeGreaterThan(task.indexOf("Then the other checks lifted since then:"));
    expect(task).toContain("Read first, too, any other lifted check you find reading a boot's or a handover's lines in a log.");
  });

  it("takes the tech lead's recorded mark as its bound, listing a lift from before the last stamp, and carries no roll-up rule", async () => {
    const product = await leadProduct();
    const mark = ago(2 * HOUR);
    await moveSweepMark("tech_lead", product.id, mark);
    const earlier = await lifted(product.id, "stg-hub", "Live check: lifted before the last stamp");
    await stampLandingsSweep(product.id, new Date().toISOString());
    const now = new Date(Date.now() + 2000);
    const ref = await lifted(product.id, "hub", "Live check: lifted after it");
    const { w, said } = world();
    await tickLandingsSweep(product, now, w);
    const task = said[0].task;
    expect(task).toContain(`Call read_sweep without since: it reads from your recorded mark, ${mark}`);
    expect(task).toContain(`- ${earlier} `);
    expect(task).toContain(`- ${ref} `);
    expect(task).not.toMatch(/roll-?up/i);
  });

  it("names a since to read from where the tech lead has no mark yet", async () => {
    const product = await leadProduct();
    const stamp = ago(HOUR);
    await stampLandingsSweep(product.id, stamp);
    await delivered(product.id, "hub");
    const { w, said } = world();
    await tickLandingsSweep(product, later(), w);
    expect(said[0].task).toContain(`You have no recorded mark yet, so call read_sweep with since ${stamp}`);
    expect(said[0].task).not.toContain("without since");
  });

  it("titles its session Landings sweep and the day", () => {
    const now = new Date("2026-12-01T09:00:00Z");
    expect(wakeTitle(LANDINGS_SWEEP_LABEL, now)).toBe(`Landings sweep · ${formatDay(dayKey(now))}`);
  });
});

describe("readsBootLog", () => {
  it("reads a log beside a boot, a handover, a restart or a rollout, and nothing else", () => {
    expect(readsBootLog("Read the hub's log lines at its first boot")).toBe(true);
    expect(readsBootLog("the handover's lines in the leader's logs")).toBe(true);
    expect(readsBootLog("the hand-over, read in the log")).toBe(true);
    expect(readsBootLog("the rollout's log")).toBe(true);
    expect(readsBootLog("Read the page's figures")).toBe(false);
    expect(readsBootLog("the hub boots on staging")).toBe(false);
    expect(readsBootLog("the catalog after a reboot")).toBe(false);
  });
});
