import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { StoredClickOp } from "@/lib/domain/click-ops";
import { forgetRules } from "@/lib/redaction-rules";
import { SECRETS_DIR } from "@/lib/repo-path";
import { startClickOpRun, updateClickOpRun } from "@/lib/store/bound/click-op-runs";
import { approvalPlatform } from "@/lib/click-op-approval.fixture";
import { approveClickOp, createProduct } from "@/lib/store/bound/products";
import { createClient } from "@/lib/store/bound/clients";
import { putDeclaredPlatform } from "@/lib/store/bound/click-op-platforms";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import type { PaneReach } from "@/lib/domain/click-op-platforms";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { GET } from "./route";

const CLICK_OP: StoredClickOp = {
  effect: "afk-bootstrap can no longer assign Cost Management Reader.",
  reach: "The tenant root management group",
  undo: "Apply the tenant root again with the assignment put back",
  platform: "Azure",
  account: "ops@fixture.example.test",
  hosts: [],
  signIn: { kind: "device_code", provider: "Azure" },
  keeps: [],
  uses: [],
  run: { repo: "infra", commit: "0123456789abcdef0123456789abcdef01234567", path: "scripts/drop-reader.sh" },
  approvers: "production",
  approved: null,
};

async function clickOp() {
  const product = await createProduct(`Click op read ${Math.random().toString(36).slice(2)}`);
  const work = await createTodo(product.id, "Narrow afk-bootstrap", BY_HUMAN);
  const { hold } = await fileHold({
    productId: product.id,
    hold: "ask",
    title: "Apply Azure's tenant root",
    body: "",
    action: null,
    check: null,
    working: { wall: "not_invited", platform: "Azure", why: "only the person's sign-in reaches the tenant root", tried: "https://learn.microsoft.com/en-us/rest/api/" },
    steps: [{ text: "Run the tenant root's apply." }],
    clickOp: CLICK_OP,
    filedBy: BY_HUMAN,
    forTodos: [work.id],
  });
  await approveClickOp(hold.id, hold.clickOp!.hash, { at: "2026-11-26T09:00:00.000Z", by: { id: "p-jo", name: "Jo Park" }, ...(await approvalPlatform(hold)) });
  return hold;
}

/* AFK-11889: a run's kept output is redacted as it is written and again on every read, with the rules as they are now. */
describe("GET /api/todos/[id]/click-op", () => {
  it("masks a secret in a run's kept output that a rule added after the run was written matches", async () => {
    const todo = await clickOp();
    const run = (await startClickOpRun(todo.id, { id: "p-jo", name: "Jo Park" }))!;
    // Built here, so no fake in this file has a real token's shape.
    const secret = `late${"k4m7p2q9".repeat(4)}`;
    await updateClickOpRun(run.id, { state: "done", result: "done", output: `signed in\ntoken ${secret}\ndone`, ended: true });
    const read = async () => {
      forgetRules();
      const res = await GET(new Request(`http://x/api/todos/${todo.id}/click-op`), { params: Promise.resolve({ id: todo.id }) });
      expect(res.status).toBe(200);
      return ((await res.json()) as { runs: { id: string; output: string | null }[] }).runs.find((r) => r.id === run.id)!.output!;
    };
    expect(await read()).toContain(secret);

    const file = path.join(SECRETS_DIR, "click-op-read", `${run.id}.key`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, secret);
    const after = await read();
    expect(after).not.toContain(secret);
    expect(after).toMatch(/^signed in\ntoken \[redacted[^\]]*\]\ndone$/);
  });

  it("sends the output of the newest run alone, the one the pane draws, and every older run's as null (AFK-11874)", async () => {
    const todo = await clickOp();
    for (const n of [1, 2, 3]) {
      const run = (await startClickOpRun(todo.id, { id: "p-jo", name: "Jo Park" }))!;
      await updateClickOpRun(run.id, { state: "done", result: "done", output: `run ${n} done`, ended: true });
    }
    const res = await GET(new Request(`http://x/api/todos/${todo.id}/click-op`), { params: Promise.resolve({ id: todo.id }) });
    const { runs } = (await res.json()) as { runs: { id: string; output: string | null }[] };
    expect(runs).toHaveLength(3);
    expect(runs[0].output).toMatch(/^run \d done$/);
    expect(runs.slice(1).map((r) => r.output)).toEqual([null, null]);
  });
});

/* AFK-12454: the pane's reach names the product whose Security lead approved a client's declaration only to a reader who sees that product. */
describe("GET /api/todos/[id]/click-op's reach", () => {
  it("names a sibling's approver only to a reader who sees the sibling", async () => {
    const tag = Math.random().toString(36).slice(2, 8);
    const client = await createClient(`Fixture ${tag}`);
    const acme = await createProduct(`Acme ${tag}`, { clientId: client.id });
    const globex = await createProduct(`Globex ${tag}`, { clientId: client.id });
    await putDeclaredPlatform({
      name: `Tickets ${tag}`,
      at: { scope: "client", id: client.id },
      signIn: "https://tickets.example.test/sign-in",
      account: { url: "https://tickets.example.test/account", read: { kind: "text", selector: "[data-account]" } },
      signOut: { url: "https://tickets.example.test/sign-out" },
      hosts: [{ host: "tickets.example.test", kind: "own" }],
      why: "the box office",
      proposedBy: "GLX-7",
      approvedByProductId: globex.id,
    });
    const work = await createTodo(acme.id, "Sell the tickets", BY_HUMAN);
    const { hold } = await fileHold({
      productId: acme.id,
      hold: "ask",
      title: "Open the box office",
      body: "",
      action: null,
      check: null,
      working: { wall: "not_invited", platform: `Tickets ${tag}`, why: "only a person's sign-in reaches it", tried: "https://tickets.example.test/api/" },
      steps: [{ text: "Open it." }],
      clickOp: { ...CLICK_OP, platform: `Tickets ${tag}`, hosts: ["tickets.example.test"], signIn: { kind: "screen" } },
      filedBy: BY_HUMAN,
      forTodos: [work.id],
    });
    const reach = async (products: string[]) => {
      const headers = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: Object.fromEntries(products.map((id) => [id, "viewer"])) }), [PERSON_HEADER]: "person:tom" };
      const res = await GET(new Request(`http://x/api/todos/${hold.id}/click-op`, { headers }), { params: Promise.resolve({ id: hold.id }) });
      expect(res.status).toBe(200);
      const text = await res.text();
      return { text, reach: (JSON.parse(text) as { reach: PaneReach }).reach };
    };

    const acmeOnly = await reach([acme.id]);
    expect(acmeOnly.text).not.toContain(globex.name);
    expect(acmeOnly.text).not.toContain(globex.id);
    expect(acmeOnly.reach.declared).toEqual({ scope: "client", name: client.name, approverId: null, approvedBy: null, approvedAt: expect.any(String) });

    expect((await reach([acme.id, globex.id])).reach.declared).toMatchObject({ approverId: globex.id, approvedBy: globex.name });
  });
});
