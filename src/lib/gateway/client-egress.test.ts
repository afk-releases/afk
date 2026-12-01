// A client's own allow-list (AFK-11819): a change proposed at the client, held
// for the proposing product's Security lead with rows H5 and H6's words and
// written at the client on its approve, the other products' Security leads
// told once; what the gateway's orders give every product of the client, apart
// or not, and the client's own sessions; and the client's own credential,
// written from its own file into a slot of its own.

import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount } from "../store/bound/accounts";
import { addCell } from "../store/bound/cells";
import { createClient, updateClient } from "../store/bound/clients";
import { createCredential, credentialsForSession, removeCredential } from "../store/bound/credentials";
import { connection } from "../store/bound/connection";
import { createDoc, setDocAccepted } from "../store/bound/docs";
import { getClientEgressEntry, getEgressEntry, putClientEgressEntry, putEgressEntry } from "../store/bound/egress";
import { setPool } from "../store/bound/pools";
import { createProduct, setProductRole } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { type EgressChange } from "../domain/delivery-chains";
import { type Product } from "../domain/products";
import { SECURITY_STANDARD_TITLE } from "../domain/sessions";
import { holdEgressChange, judgeGuardrail } from "../guardrails/hold";
import { egressTools } from "../tools/egress";
import { gatewayOrders, UNREVIEWED_JOBS, writeGatewayCredentials } from "./orders";
import { clientEntryProblem, productEntries } from "./allow-list";
import { vmEgressOf } from "../mac-service/vm-egress";
import { clientCredentialKey, productCredentialKey, recordWritten, writtenCredentials } from "./written";
import { setGatewayWriterFetchForTests } from "./writer";
import { placeholderFor } from "./launch";
import { clientHandedVars, sessionCredentialFiles } from "../credential-files";
import { credentialRef, refPathForJob, setOpenBaoConfigForTests, setOpenBaoFetchForTests } from "../openbao";
import { type Account } from "../domain/clients";

const n = () => Math.random().toString(36).slice(2, 8);

/** A client with three products, each with its Security lead on and its standard accepted but the third's role off. */
async function family(apart = false) {
  const client = await createClient(`Acme ${n()}`);
  if (apart) await updateClient(client.id, { productsApart: true });
  const make = async (name: string, lead: boolean) => {
    const p = await createProduct(`${name}-${n()}`, { clientId: client.id });
    if (lead) {
      await setProductRole(p.id, "security_lead", true);
      await setDocAccepted((await createDoc({ productId: p.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n")).id, true);
    }
    return p;
  };
  return { client, shop: await make("shop", true), pay: await make("pay", true), quiet: await make("quiet", false) };
}

describe("a change to the client's allow-list", () => {
  let fam: Awaited<ReturnType<typeof family>>;
  let todoId: string;
  beforeEach(async () => {
    wakeRole.mockClear();
    tellDoOnTodo.mockClear();
    fam = await family();
    todoId = (await createTodo(fam.shop.id, "Read the package mirror", { creator: "human" })).id;
  });

  const add = (over: Partial<EgressChange> = {}): EgressChange => ({
    action: "add",
    productId: fam.shop.id,
    clientId: fam.client.id,
    host: "mirror.acme.dev",
    port: 443,
    entry: { mode: "tunnel" },
    before: null,
    why: "the package mirror",
    by: "SHOP-7",
    ...over,
  });
  const facts = () => ({ product: fam.shop, ref: "SHOP-7", todoId, sessionId: null, siblings: true, client: { id: fam.client.id, name: fam.client.name } });
  const judge = (id: string, verdict: "approve" | "decline") => judgeGuardrail(fam.shop.id, "judge", id, { verdict, rule: "The fence › Egress", why: "a mirror every product reads" });
  /** The wakes that told a product's Security lead of a written client entry. */
  const toldOf = (productId: string) => wakeRole.mock.calls.filter((c) => (c[0] as { id: string }).id === productId && String((c[2] as { label?: string }).label).startsWith("Client allow-list"));

  it("is held for the proposing product's Security lead in H5's and H6's words, and written at the client on its approve (criterion 1)", async () => {
    const v = (await holdEgressChange(add(), facts())) as { kind: string; hold: { id: string; what: string; diff: string; productId: string } };
    expect(v.kind).toBe("held");
    expect(v.hold.productId).toBe(fam.shop.id);
    expect(v.hold.what).toBe(`Add mirror.acme.dev to ${fam.client.name}'s allow-list`);
    expect(v.hold.diff).toContain(`--- ${fam.client.name}'s allow-list, mirror.acme.dev, as it stands`);
    expect(v.hold.diff).toContain(` Every product of ${fam.client.name} and the sessions of ${fam.client.name} itself reach it, with only a credential from ${fam.client.name}'s Credentials card; their Security leads are told.`);
    expect(v.hold.diff).not.toContain("The client's other products reach it too");
    // Asked of the proposing product's Security lead alone.
    const asked = wakeRole.mock.calls.map((c) => (c[0] as { id: string }).id);
    expect(asked).toEqual([fam.shop.id]);
    expect(wakeRole.mock.calls[0][2]).toMatchObject({ task: expect.stringMatching(/the client's allow-list, which every product of the client/) });

    expect(await judge(v.hold.id, "approve")).toMatchObject({ outcome: "approved" });
    expect(await getClientEgressEntry(fam.client.id, "mirror.acme.dev", 443)).toMatchObject({ mode: "tunnel", why: "the package mirror", addedBy: "SHOP-7" });
    expect(await getEgressEntry(fam.shop.id, "mirror.acme.dev", 443)).toBeNull();
    expect(tellDoOnTodo).toHaveBeenCalledWith(todoId, expect.stringMatching(/It is written: every product's sessions of the client/), expect.anything());
  });

  it("words a change and a removal as H5 does", async () => {
    await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "tunnel" }, "x", "y");
    const change = (await holdEgressChange(add({ action: "change", entry: { mode: "inspect" }, before: { mode: "tunnel" } }), facts())) as { hold: { what: string } };
    expect(change.hold.what).toBe(`Change mirror.acme.dev on ${fam.client.name}'s allow-list`);
    const remove = (await holdEgressChange(add({ action: "remove", entry: null, before: { mode: "tunnel" }, host: "mirror.acme.dev", why: "gone" }), facts())) as { hold: { what: string; diff: string } };
    expect(remove.hold.what).toBe(`Remove mirror.acme.dev from ${fam.client.name}'s allow-list`);
    expect(remove.hold.diff).not.toContain("Every product of");
  });

  it("tells each other product's Security lead once it is written, once, and none on a removal (criteria 3 and 4)", async () => {
    const v = (await holdEgressChange(add(), facts())) as { hold: { id: string } };
    expect(toldOf(fam.pay.id)).toEqual([]);
    await judge(v.hold.id, "approve");
    expect(toldOf(fam.pay.id)).toHaveLength(1);
    expect(toldOf(fam.pay.id)[0][2]).toMatchObject({ task: expect.stringMatching(/is written: Add mirror\.acme\.dev to [\s\S]*Nothing is asked of you/) });
    // Not the proposing product's, which judged it, nor one whose Security lead is off.
    expect(toldOf(fam.shop.id)).toEqual([]);
    expect(toldOf(fam.quiet.id)).toEqual([]);

    const remove = (await holdEgressChange(add({ action: "remove", entry: null, before: { mode: "tunnel" }, why: "no longer read" }), facts())) as { hold: { id: string } };
    expect(await judge(remove.hold.id, "approve")).toMatchObject({ outcome: "approved" });
    expect(await getClientEgressEntry(fam.client.id, "mirror.acme.dev", 443)).toBeNull();
    expect(toldOf(fam.pay.id)).toHaveLength(1);
  });

  it("writes nothing at the client on a decline, and nothing where the client's entry moved while it waited", async () => {
    const v = (await holdEgressChange(add({ host: "paste.example.com" }), facts())) as { hold: { id: string } };
    await judge(v.hold.id, "decline");
    expect(await getClientEgressEntry(fam.client.id, "paste.example.com", 443)).toBeNull();
    const moved = (await holdEgressChange(add(), facts())) as { hold: { id: string } };
    await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "inspect" }, "someone else's", "Laurence");
    await judge(moved.hold.id, "approve");
    expect(await getClientEgressEntry(fam.client.id, "mirror.acme.dev", 443)).toMatchObject({ mode: "inspect" });
    expect(toldOf(fam.pay.id)).toEqual([]);
  });

  it("keeps a client's change and the product's own on the same host as two holds", async () => {
    const atClient = (await holdEgressChange(add(), facts())) as { hold: { id: string } };
    const own = (await holdEgressChange(add({ clientId: undefined }), { ...facts(), client: undefined })) as { hold: { id: string } };
    expect(own.hold.id).not.toBe(atClient.hold.id);
  });
});

describe("set_egress, remove_egress and list_egress at the client", () => {
  it("proposes at the client, refuses a product's credential or an environment's token there, and lists the client's entries apart (criterion 5)", async () => {
    wakeRole.mockClear();
    const fam = await family();
    const dir = mkdtempSync(join(tmpdir(), "afk-client-egress-"));
    writeFileSync(join(dir, "mirror"), "client-secret\n");
    writeFileSync(join(dir, "shop"), "shop-secret\n");
    await createCredential({ clientId: fam.client.id }, "MIRROR_TOKEN", ["do"], join(dir, "mirror"));
    await createCredential({ productId: fam.shop.id }, "SHOP_TOKEN", ["do"], join(dir, "shop"));
    const session = await createSession("product", fam.shop.id, "Shop's Do", "do");
    const tools = new Map(egressTools({ productId: fam.shop.id, sessionId: session.id }).map((t) => [t.name, t]));
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse((await (tools.get(name)!.run as (a: unknown) => Promise<string>)(args)) as string);
    const inspect = (credential: string) => ({ mode: "inspect", inject: [{ header: "authorization", credential, prefix: "Bearer " }] });

    await expect(call("set_egress", { host: "api.shop.dev", entry: inspect("SHOP_TOKEN"), why: "x", at: "client" })).rejects.toThrow(/Credentials card holds no SHOP_TOKEN/);
    await expect(call("set_egress", { host: "api.shop.dev", entry: inspect("@environment"), why: "x", at: "client" })).rejects.toThrow(/never on the client's/);
    const held = await call("set_egress", { host: "mirror.acme.dev", entry: inspect("MIRROR_TOKEN"), why: "the mirror", at: "client" });
    expect(held.state).toBe("held");
    await judgeGuardrail(fam.shop.id, "judge", held.hold, { verdict: "approve", rule: "The fence › Egress", why: "the client's own mirror" });
    await putEgressEntry(fam.shop.id, "mirror.acme.dev", 443, { mode: "tunnel" }, "its own", "x");
    await putEgressEntry(fam.pay.id, "cdn.pay.dev", 443, { mode: "tunnel" }, "a sibling's", "x");

    const listed = await call("list_egress", {});
    expect(listed.entries.map((e: { host: string }) => e.host)).toEqual(["mirror.acme.dev"]);
    expect(listed.client).toEqual([expect.objectContaining({ host: "mirror.acme.dev", mode: "inspect", why: "the mirror", overridden: true })]);
    expect(listed.siblings.map((e: { host: string }) => e.host)).toEqual(["cdn.pay.dev"]);

    // Removing it is held too, and comes back as a change to the client's list.
    const removing = await call("remove_egress", { host: "mirror.acme.dev", why: "done", at: "client" });
    expect(removing.state).toBe("held");
    await expect(call("remove_egress", { host: "nothing.acme.dev", why: "x", at: "client" })).rejects.toThrow(new RegExp(`not on ${fam.client.name}'s allow-list`));
  });

  it("refuses the same entry problems as a product's, at the client", () => {
    expect(clientEntryProblem("*.acme.dev", 443, { mode: "inspect" }, new Set())).toMatch(/wildcard is tunnelled only/);
    expect(clientEntryProblem("mirror.acme.dev", 443, { mode: "tunnel" }, new Set())).toBeNull();
    expect(clientEntryProblem("api.acme.dev", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "@claude" }] }, new Set())).toBeNull();
  });
});

describe("a client's entry in what each product is given", () => {
  const record = (productId: string, host: string) => ({ productId, host, port: 443, mode: "tunnel" as const, why: "", addedBy: "x", createdAt: "", updatedAt: "" });
  it("puts the product's own first, then the client's, then a sibling's, on the same host and port", () => {
    const client = [{ ...record("", "a.dev"), clientId: "c1", mode: "inspect" as const }, { ...record("", "b.dev"), clientId: "c1" }];
    const given = productEntries("p1", [record("p2", "b.dev"), record("p2", "c.dev")], [record("p1", "a.dev")], client);
    expect(given.map((e) => [e.host, e.productId, e.client ?? null])).toEqual([
      ["b.dev", "", "c1"],
      ["c.dev", "p2", null],
      ["a.dev", "p1", null],
    ]);
  });

  it("reaches a Mac VM's list by host, as a product's own does", () => {
    const vm = vmEgressOf("p1", { siblings: [], own: [], client: [{ ...record("", "mirror.acme.dev"), clientId: "c1" }] }, []);
    expect(vm.allow).toContain("mirror.acme.dev");
  });
});

describe("a client's entry in the gateway's orders (criterion 2)", () => {
  it("reaches every product, apart or not, and the client's own sessions, putting in only the client's own copy, with a product's own entry winning", async () => {
    for (const apart of [false, true]) {
      const fam = await family(apart);
      const cell = await addCell(`cell-${n()}`, "Test cell");
      await updateClient(fam.client.id, { cellId: cell.id });
      await setPool({ kind: "client", id: fam.client.id }, [{ accountId: (await createAccount(`Acct ${n()}`, `/tokens/c-${n()}.token`)).id }]);
      const inject = [{ header: "authorization", credential: "MIRROR_TOKEN", prefix: "Bearer " }];
      await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "inspect", rules: [{ methods: ["GET"] }], inject }, "", "x");
      await putClientEgressEntry(fam.client.id, "api.shop.dev", 443, { mode: "inspect", inject }, "", "x");
      // The shop's own entry on one host stands in for the client's there.
      await putEgressEntry(fam.shop.id, "api.shop.dev", 443, { mode: "tunnel" }, "", "x");
      // A product's copy of the same variable, as a product's own credential would be written: never put in on the client's entry.
      await recordWritten(productCredentialKey(fam.client.id, fam.shop.id, "do", "MIRROR_TOKEN"), { client: fam.client.id, remoteKey: "product-copy", property: "value", product: fam.shop.id, job: "do", envVar: "MIRROR_TOKEN" });
      const own = clientCredentialKey(fam.client.id, "do", "MIRROR_TOKEN");
      const dir = mkdtempSync(join(tmpdir(), "afk-client-egress-"));
      writeFileSync(join(dir, "mirror"), "client-secret\n");
      await createCredential({ clientId: fam.client.id }, "MIRROR_TOKEN", ["do", "explore"], join(dir, "mirror"));
      await recordWritten(own, { client: fam.client.id, remoteKey: "client-copy", property: "value", job: "do", envVar: "MIRROR_TOKEN", clientCredential: true });

      const orders = await gatewayOrders(cell.id);
      const products = orders.clients.find((c) => c.id === fam.client.id)!.products;
      const mirror = (id: string, job?: string) => products.find((p) => p.id === id && p.job === job && !p.session)!.entries.find((e) => e.host === "mirror.acme.dev");
      for (const p of [fam.shop, fam.pay, fam.quiet]) {
        expect(mirror(p.id, "do")).toEqual({ host: "mirror.acme.dev", mode: "inspect", rules: [{ methods: ["GET"] }], inject: [{ header: "authorization", credential: own }] });
        // With no job, and on checks and builds, its host and rules alone.
        expect(mirror(p.id)).toEqual({ host: "mirror.acme.dev", mode: "inspect", rules: [{ methods: ["GET"] }] });
        for (const job of UNREVIEWED_JOBS) expect(mirror(p.id, job)).toEqual({ host: "mirror.acme.dev", mode: "inspect", rules: [{ methods: ["GET"] }] });
        // Never in research, which is open.
        expect(products.find((x) => x.id === p.id && x.job === "research")!.entries.some((e) => e.host === "mirror.acme.dev")).toBe(false);
      }
      expect(products.find((p) => p.id === fam.shop.id && p.job === "do")!.entries.find((e) => e.host === "api.shop.dev")).toEqual({ host: "api.shop.dev", mode: "tunnel" });
      expect(products.find((p) => p.id === fam.pay.id && p.job === "do")!.entries.find((e) => e.host === "api.shop.dev")!.inject).toEqual([{ header: "authorization", credential: own }]);
      // The client's own sessions: with no job its host alone, under the job its copy was written for its credential; its checks nothing.
      expect(mirror(`client-${fam.client.id}`)).toEqual({ host: "mirror.acme.dev", mode: "inspect", rules: [{ methods: ["GET"] }] });
      expect(mirror(`client-${fam.client.id}`, "do")!.inject).toEqual([{ header: "authorization", credential: own }]);
      for (const job of UNREVIEWED_JOBS) expect(products.find((p) => p.id === `client-${fam.client.id}` && p.job === job)!.entries).toEqual([]);
      expect(orders.credentials.filter((c) => c.key === own)).toEqual([{ key: own, client: fam.client.id, remoteKey: "client-copy", property: "value" }]);
      expect(JSON.stringify(products)).not.toContain("product-copy");
    }
  });
});

describe("a client credential written for its client's list at dispatch", () => {
  const writes: { path: string; value: string }[] = [];
  let addrBefore: string | undefined;
  let dir: string;
  beforeEach(() => {
    writes.length = 0;
    dir = mkdtempSync(join(tmpdir(), "afk-client-egress-"));
    writeFileSync(join(dir, "max.token"), "sk-ant-oat-max\n");
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push({ path: url.split("/v1/gateway/data/")[1], value: JSON.parse(init.body as string).data.value });
      return new Response(JSON.stringify(url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {}), { status: 200 });
    }) as never);
    addrBefore = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    return () => {
      if (addrBefore === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = addrBefore;
      setGatewayWriterFetchForTests(null);
      setOpenBaoConfigForTests(undefined);
      setOpenBaoFetchForTests(null);
    };
  });

  /**
   * An afk on OpenBao, as far as a session's read of its working secrets
   * goes: `kv` holds each working path's value, and a read of one not
   * there, or of one in `refused`, is refused.
   */
  function onOpenBao(kv: Map<string, string>, refused = new Set<string>()) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = join(dir, "openbao-jwt.pem");
    writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }));
    setOpenBaoConfigForTests({ addr: "http://bao.test", scope: "dev-12655", key });
    setOpenBaoFetchForTests((async (input: string, init?: RequestInit) => {
      const api = new URL(String(input)).pathname.replace(/^\/v1\//, "");
      if (api.endsWith("/login")) return new Response(JSON.stringify({ auth: { client_token: "hvs.session", lease_duration: 3600 } }), { status: 200 });
      const at = /^working\/data\/(.*)$/.exec(api)?.[1] ?? "";
      const value = refused.has(at) ? undefined : kv.get(at);
      if (value === undefined) return new Response(JSON.stringify({ errors: ["permission denied"] }), { status: 403 });
      return new Response(JSON.stringify({ data: { data: { value } } }), { status: 200 });
    }) as never);
  }

  /** A Do on one of the shop's todos, handed what its spawn hands it: its rows, each copied into its own directory. */
  async function handedDo(fam: Awaited<ReturnType<typeof family>>, todoId?: string) {
    const todo = todoId ?? (await createTodo(fam.shop.id, `Read the mirror ${n()}`, { creator: "human" })).id;
    const session = await createSession("todo", todo, "Do", "do");
    const rows = (await credentialsForSession(session.id))!.credentials;
    const credentials = await sessionCredentialFiles({ sessionId: session.id, productId: fam.shop.id, clientId: fam.client.id, productName: fam.shop.name, job: "do", credentials: rows });
    return { credentials, clientHanded: clientHandedVars(rows) };
  }

  const dispatch = (fam: Awaited<ReturnType<typeof family>>, account: Account, handed: { credentials: Record<string, string>; clientHanded: string[] }) =>
    writeGatewayCredentials({ clientId: fam.client.id, productId: fam.shop.id, productSlug: fam.shop.slug, job: "do", account, ...handed });

  it("writes the client's own file into the client's slot for the job, swaps the pod's copy at the path it was handed, and drops it once it reaches the job no more", async () => {
    const fam = await family();
    writeFileSync(join(dir, "mirror"), "client-secret\n");
    await createCredential({ clientId: fam.client.id }, "MIRROR_TOKEN", ["do"], join(dir, "mirror"));
    await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "MIRROR_TOKEN", prefix: "Bearer " }] }, "", "x");
    const account = await createAccount(`Max ${n()}`, join(dir, "max.token"), { provider: "subscription" });
    const handed = await handedDo(fam);
    expect(handed.credentials.MIRROR_TOKEN).not.toBe(join(dir, "mirror"));

    const written = await dispatch(fam, account, handed);
    expect(writes.find((w) => w.path.endsWith(`/clients/${fam.client.id}/client-credentials/do/MIRROR_TOKEN`))).toMatchObject({ value: "Bearer client-secret" });
    expect(written.placeholders.get(handed.credentials.MIRROR_TOKEN)).toBe(`${placeholderFor("MIRROR_TOKEN")}\n`);
    expect((await writtenCredentials())[clientCredentialKey(fam.client.id, "do", "MIRROR_TOKEN")]).toMatchObject({ client: fam.client.id, job: "do", envVar: "MIRROR_TOKEN", clientCredential: true });

    // The client's own session, which was handed no file: written all the same, from the client's file.
    writes.length = 0;
    const atClient = await writeGatewayCredentials({ clientId: fam.client.id, productId: null, productSlug: null, job: "do", account, credentials: {} });
    expect(writes.some((w) => w.path.endsWith("/client-credentials/do/MIRROR_TOKEN") && w.value === "Bearer client-secret")).toBe(true);
    expect(atClient.placeholders.size).toBe(0);

    // A job the credential doesn't reach writes nothing for it.
    writes.length = 0;
    await writeGatewayCredentials({ clientId: fam.client.id, productId: fam.shop.id, productSlug: fam.shop.slug, job: "verify", account, credentials: {} });
    expect(writes.some((w) => w.path.includes("client-credentials"))).toBe(false);
  });

  it("reads a client credential held in OpenBao as a session of the job, and swaps the bound field in the pod's copy at the path it was handed (AFK-12655)", async () => {
    const fam = await family();
    const kv = new Map<string, string>();
    onOpenBao(kv);
    const row = await createCredential({ clientId: fam.client.id }, "MIRROR_CONFIG", ["do"], credentialRef("dev-12655", { clientId: fam.client.id }, "MIRROR_CONFIG", "a1b2c3d4"));
    kv.set(refPathForJob(row.filePath, "do"), "server: https://mirror.acme.dev\ntoken: client-secret\n");
    await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "MIRROR_CONFIG", field: "token", prefix: "Bearer " }] }, "", "x");
    const account = await createAccount(`Max ${n()}`, join(dir, "max.token"), { provider: "subscription" });
    const handed = await handedDo(fam);
    expect(readFileSync(handed.credentials.MIRROR_CONFIG, "utf8")).toContain("client-secret");

    const written = await dispatch(fam, account, handed);
    expect(writes.find((w) => w.path.endsWith(`/clients/${fam.client.id}/client-credentials/do/MIRROR_CONFIG--token`))).toMatchObject({ value: "Bearer client-secret" });
    const pod = written.placeholders.get(handed.credentials.MIRROR_CONFIG);
    expect(pod).toContain("server: https://mirror.acme.dev");
    expect(pod).toContain(placeholderFor("MIRROR_CONFIG"));
    expect(pod).not.toContain("client-secret");
    expect(written.skipped).toEqual([]);
  });

  it("leaves a product's row of the same variable, a todo's included, as the pod was handed it, writing the client's slot from the client's own row", async () => {
    const fam = await family();
    writeFileSync(join(dir, "mirror"), "client-secret\n");
    writeFileSync(join(dir, "shop-mirror"), "shop-secret\n");
    writeFileSync(join(dir, "todo-mirror"), "todo-secret\n");
    await createCredential({ clientId: fam.client.id }, "MIRROR_TOKEN", ["do"], join(dir, "mirror"));
    await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "MIRROR_TOKEN", prefix: "Bearer " }] }, "", "x");
    const account = await createAccount(`Max ${n()}`, join(dir, "max.token"), { provider: "subscription" });
    // The store keeps a variable to one row per job across a client and its products, so a product's row of the
    // client's variable is one made before the product moved under the client.
    const elsewhere = await createClient(`Globex ${n()}`);
    await connection.db.prepare("UPDATE products SET client_id = ? WHERE id = ?").run(elsewhere.id, fam.shop.id);
    const todo = (await createTodo(fam.shop.id, "Read the mirror as the todo", { creator: "human" })).id;
    const todoRow = await createCredential({ productId: fam.shop.id }, "MIRROR_TOKEN", ["do"], join(dir, "todo-mirror"), [todo]);
    await connection.db.prepare("UPDATE products SET client_id = ? WHERE id = ?").run(fam.client.id, fam.shop.id);

    // A Do on the todo is handed the todo's row.
    const onTodo = await handedDo(fam, todo);
    expect(readFileSync(onTodo.credentials.MIRROR_TOKEN, "utf8")).toBe("todo-secret\n");
    const forTodo = await dispatch(fam, account, onTodo);
    expect(forTodo.placeholders.has(onTodo.credentials.MIRROR_TOKEN)).toBe(false);
    expect(writes.find((w) => w.path.endsWith("/client-credentials/do/MIRROR_TOKEN"))).toMatchObject({ value: "Bearer client-secret" });

    // A Do is handed the product's row, where the product has one in its place.
    await removeCredential(todoRow.id);
    await connection.db.prepare("UPDATE products SET client_id = ? WHERE id = ?").run(elsewhere.id, fam.shop.id);
    await createCredential({ productId: fam.shop.id }, "MIRROR_TOKEN", ["do"], join(dir, "shop-mirror"));
    await connection.db.prepare("UPDATE products SET client_id = ? WHERE id = ?").run(fam.client.id, fam.shop.id);
    writes.length = 0;
    const onOther = await handedDo(fam);
    expect(readFileSync(onOther.credentials.MIRROR_TOKEN, "utf8")).toBe("shop-secret\n");
    const forOther = await dispatch(fam, account, onOther);
    expect(forOther.placeholders.has(onOther.credentials.MIRROR_TOKEN)).toBe(false);
    expect(writes.find((w) => w.path.endsWith("/client-credentials/do/MIRROR_TOKEN"))).toMatchObject({ value: "Bearer client-secret" });
  });

  it("hands the pod the placeholder alone where the client's row it was handed is retired before dispatch, injecting nothing for it (AFK-12674)", async () => {
    const fam = await family();
    writeFileSync(join(dir, "mirror"), "client-secret\n");
    const row = await createCredential({ clientId: fam.client.id }, "MIRROR_TOKEN", ["do"], join(dir, "mirror"));
    await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "MIRROR_TOKEN", prefix: "Bearer " }] }, "", "x");
    const account = await createAccount(`Max ${n()}`, join(dir, "max.token"), { provider: "subscription" });
    const handed = await handedDo(fam);
    expect(readFileSync(handed.credentials.MIRROR_TOKEN, "utf8")).toBe("client-secret\n");

    // Retired while the session waits for room in its cell.
    await connection.db.prepare("UPDATE credentials SET retired_at = statement_timestamp() WHERE id = ?").run(row.id);
    const written = await dispatch(fam, account, handed);
    expect(written.placeholders.get(handed.credentials.MIRROR_TOKEN)).toBe(`${placeholderFor("MIRROR_TOKEN")}\n`);
    expect(writes.some((w) => w.path.includes("client-credentials"))).toBe(false);
  });

  it("swaps the pod's copy of the client's row it was handed where a product's row of the same variable is added before dispatch (AFK-12674)", async () => {
    const fam = await family();
    writeFileSync(join(dir, "mirror"), "client-secret\n");
    writeFileSync(join(dir, "shop-mirror"), "shop-secret\n");
    await createCredential({ clientId: fam.client.id }, "MIRROR_TOKEN", ["do"], join(dir, "mirror"));
    await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "MIRROR_TOKEN", prefix: "Bearer " }] }, "", "x");
    const account = await createAccount(`Max ${n()}`, join(dir, "max.token"), { provider: "subscription" });
    const handed = await handedDo(fam);
    expect(readFileSync(handed.credentials.MIRROR_TOKEN, "utf8")).toBe("client-secret\n");

    // The product's row is made with the product under another client, since the store keeps a variable to one row per job.
    const elsewhere = await createClient(`Globex ${n()}`);
    await connection.db.prepare("UPDATE products SET client_id = ? WHERE id = ?").run(elsewhere.id, fam.shop.id);
    await createCredential({ productId: fam.shop.id }, "MIRROR_TOKEN", ["do"], join(dir, "shop-mirror"));
    await connection.db.prepare("UPDATE products SET client_id = ? WHERE id = ?").run(fam.client.id, fam.shop.id);

    const written = await dispatch(fam, account, handed);
    expect(written.placeholders.get(handed.credentials.MIRROR_TOKEN)).toBe(`${placeholderFor("MIRROR_TOKEN")}\n`);
    expect(writes.find((w) => w.path.endsWith("/client-credentials/do/MIRROR_TOKEN"))).toMatchObject({ value: "Bearer client-secret" });
  });

  it("hands the pod the placeholder alone where the client's file can't be read at its bound field, as a product's (AFK-12132)", async () => {
    const fam = await family();
    // The bound field holds a mapping, not a value: it may be the secret itself, so the real file never reaches the pod.
    writeFileSync(join(dir, "mirror.yaml"), "token:\n  nested: client-secret\n");
    await createCredential({ clientId: fam.client.id }, "MIRROR_TOKEN", ["do"], join(dir, "mirror.yaml"));
    await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "MIRROR_TOKEN", field: "token" }] }, "", "x");
    const account = await createAccount(`Max ${n()}`, join(dir, "max.token"), { provider: "subscription" });
    const handed = await handedDo(fam);

    const written = await dispatch(fam, account, handed);
    expect(written.placeholders.get(handed.credentials.MIRROR_TOKEN)).toBe(`${placeholderFor("MIRROR_TOKEN")}\n`);
    expect(written.skipped.map((m) => m.message)).toEqual(["MIRROR_TOKEN has no value at field token"]);
    expect(writes.some((w) => w.path.includes("client-credentials") && w.value.includes("client-secret"))).toBe(false);
  });

  it("skips a client credential it can't read, writes its slot empty, and hands the pod the placeholder alone, for an OpenBao read refused and a missing file (AFK-12655)", async () => {
    const fam = await family();
    const kv = new Map<string, string>();
    const refused = new Set<string>();
    onOpenBao(kv, refused);
    const row = await createCredential({ clientId: fam.client.id }, "MIRROR_TOKEN", ["do"], credentialRef("dev-12655", { clientId: fam.client.id }, "MIRROR_TOKEN", "a1b2c3d4"));
    kv.set(refPathForJob(row.filePath, "do"), "client-secret\n");
    await putClientEgressEntry(fam.client.id, "mirror.acme.dev", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "MIRROR_TOKEN", prefix: "Bearer " }] }, "", "x");
    const account = await createAccount(`Max ${n()}`, join(dir, "max.token"), { provider: "subscription" });
    const handed = await handedDo(fam);
    // Written once, so the refused read below writes its slot empty.
    await dispatch(fam, account, handed);
    expect(writes.find((w) => w.path.endsWith("/client-credentials/do/MIRROR_TOKEN"))).toMatchObject({ value: "Bearer client-secret" });

    refused.add(refPathForJob(row.filePath, "do"));
    writes.length = 0;
    const written = await dispatch(fam, account, handed);
    expect(written.skipped.map((m) => m.message)).toEqual([expect.stringMatching(/^MIRROR_TOKEN can't be read \(.*permission denied.*\)$/)]);
    expect(writes.find((w) => w.path.endsWith("/client-credentials/do/MIRROR_TOKEN"))).toMatchObject({ value: "" });
    expect(written.placeholders.get(handed.credentials.MIRROR_TOKEN)).toBe(`${placeholderFor("MIRROR_TOKEN")}\n`);

    // A client row whose file is gone skips the same way, for a session of the client handed nothing.
    setOpenBaoConfigForTests(undefined);
    const other = await createClient(`Globex ${n()}`);
    await createCredential({ clientId: other.id }, "MIRROR_TOKEN", ["do"], join(dir, "gone"));
    await putClientEgressEntry(other.id, "mirror.acme.dev", 443, { mode: "inspect", inject: [{ header: "authorization", credential: "MIRROR_TOKEN" }] }, "", "x");
    const atClient = await writeGatewayCredentials({ clientId: other.id, productId: null, productSlug: null, job: "do", account, credentials: {} });
    expect(atClient.skipped.map((m) => m.message)).toEqual(["MIRROR_TOKEN can't be read (ENOENT)"]);
  });
});
