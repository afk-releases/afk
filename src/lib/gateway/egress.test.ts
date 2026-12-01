// Products' allow-lists in the store (AFK-1006): a session's proposal held
// for the Security lead's verdict and written on its approve (AFK-2863), a person's own changes,
// suggestions from research logs, and what the gateway's orders carry.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const wakeRole = vi.fn(async (..._args: unknown[]) => ({ ok: true as const, sessionId: "role" }));
const tellDoOnTodo = vi.fn(async (..._args: unknown[]) => true);
const liveRoleOf = vi.fn(async (..._args: unknown[]) => undefined);
// The one door (AFK-2018) as these tests see it: told where `liveRoleOf` names a live session, else woken.
const tellOnce = async (to: { roleOf: { productId: string; job: string } }, say: (live: unknown) => Promise<{ message: string; event: unknown } | null>, opts: { wake?: object }): Promise<object> => {
  const live = (await liveRoleOf(to.roleOf.productId, to.roleOf.job)) as { sendPlatformMessage: (m: string, e: unknown) => Promise<unknown> } | undefined;
  const said = await say(live ?? null);
  if (!said) return { dropped: "nothing to say" };
  if (live) {
    await live.sendPlatformMessage(said.message, said.event);
    return { told: live };
  }
  const woke = (await wakeRole({ altitude: "product", id: to.roleOf.productId }, to.roleOf.job, { ...opts.wake, task: said.message })) as { ok: boolean; sessionId?: string; reason?: string };
  return woke.ok ? { woke: woke.sessionId } : { refused: woke.reason };
};
const tell = vi.fn(async (to: { roleOf: { productId: string; job: string } }, say: (live: unknown) => Promise<{ message: string; event: unknown } | null>, opts: { wake?: object; settled?: (r: object) => Promise<void> }) => {
  const r = await tellOnce(to, say, opts);
  await opts.settled?.(r);
  return r;
});
const toldHow = (r: object) => ("told" in r || "held" in r ? "message" : "woke" in r ? "wake" : null);
vi.mock("../session-manager", () => ({ sessionManager: { wakeRole, tellDoOnTodo, liveRoleOf, tell, ifWokenStartFails: vi.fn() }, toldHow }));
vi.mock("../session-tells", () => ({ sessionTells: { tellDoOnTodo: (...a: unknown[]) => tellDoOnTodo(...a) } }));
// Called through, since hold.ts imports role-wakes.ts as it loads, before these consts exist.
vi.mock("../role-wakes", () => ({
  roleWakes: {
    wakeRole: (...a: Parameters<typeof wakeRole>) => wakeRole(...a),
    tell: (...a: Parameters<typeof tell>) => tell(...a),
    ifWokenStartFails: vi.fn(),
  },
}));
vi.mock("../role-sessions", () => ({ liveRoles: { liveRoleOf } }));

import { createAccount } from "../store/bound/accounts";
import { addCell } from "../store/bound/cells";
import { createClient, updateClient } from "../store/bound/clients";
import { createDoc, setDocAccepted } from "../store/bound/docs";
import { getEgressEntry, putClientEgressEntry, putEgressEntry } from "../store/bound/egress";
import { getGuardrailHold } from "../store/bound/guardrail-holds";
import { setPool } from "../store/bound/pools";
import { createProduct, setProductRole } from "../store/bound/products";
import { recordResearchRun } from "../store/bound/research";
import { createSession } from "../store/bound/sessions";
import { deleteSetting, setSetting } from "../store/bound/settings";
import { createTodo } from "../store/bound/todo-writes";
import { type EgressChange } from "../domain/delivery-chains";
import { type Product } from "../domain/products";
import { SECURITY_STANDARD_TITLE } from "../domain/sessions";
import { egressHeldNext, holdEgressChange, judgeGuardrail } from "../guardrails/hold";
import { addEgressByPerson, setReadingCi } from "../held-settings";
import { ciKey, ENVIRONMENT_BINDING } from "./allow-list";
import { gatewayOrders, UNREVIEWED_JOBS } from "./orders";
import { recordWritten, ciCredentialKey, environmentCredentialKey, productCredentialKey } from "./written";
import { findSuggestions, judgeSuggestion, visibleSuggestions } from "./suggestions";
import { BASE_LIST } from "./base-list";

const n = () => Math.random().toString(36).slice(2, 8);

describe("a session's change to its allow-list", () => {
  let product: Product;
  let todoId: string;
  beforeEach(async () => {
    wakeRole.mockClear();
    tellDoOnTodo.mockClear();
    product = await createProduct(`egress-${n()}`);
    todoId = (await createTodo(product.id, "Retry Stripe webhooks with backoff", { creator: "human" })).id;
    await setProductRole(product.id, "security_lead", true);
    await setDocAccepted((await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n")).id, true);
  });

  const add = (over: Partial<EgressChange> = {}): EgressChange => ({
    action: "add",
    productId: product.id,
    host: "api.stripe.com",
    port: 443,
    entry: { mode: "tunnel" },
    before: null,
    why: "webhook retries",
    by: "SHOP-1012",
    ...over,
  });
  const facts = () => ({ product, ref: "SHOP-1012", todoId, sessionId: null, siblings: false });

  const judge = (id: string, verdict: "approve" | "decline", by = "judge") => judgeGuardrail(product.id, by, id, { verdict, rule: "The fence › Egress", why: "Stripe's own API, with no credential." });

  it("holds it for the Security lead's verdict, and writes it on its approve", async () => {
    const v = await holdEgressChange(add(), facts());
    expect(v).toMatchObject({ kind: "held", fresh: true });
    const hold = (v as { hold: { id: string; diff: string } }).hold;
    expect(hold.diff).toContain("+Tunnelled");
    expect(wakeRole.mock.calls[0][2]).toMatchObject({ task: expect.stringMatching(/allow-list[\s\S]*recommend_guardrail/) });
    expect(egressHeldNext(hold as never)).toMatch(/wait_for\(\{ guardrail: true \}\)/);
    expect(await getEgressEntry(product.id, "api.stripe.com", 443)).toBeNull();

    // The same change again meets the same hold.
    expect(await holdEgressChange(add(), facts())).toMatchObject({ kind: "held", fresh: false, hold: { id: hold.id } });

    expect(await judge(hold.id, "approve")).toMatchObject({ outcome: "approved", byRole: true });
    expect(await getEgressEntry(product.id, "api.stripe.com", 443)).toMatchObject({ mode: "tunnel", why: "webhook retries", addedBy: "SHOP-1012" });
    expect(tellDoOnTodo).toHaveBeenCalledWith(todoId, expect.stringMatching(/It is written/), expect.anything());
  });

  it("never writes a declined change", async () => {
    const paste = add({ host: "pastebin.com", why: "notes" });
    const p = (await holdEgressChange(paste, facts())) as { hold: { id: string } };
    expect(await judge(p.hold.id, "decline")).toMatchObject({ outcome: "declined" });
    expect(await getEgressEntry(product.id, "pastebin.com", 443)).toBeNull();
    expect(await holdEgressChange(paste, facts())).toMatchObject({ kind: "declined" });
    expect(tellDoOnTodo.mock.calls.at(-1)![1]).toMatch(/Nothing was written/);
  });

  it("is judged by a session other than the Security lead's that proposed it (AFK-1515)", async () => {
    const lead = await createSession("product", product.id, "Security lead", "security_lead");
    const { hold } = (await holdEgressChange(add(), { ...facts(), sessionId: lead.id })) as { hold: { id: string } };
    await expect(judge(hold.id, "approve", lead.id)).rejects.toThrow(/wrote that change/);
    expect(await getEgressEntry(product.id, "api.stripe.com", 443)).toBeNull();
    expect(await judge(hold.id, "approve", "another")).toMatchObject({ outcome: "approved" });
    expect(await getEgressEntry(product.id, "api.stripe.com", 443)).not.toBeNull();
  });

  it("keeps one todo's proposals for two hosts open, and supersedes only the same host's (AFK-4732)", async () => {
    const stripe = (await holdEgressChange(add(), facts())) as { hold: { id: string } };
    const mac = (await holdEgressChange(add({ host: "mac.example.com", port: 22, why: "ssh" }), facts())) as { hold: { id: string } };
    expect(await getGuardrailHold(stripe.hold.id)).toMatchObject({ outcome: null });
    expect(await getGuardrailHold(mac.hold.id)).toMatchObject({ outcome: null });

    const inspected = (await holdEgressChange(add({ entry: { mode: "inspect" } }), facts())) as { hold: { id: string } };
    expect(await getGuardrailHold(stripe.hold.id)).toMatchObject({ outcome: "superseded", note: expect.stringMatching(/same host/) });
    expect(await getGuardrailHold(mac.hold.id)).toMatchObject({ outcome: null });
    await expect(judge(stripe.hold.id, "approve")).rejects.toThrow(/superseded before a verdict[\s\S]*the open hold that replaced it/);
    expect(await judge(inspected.hold.id, "approve")).toMatchObject({ outcome: "approved" });
  });

  it("drops the Security lead's task for a hold superseded before it went out (AFK-4732)", async () => {
    const { hold } = (await holdEgressChange(add(), facts())) as { hold: { id: string } };
    await holdEgressChange(add({ entry: { mode: "inspect" } }), facts());
    const say = tell.mock.calls.find((c) => (c[2] as { key?: string }).key?.includes(hold.id))![1];
    expect(await say(null)).toBeNull();
  });

  it("writes nothing where the entry moved while the change waited", async () => {
    const { hold } = (await holdEgressChange(add(), facts())) as { hold: { id: string } };
    await putEgressEntry(product.id, "api.stripe.com", 443, { mode: "inspect" }, "someone else's", "Laurence");
    await judge(hold.id, "approve");
    expect(await getEgressEntry(product.id, "api.stripe.com", 443)).toMatchObject({ mode: "inspect" });
    expect(tellDoOnTodo).toHaveBeenCalledWith(todoId, expect.stringMatching(/nothing was written/), expect.anything());
  });
});

describe("a person's change to an allow-list, on a Mac", () => {
  it("adds a host at once, and turns Reading CI on and off", async () => {
    const product = await createProduct(`egress-${n()}`);
    expect(await addEgressByPerson(product.id, { host: "whois.nic.uk", port: 43, spec: { mode: "tunnel" }, why: "WHOIS" }, null)).toEqual({ kind: "written" });
    expect(await getEgressEntry(product.id, "whois.nic.uk", 43)).toMatchObject({ mode: "tunnel" });
    expect(await setReadingCi(product.id, true, null)).toEqual({ kind: "switched", on: true });
    expect(await setReadingCi(product.id, false, null)).toEqual({ kind: "switched", on: false });
  });
});

describe("suggestions from research logs", () => {
  const day = (d: number) => new Date(Date.now() - d * 24 * 3600_000).toISOString();
  /** A research session on a fresh todo of `productId`, and a run of it fetching `targets` at `at`. */
  async function researcher(productId: string) {
    const todo = await createTodo(productId, "Read Stripe's docs", { creator: "human" });
    const session = await createSession("todo", todo.id, "Do", "do");
    return (at: string, targets: string[]) =>
      recordResearchRun({
        id: `r-${n()}`,
        sessionId: session.id,
        at,
        question: "How do Stripe webhooks retry?",
        verdict: "answered",
        stage: null,
        reason: null,
        answer: "",
        sources: [],
        fetches: targets.map((target) => ({ kind: "fetch" as const, target, ok: true })),
        transcript: [],
        model: null,
        place: "local",
        podId: null,
        memoryBytes: null,
        costUsd: 0,
        ms: 0,
      } as never);
  }

  it("suggests a host fetched often enough on enough days that no list names, and hides one judged unsafe", async () => {
    wakeRole.mockClear();
    const product = await createProduct(`egress-${n()}`);
    const run = await researcher(product.id);
    await run(day(3), ["https://docs.stripe.com/webhooks", "https://webhook.site/abc", "https://registry.npmjs.org/stripe"]);
    await run(day(1), ["https://docs.stripe.com/webhooks/retries", "https://webhook.site/def", "https://registry.npmjs.org/x"]);
    await run(day(1), ["https://docs.stripe.com/api", "https://webhook.site/ghi", "https://once.example.org/"]);
    const fresh = await findSuggestions();
    expect(fresh.get(product.id)?.sort()).toEqual(["docs.stripe.com", "webhook.site"]);
    await judgeSuggestion(product.id, "webhook.site", "unsafe", "A request logger anyone can read.");
    await judgeSuggestion(product.id, "docs.stripe.com", "safe", "Stripe's own documentation.");
    expect((await visibleSuggestions(product.id)).map((s) => [s.host, s.verdict])).toEqual([["docs.stripe.com", "safe"]]);
    // Once listed, it is no longer offered.
    await putEgressEntry(product.id, "docs.stripe.com", 443, { mode: "tunnel" }, "docs", "Laurence");
    expect(await visibleSuggestions(product.id)).toEqual([]);
  });

  it("offers nowhere a host only the client's own list names (AFK-12254)", async () => {
    const client = await createClient(`Client ${n()}`);
    const product = await createProduct(`egress-${n()}`, { clientId: client.id });
    await putClientEgressEntry(client.id, "docs.globex.test", 443, { mode: "tunnel" }, "docs", "Laurence");
    const run = await researcher(product.id);
    await run(day(3), ["https://docs.globex.test/a", "https://api.globex.test/a"]);
    await run(day(1), ["https://docs.globex.test/b", "https://api.globex.test/b"]);
    await run(day(1), ["https://docs.globex.test/c", "https://api.globex.test/c"]);
    expect((await findSuggestions()).get(product.id)).toEqual(["api.globex.test"]);
    expect((await visibleSuggestions(product.id)).map((s) => s.host)).toEqual(["api.globex.test"]);
  });
});

describe("the gateway's orders from the store", () => {
  it("carries a product's entries, its siblings' without their credentials, its enforcement and its Reading CI rule", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/egress-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const a = await createProduct(`a-${n()}`, { clientId: client.id });
    const b = await createProduct(`b-${n()}`, { clientId: client.id });
    await putEgressEntry(a.id, "api.stripe.com", 443, { mode: "inspect", rules: [{ methods: ["GET"] }], inject: [{ header: "authorization", credential: "STRIPE_KEY", prefix: "Bearer " }] }, "", "x");
    await putEgressEntry(b.id, "whois.nic.uk", 43, { mode: "tunnel" }, "", "x");
    await setSetting(ciKey(a.id), "on");
    await recordWritten(ciCredentialKey(client.id, a.id), { client: client.id, remoteKey: "k", property: "value", product: a.id, ci: ["acme/shop"] });

    const orders = await gatewayOrders(cell.id);
    const products = orders.clients.find((c) => c.id === client.id)!.products;
    const ofA = products.find((p) => p.id === a.id && !p.job)!;
    const ofB = products.find((p) => p.id === b.id && !p.job)!;
    // Every product's list is enforced, with no setting to turn it on (AFK-1008).
    expect(ofA.open).toBe(false);
    expect(ofB.open).toBe(false);
    expect(ofA.entries.find((e) => e.host === "whois.nic.uk")).toEqual({ host: "whois.nic.uk", port: 43, mode: "tunnel" });
    expect(ofB.entries.find((e) => e.host === "api.stripe.com")).toEqual({ host: "api.stripe.com", mode: "inspect", rules: [{ methods: ["GET"] }] });
    const ci = ofA.entries.find((e) => e.host === "api.github.com")!;
    expect(ci.inject).toEqual([{ header: "authorization", credential: ciCredentialKey(client.id, a.id) }]);
    expect(ci.rules?.[0].path).toContain("acme/shop");
    // Its sibling's Reading CI rule isn't B's, and B, enforced, carries no api.github.com of its own: the base list's rules hold it.
    expect(ofB.entries.filter((e) => e.host === "api.github.com")).toEqual([]);
    expect(orders.credentials.some((c) => c.key === ciCredentialKey(client.id, a.id))).toBe(true);

    // Kept apart, a product reaches only its own.
    await updateClient(client.id, { productsApart: true });
    const apart = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.find((p) => p.id === b.id && !p.job)!;
    expect(apart.entries.some((e) => e.host === "api.stripe.com")).toBe(false);
    await deleteSetting(ciKey(a.id));
  });

  it("gives a product's checks, builds and Dos' environments its entries and rules with nothing injected (AFK-1457, AFK-1562)", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/egress-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const a = await createProduct(`a-${n()}`, { clientId: client.id });
    await putEgressEntry(a.id, "api.stripe.com", 443, { mode: "inspect", rules: [{ methods: ["GET"] }], inject: [{ header: "authorization", credential: "STRIPE_KEY", prefix: "Bearer " }] }, "", "x");
    await setSetting(ciKey(a.id), "on");
    await recordWritten(ciCredentialKey(client.id, a.id), { client: client.id, remoteKey: "k", property: "value", product: a.id, ci: ["acme/shop"] });
    // A Do's credential is written, and so, wrongly, is one under a check's job: neither reaches a check.
    for (const job of ["do", "check"]) {
      await recordWritten(productCredentialKey(client.id, a.id, job, "STRIPE_KEY"), { client: client.id, remoteKey: `k-${job}`, property: "value", product: a.id, job, envVar: "STRIPE_KEY" });
    }

    const products = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === a.id);
    expect(products.find((p) => p.job === "do")!.entries.find((e) => e.host === "api.stripe.com")!.inject).toHaveLength(1);
    for (const job of UNREVIEWED_JOBS) {
      const mine = products.filter((p) => p.job === job);
      expect(mine).toHaveLength(1);
      expect(mine[0].open).toBe(false);
      expect(mine[0].entries).toEqual([{ host: "api.stripe.com", mode: "inspect", rules: [{ methods: ["GET"] }] }]);
      // A scan another product places under this client (AFK-1453) goes out at the client, with nothing to inject.
      const atClient = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === `client-${client.id}` && p.job === job);
      expect(atClient).toHaveLength(1);
      // Enforced too, with nothing of a product's (AFK-1008).
      expect(atClient[0].open).toBe(false);
      expect(atClient[0].entries).toEqual([]);
    }
    await deleteSetting(ciKey(a.id));
  });
});

describe("the base list's read-only hosts in the orders (AFK-1561)", () => {
  it("tunnels them for research alone, and leaves every product and the client's own to their rules or its own entry (AFK-1008)", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/egress-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const shut = await createProduct(`shut-${n()}`, { clientId: client.id });
    const own = await createProduct(`own-${n()}`, { clientId: client.id });
    await putEgressEntry(own.id, "registry.npmjs.org", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "NPM_TOKEN", prefix: "Bearer " }] }, "", "x");

    const products = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products;
    const readOnly = BASE_LIST.filter((e) => e.mode === "inspect").map((e) => e.host);
    expect(readOnly).toEqual(expect.arrayContaining(["github.com", "ghcr.io", "registry.npmjs.org"]));
    expect(products.filter((p) => p.open).every((p) => p.job === "research")).toBe(true);
    for (const p of products.filter((x) => x.job !== "research")) {
      // Only an npm entry, its own or its sibling's (with its rules, none of its credential), is carried.
      // An eval's variant (AFK-4320) and the go-ahead check's (AFK-10942) carry nothing of a product's.
      const bare = p.id === `client-${client.id}` || ["eval", "go_ahead"].includes(p.job ?? "");
      expect(p.entries.filter((e) => readOnly.includes(e.host)).map((e) => e.host)).toEqual(bare ? [] : ["registry.npmjs.org"]);
      for (const e of p.entries.filter((x) => x.host === "registry.npmjs.org")) expect(e.mode).toBe("inspect");
    }
    for (const p of products.filter((x) => x.job === "research")) {
      for (const host of readOnly) expect(p.entries.filter((x) => x.host === host)).toEqual([{ host, mode: "tunnel" }]);
    }
  });
});

describe("an eval pod's variant in the orders (AFK-4320)", () => {
  it("gives each product an eval variant that is shut and carries none of its entries or credentials", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/egress-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const own = await createProduct(`own-${n()}`, { clientId: client.id });
    await putEgressEntry(own.id, "api.example.com", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "API_TOKEN", prefix: "Bearer " }] }, "", "x");
    await putEgressEntry(own.id, "open.example.com", 443, { mode: "tunnel" }, "", "x");

    const products = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products;
    const evals = products.filter((p) => p.id === own.id && p.job === "eval");
    expect(evals).toHaveLength(1);
    expect(evals[0].open).toBe(false);
    expect(evals[0].entries.map((e) => e.host)).not.toEqual(expect.arrayContaining(["api.example.com"]));
    expect(evals[0].entries.map((e) => e.host)).not.toEqual(expect.arrayContaining(["open.example.com"]));
    expect(evals[0].entries.some((e) => (e.inject ?? []).some((b) => b.credential.includes("API_TOKEN")))).toBe(false);
    // The product's own variant still carries both.
    expect(products.find((p) => p.id === own.id && !p.job)!.entries.map((e) => e.host)).toEqual(expect.arrayContaining(["api.example.com", "open.example.com"]));
  });
});

describe("afk's go-ahead check's variant in the orders (AFK-10942)", () => {
  // Criterion 5: its gateway reaches only the model provider.
  it("gives each product a go-ahead check variant that is closed to the base list and carries none of its entries", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/egress-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const own = await createProduct(`own-${n()}`, { clientId: client.id });
    await putEgressEntry(own.id, "api.example.com", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "API_TOKEN", prefix: "Bearer " }] }, "", "x");

    const products = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products;
    const checks = products.filter((p) => p.id === own.id && p.job === "go_ahead");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ open: false, closed: true });
    // A subscription account's model goes by the model listener: nothing on the proxy at all.
    expect(checks[0].entries).toEqual([]);
  });
});

describe("an environment's driver token in the orders (AFK-1367)", () => {
  it("is put in on its own product's entry once written, never on a sibling's or a research session's", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/egress-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const a = await createProduct(`a-${n()}`, { clientId: client.id });
    const b = await createProduct(`b-${n()}`, { clientId: client.id });
    const host = `integration-${a.slug}.test.afk.example.com`;
    await putEgressEntry(a.id, host, 443, { mode: "inspect", inject: [{ header: "authorization", credential: ENVIRONMENT_BINDING }], upgrades: ["websocket"] }, "Dos drive integration", "x");
    const entryOf = async (productId: string, job?: string) =>
      (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.find((p) => p.id === productId && p.job === job)!.entries.find((e) => e.host === host);

    // Not yet written: the host is inspected with nothing put in.
    expect(await entryOf(a.id)).toEqual({ host, mode: "inspect", upgrades: ["websocket"] });
    const key = environmentCredentialKey(client.id, a.id, host);
    await recordWritten(key, { client: client.id, remoteKey: "k", property: "value", product: a.id, environmentHost: host });
    expect((await entryOf(a.id))?.inject).toEqual([{ header: "authorization", credential: key }]);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(true);
    expect((await entryOf(b.id))?.inject).toBeUndefined();
    expect(await entryOf(a.id, "research")).toBeUndefined();
  });
});
