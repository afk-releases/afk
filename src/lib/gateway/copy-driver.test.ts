import { describe, expect, it, vi } from "vitest";

const { DOMAIN, writes } = vi.hoisted(() => ({ DOMAIN: "envs.example.com", writes: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock("../environments/place", async (real) => ({
  ...(await real<typeof import("../environments/place")>()),
  placeOfClientNow: async () => ({ kind: "cell", cellId: "c", environments: { cell: "test", domain: DOMAIN, ingress: "gateway", gateway: null } }),
}));
vi.mock("./writer", async (real) => ({ ...(await real<typeof import("./writer")>()), gatewayWritable: () => true, writeForClient: writes }));

import { createAccount } from "../store/bound/accounts";
import { addCell } from "../store/bound/cells";
import { createClient, updateClient } from "../store/bound/clients";
import { removeEnvironment, startEnvironmentDeploy } from "../store/bound/environments";
import { setPool } from "../store/bound/pools";
import { createProduct } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { copyName } from "../environments/copies";
import { cellHost } from "../environments/place";
import { readEnvironmentToken } from "./environment-driver";
import { COPY_TOKEN_TTL_S, environmentKey } from "./environment-token";
import { copyDriversOf, designHostOf, refreshCopyTokens, refreshCopyTokensOf } from "./copy-driver";
import { gatewayOrders } from "./orders";
import { environmentCredentialKey, writtenCredentials } from "./written";

const n = () => Math.random().toString(36).slice(2, 8);

describe("a pinned copy's driver token (AFK-3726)", () => {
  it("is put in for the session holding the copy alone, on the copy's host, and goes with the copy", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/copy-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`afk-${n()}`, { clientId: client.id });
    const todo = await createTodo(product.id, "Prove a branch", { creator: "human" });
    const holder = await createSession("todo", todo.id, "Do", "do");
    const other = await createSession("todo", todo.id, "Do", "do");
    const name = copyName("081d33c0000000000000000000000000000000ab", "3fa9");
    await startEnvironmentDeploy(product.id, name, { namespace: `test-${product.slug}-${name}`, sha: "081d33c", requestedBy: "copy", holder: `session:${holder.id}` });
    // A copy a part holds (a replay's) gets no driver: no session would hold it.
    await startEnvironmentDeploy(product.id, copyName("181d33c0000000000000000000000000000000ab", "aaaa"), { namespace: null, sha: "181d33c", requestedBy: "copy", holder: "part:journey-replay" });
    const host = cellHost({ cell: "test", domain: DOMAIN, ingress: "gateway", gateway: null }, product.slug, name);
    expect(await copyDriversOf(product)).toEqual([{ name, host, session: holder.id }]);

    const ofProduct = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === product.id);
    // Nothing written yet: no session's variant, and the copy's host nowhere.
    expect((await ofProduct()).some((p) => p.session || p.entries.some((e) => e.host === host))).toBe(false);

    await refreshCopyTokensOf(product, Date.now(), true);
    const key = environmentCredentialKey(client.id, product.id, host);
    expect((await writtenCredentials())[key]).toMatchObject({ product: product.id, environmentHost: host, session: holder.id });
    // The token the hub wrote names the copy's host, signed so the copy reads it with the hub's key.
    const written = writes.mock.calls.at(-1)![1] as { data: { value: string } }[];
    const token = written[0].data.value.replace(/^Bearer /, "");
    const read = readEnvironmentToken(token, environmentKey())!;
    expect(read.host).toBe(host);
    // It lives two hours, not an environment's day (the Security standard's *The Do's reach*).
    expect(read.expires - read.issued).toBe(COPY_TOKEN_TTL_S);
    expect(COPY_TOKEN_TTL_S).toBe(2 * 3600);

    const variants = await ofProduct();
    const own = variants.find((p) => p.session === holder.id)!;
    expect(own.entries.find((e) => e.host === host)).toEqual({ host, mode: "inspect", upgrades: ["websocket"], inject: [{ header: "authorization", credential: key }] });
    // Its design origin (AFK-13013): read alone, with nothing put in.
    const designs = `designs-${host}`;
    expect(designHostOf(host)).toBe(designs);
    expect(own.entries.filter((e) => e.host === designs)).toEqual([{ host: designs, mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }] }]);
    expect(own.open).toBe(false);
    // Written after the product's own variant, so a gateway reading no `session` keeps meeting that one.
    expect(variants.findIndex((p) => p.session)).toBeGreaterThan(variants.findIndex((p) => !p.job && !p.session));
    // No other variant, nor another session, carries the copy's host.
    expect(variants.filter((p) => p.entries.some((e) => e.host === host)).map((p) => p.session)).toEqual([holder.id]);
    expect(variants.filter((p) => p.entries.some((e) => e.host === designs)).map((p) => p.session)).toEqual([holder.id]);
    expect(variants.some((p) => p.session === other.id)).toBe(false);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(true);

    // The copy ends: its host and credential leave the orders at once, and the sweep writes its slot empty and forgets the record.
    const remote = (await writtenCredentials())[key]!.remoteKey;
    const { getEnvironment } = await import("../store/bound/environments");
    await removeEnvironment((await getEnvironment(product.id, name))!.id);
    expect((await ofProduct()).some((p) => p.session || p.entries.some((e) => e.host === host || e.host === designs))).toBe(false);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(false);
    await refreshCopyTokens();
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: remote, key, data: { value: "" } }]);
    expect((await writtenCredentials())[key]).toBeUndefined();
  });
});

describe("a copy's design origin (AFK-13013)", () => {
  it("is one label under the cell's wildcard, and none where that label would pass 63 characters", () => {
    expect(designHostOf("do-copy-081d33c-3fa9-afk.cell.example.com")).toBe("designs-do-copy-081d33c-3fa9-afk.cell.example.com");
    expect(designHostOf(`${"a".repeat(55)}.cell.example.com`)).toBe(`designs-${"a".repeat(55)}.cell.example.com`);
    expect(designHostOf(`${"a".repeat(56)}.cell.example.com`)).toBeNull();
  });
});
