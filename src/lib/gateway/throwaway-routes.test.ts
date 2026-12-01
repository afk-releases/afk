import { describe, expect, it, vi } from "vitest";

const { writes } = vi.hoisted(() => ({ writes: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock("./writer", async (real) => ({ ...(await real<typeof import("./writer")>()), gatewayWritable: () => true, writeForClient: writes }));
// How long a routes write waits, by what it writes: lets a test put one write inside another's read and write.
const hold = vi.hoisted(() => ({ delay: null as ((value: string) => number) | null }));
vi.mock("../store/bound/settings", async (real) => {
  const db = await real<typeof import("../store/bound/settings")>();
  return ({
  ...db,
  setSettingQuietly: async (key: string, value: string) => {
      const ms = key === "throwaway_routes" && hold.delay ? hold.delay(value) : 0;
      if (ms) await new Promise((r) => setTimeout(r, ms));
      return db.setSettingQuietly(key, value);
    },
});
});

import { createAccount } from "../store/bound/accounts";
import { addCell } from "../store/bound/cells";
import { createClient, updateClient } from "../store/bound/clients";
import { setPool } from "../store/bound/pools";
import { createProduct } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { refreshCopyTokens } from "./copy-driver";
import { clearDroppedSlots, gatewayOrders } from "./orders";
import { writtenCredentials } from "./written";
import { closeThrowawayRoutes, closeUnlistedThrowawayRoutes, openThrowawayGroups, openThrowawayRoutes, throwawayCredentialKey } from "./throwaway-routes";

const n = () => Math.random().toString(36).slice(2, 8);
const CA = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n";

describe("a throwaway's routes (AFK-3162)", () => {
  it("reach the session that applied it alone, inspected against the cluster's CA with the bearer the gateway holds, and close with the group", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/tw-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`afk-${n()}`, { clientId: client.id });
    const todo = await createTodo(product.id, "Prove a node pool", { creator: "human" });
    const holder = await createSession("todo", todo.id, "Do", "do");
    const other = await createSession("todo", todo.id, "Do", "do");
    const group = `afk-tw-afk-${n()}-a`;
    const cluster = "hub-abc123.hcp.example.com";

    const ofProduct = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === product.id);
    expect((await ofProduct()).some((p) => p.session || p.entries.some((e) => e.host === cluster))).toBe(false);

    await openThrowawayRoutes({
      group,
      client: client.id,
      product: product.id,
      session: holder.id,
      hosts: [{ host: cluster, ca: CA, token: "eyJ.fixture.sig" }, { host: "192.0.2.7" }],
    });
    const key = throwawayCredentialKey(client.id, product.id, group, cluster);
    // The bearer is written for the gateway, and its record names the session and the group.
    expect(writes.mock.calls.at(-1)![1]).toEqual([{ path: expect.stringContaining(`/throwaways/${group}/${cluster}`), key, data: { value: "Bearer eyJ.fixture.sig" } }]);
    expect((await writtenCredentials())[key]).toMatchObject({ client: client.id, product: product.id, session: holder.id, throwawayGroup: group });

    const variants = await ofProduct();
    const own = variants.find((p) => p.session === holder.id)!;
    expect(own.open).toBe(false);
    expect(own.entries.find((e) => e.host === cluster)).toEqual({
      host: cluster,
      mode: "inspect",
      upgrades: ["websocket", "SPDY/3.1"],
      upstreamCa: CA,
      inject: [{ header: "authorization", credential: key }],
    });
    expect(own.entries.find((e) => e.host === "192.0.2.7")).toEqual({ host: "192.0.2.7", mode: "tunnel" });
    // No other variant, and so no other session of any job, reaches either host.
    for (const host of [cluster, "192.0.2.7"]) expect(variants.filter((p) => p.entries.some((e) => e.host === host)).map((p) => p.session)).toEqual([holder.id]);
    expect(variants.some((p) => p.session === other.id)).toBe(false);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(true);
    // The egress sweep's pass over pinned copies leaves a throwaway's bearer alone: it goes with its routes, not a copy.
    await refreshCopyTokens();
    expect((await writtenCredentials())[key]).toMatchObject({ session: holder.id, throwawayGroup: group });
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(true);

    // Destroy or the sweep closes them: the hosts and the bearer leave the orders, and its record goes, its slot written empty first (AFK-9290).
    const remote = (await writtenCredentials())[key]!.remoteKey;
    expect(await closeThrowawayRoutes([group])).toBe(2);
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: remote, key, data: { value: "" } }]);
    expect((await ofProduct()).some((p) => p.session || p.entries.some((e) => e.host === cluster || e.host === "192.0.2.7"))).toBe(false);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(false);
    expect((await writtenCredentials())[key]).toBeUndefined();
    expect(await closeThrowawayRoutes([group])).toBe(0);
  });

  it("keeps a closed group closed when another group opens at the same moment", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/tw-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`afk-${n()}`, { clientId: client.id });
    const todo = await createTodo(product.id, "Prove a node pool", { creator: "human" });
    const one = await createSession("todo", todo.id, "Do", "do");
    const two = await createSession("todo", todo.id, "Do", "do");
    const a = `afk-tw-afk-${n()}-a`;
    const b = `afk-tw-afk-${n()}-b`;
    await openThrowawayRoutes({ group: a, client: client.id, product: product.id, session: one.id, hosts: [{ host: "a.hcp.example.com", ca: CA, token: "eyJ.a.sig" }, { host: "192.0.2.10" }] });
    // A destroy or the sweep closing A while another Do's apply opens B. A's close writes after B's open has read, and
    // B's write lands after A's: unserialised, B writes A back. Neither may undo the other.
    hold.delay = (value) => (value.includes(b) ? 60 : 20);
    await Promise.all([
      closeThrowawayRoutes([a]),
      openThrowawayRoutes({ group: b, client: client.id, product: product.id, session: two.id, hosts: [{ host: "b.hcp.example.com", ca: CA, token: "eyJ.b.sig" }] }),
    ]);
    hold.delay = null;
    const open = await openThrowawayGroups();
    expect(open.has(a)).toBe(false);
    expect(open.has(b)).toBe(true);
    const variants = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === product.id);
    expect(variants.some((p) => p.entries.some((e) => e.host === "a.hcp.example.com" || e.host === "192.0.2.10"))).toBe(false);
    expect(variants.find((p) => p.session === two.id)!.entries.some((e) => e.host === "b.hcp.example.com")).toBe(true);
    await closeThrowawayRoutes([b]);
  });

  it("closes, at the next sweep, the routes an apply opened after the sweep deleted and closed its group (AFK-5134)", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/tw-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`afk-${n()}`, { clientId: client.id });
    const elsewhere = await createProduct(`afk-${n()}`, { clientId: client.id });
    const todo = await createTodo(product.id, "Prove a node pool", { creator: "human" });
    const holder = await createSession("todo", todo.id, "Do", "do");
    const late = `afk-tw-afk-${n()}-a`;
    const kept = `afk-tw-afk-${n()}-b`;
    const theirs = `afk-tw-afk-${n()}-c`;
    const host = "late-abc123.hcp.example.com";
    const open = (group: string, product_: string, h: string) =>
      openThrowawayRoutes({ group, client: client.id, product: product_, session: holder.id, hosts: [{ host: h, ca: CA, token: "eyJ.late.sig" }, { host: "192.0.2.30" }] });
    await open(late, product.id, host);
    await open(kept, product.id, "kept.hcp.example.com");
    await open(theirs, elsewhere.id, "theirs.hcp.example.com");

    // The sweep deletes the group and closes its routes while a re-apply of it still runs; then the apply's Job ends and opens them again.
    expect(await closeThrowawayRoutes([late])).toBe(2);
    await open(late, product.id, host);
    const key = throwawayCredentialKey(client.id, product.id, late, host);
    expect((await openThrowawayGroups()).has(late)).toBe(true);
    expect((await writtenCredentials())[key]).toMatchObject({ throwawayGroup: late });

    // A sweep whose listing began before they opened leaves them: the apply may have made its group after that listing.
    expect(await closeUnlistedThrowawayRoutes(product.id, new Set([kept]), Date.now() - 60_000)).toEqual([]);
    expect((await openThrowawayGroups()).has(late)).toBe(true);

    // The next sweep lists the sandbox without the group, and closes them: no route, and no recorded bearer.
    await new Promise((r) => setTimeout(r, 2));
    expect(await closeUnlistedThrowawayRoutes(product.id, new Set([kept]), Date.now())).toEqual([late]);
    const groups = await openThrowawayGroups();
    expect(groups.has(late)).toBe(false);
    // A group the listing holds stays, and so does another product's, whose sandbox this listing isn't.
    expect(groups.has(kept)).toBe(true);
    expect(groups.has(theirs)).toBe(true);
    expect((await writtenCredentials())[key]).toBeUndefined();
    expect(Object.values(await writtenCredentials()).some((w) => w.throwawayGroup === late)).toBe(false);
    const variants = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === product.id);
    expect(variants.some((p) => p.entries.some((e) => e.host === host))).toBe(false);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(false);
    await closeThrowawayRoutes([kept, theirs]);
  });

  it("writes empty the bearer of a host a reopen drops, and keeps the one it holds (AFK-9290)", async () => {
    const client = await createClient(`Client ${n()}`);
    const product = await createProduct(`afk-${n()}`, { clientId: client.id });
    const group = `afk-tw-afk-${n()}-a`;
    const open = (hosts: string[]) => openThrowawayRoutes({ group, client: client.id, product: product.id, session: "s", hosts: hosts.map((host) => ({ host, ca: CA, token: `eyJ.${host}.sig` })) });
    await open(["one.hcp.example.com", "two.hcp.example.com"]);
    const one = throwawayCredentialKey(client.id, product.id, group, "one.hcp.example.com");
    const two = throwawayCredentialKey(client.id, product.id, group, "two.hcp.example.com");
    const remote = (await writtenCredentials())[two]!.remoteKey;
    await open(["one.hcp.example.com"]);
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: remote, key: two, data: { value: "" } }]);
    expect((await writtenCredentials())[two]).toBeUndefined();
    expect((await writtenCredentials())[one]).toMatchObject({ throwawayGroup: group });
    await closeThrowawayRoutes([group]);
  });

  it("closes a group whose bearer's empty write is refused, and the dropped sweep writes it empty a tick on (AFK-9290)", async () => {
    const client = await createClient(`Client ${n()}`);
    const product = await createProduct(`afk-${n()}`, { clientId: client.id });
    const group = `afk-tw-afk-${n()}-a`;
    await openThrowawayRoutes({ group, client: client.id, product: product.id, session: "s", hosts: [{ host: "gone.hcp.example.com", ca: CA, token: "eyJ.gone.sig" }] });
    const key = throwawayCredentialKey(client.id, product.id, group, "gone.hcp.example.com");
    const remote = (await writtenCredentials())[key]!.remoteKey;
    writes.mockImplementationOnce(async () => {
      throw new Error("the hub's OpenBao refused POST gateway/data: 503");
    });
    expect(await closeThrowawayRoutes([group])).toBe(1);
    expect((await openThrowawayGroups()).has(group)).toBe(false);
    // Kept, out of the orders, for the dropped sweep: not inside a tick of its writing, then written empty and forgotten.
    expect((await writtenCredentials())[key]).toMatchObject({ throwawayGroup: group });
    expect(await clearDroppedSlots()).not.toContain(key);
    expect(await clearDroppedSlots(Date.now() + 11 * 60_000)).toContain(key);
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: remote, key, data: { value: "" } }]);
    expect((await writtenCredentials())[key]).toBeUndefined();
  });

  it("leaves a first open's bearer to it while the dropped sweep runs between its record and its routes (AFK-9290)", async () => {
    const client = await createClient(`Client ${n()}`);
    const product = await createProduct(`afk-${n()}`, { clientId: client.id });
    const group = `afk-tw-afk-${n()}-a`;
    const key = throwawayCredentialKey(client.id, product.id, group, "first.hcp.example.com");
    let swept: string[] | null = null;
    // The routes write waits while the sweep runs: the bearer is recorded, its group not yet open.
    hold.delay = (value) => (value.includes(group) ? 50 : 0);
    const opening = openThrowawayRoutes({ group, client: client.id, product: product.id, session: "s", hosts: [{ host: "first.hcp.example.com", ca: CA, token: "eyJ.first.sig" }] });
    try {
      await new Promise((r) => setTimeout(r, 20));
      expect((await openThrowawayGroups()).has(group)).toBe(false);
      expect((await writtenCredentials())[key]).toBeDefined();
      swept = await clearDroppedSlots();
      await opening;
    } finally {
      hold.delay = null;
    }
    expect(swept).not.toContain(key);
    expect(writes.mock.calls.some(([, w]) => (w as { key: string; data: { value: string } }[])[0].key === key && (w as { data: { value: string } }[])[0].data.value === "")).toBe(false);
    expect((await writtenCredentials())[key]).toMatchObject({ throwawayGroup: group });
    expect((await openThrowawayGroups()).has(group)).toBe(true);
    await closeThrowawayRoutes([group]);
  });

  it("refuses a host that isn't a host name or an address, and writes nothing", async () => {
    const calls = writes.mock.calls.length;
    await expect(
      openThrowawayRoutes({ group: "afk-tw-afk-1-b", client: "c", product: "p", session: "s", hosts: [{ host: "evil.example.com/../x", token: "t" }] }),
    ).rejects.toThrow(/host name or address/);
    expect(writes.mock.calls.length).toBe(calls);
  });
});
