import { describe, expect, it, vi } from "vitest";

const { writes, place } = vi.hoisted(() => ({
  writes: vi.fn(async (..._args: unknown[]) => {}),
  place: { kind: "cell" as string },
}));
vi.mock("../hub", async (real) => ({ ...(await real<typeof import("../hub")>()), onHub: () => true }));
vi.mock("../environments/place", async (real) => ({
  ...(await real<typeof import("../environments/place")>()),
  placeOfClientNow: async () => (place.kind === "cell" ? { kind: "cell", cellId: "c", environments: { cell: "test", domain: "envs.example.com", ingress: "gateway", gateway: null } } : { kind: "hub" }),
}));
vi.mock("./writer", async (real) => ({ ...(await real<typeof import("./writer")>()), gatewayWritable: () => true, writeForClient: writes }));

import { createAccount } from "../store/bound/accounts";
import { addCell } from "../store/bound/cells";
import { putDeliveryChain } from "../store/bound/chains";
import { createClient, updateClient } from "../store/bound/clients";
import { putDeliveryTarget } from "../store/bound/deliveries";
import { setPool } from "../store/bound/pools";
import { createProduct } from "../store/bound/products";
import { readEnvironmentToken } from "./environment-driver";
import { putEgressEntry } from "../store/bound/egress";
import { COPY_TOKEN_TTL_S, environmentKey, refreshEnvironmentToken } from "./environment-token";
import { gatewayOrders } from "./orders";
import { isHubInstall } from "../delivery/targets";
import { installsHub, refreshStagingTokens, refreshStagingTokensOf, stagingDriversOf, stagingPlacesOf } from "./staging-driver";
import { REPLAY_JOB } from "./token";
import { environmentCredentialKey, writtenCredentials } from "./written";

const n = () => Math.random().toString(36).slice(2, 8);
const helm = { kind: "helm", repo: "app", script: "deploy/hub/install.sh stg-hub", context: "c", credential: null, health: null };
// A product's own server on staging, installed by a script of its own: no afk hub, so no door with a driver route.
const app = { ...helm, script: "deploy/install.sh stg" };

describe("a staging place's driver token (AFK-6584)", () => {
  it("is put in for the product's replays alone, on the staging place's host, and goes with the place", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/stg-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`afk-${n()}`, { clientId: client.id });
    const host = `stg-${n()}.example.test`;
    await putDeliveryTarget(product.id, "stg", { ...helm, place: { installation: "Acme's staging", rung: "staging", group: "acme", url: `https://${host}/` } } as never);
    await putDeliveryTarget(product.id, "prd", { ...helm, place: { installation: "Acme's live", rung: "production", group: "acme", url: "https://live.example.test/" } } as never);
    await putDeliveryChain(product.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [] }] }, "app", "0".repeat(40));
    // Only the staging step's place: never production's.
    expect(await stagingDriversOf(product)).toEqual([{ target: "stg", host }]);

    const ofProduct = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === product.id);
    const reaching = async () => (await ofProduct()).filter((p) => p.entries.some((e) => e.host === host));
    // Nothing written yet: the host is nowhere, though the replay variant is always there.
    expect(await reaching()).toEqual([]);
    expect((await ofProduct()).some((p) => p.job === REPLAY_JOB)).toBe(true);

    await refreshStagingTokensOf(product, Date.now());
    const key = environmentCredentialKey(client.id, product.id, host);
    expect((await writtenCredentials())[key]).toMatchObject({ product: product.id, environmentHost: host, replay: "stg" });
    const written = writes.mock.calls.at(-1)![1] as { data: { value: string } }[];
    const read = readEnvironmentToken(written[0].data.value.replace(/^Bearer /, ""), environmentKey())!;
    expect(read.host).toBe(host);
    // Two hours, as a pinned copy's.
    expect(read.expires - read.issued).toBe(COPY_TOKEN_TTL_S);

    // The replay variant alone reaches the place, signed in; no session, check, build or research variant does.
    const variants = await reaching();
    expect(variants.map((p) => [p.job ?? null, p.session ?? null])).toEqual([[REPLAY_JOB, null]]);
    expect(variants[0].entries.find((e) => e.host === host)).toEqual({ host, mode: "inspect", upgrades: ["websocket"], inject: [{ header: "authorization", credential: key }] });
    expect(variants[0].open).toBe(false);
    // Nothing else of the product's is put in for a replay.
    expect(variants[0].entries.filter((e) => e.host !== host).some((e) => e.inject || e.sigv4 || e.clientCertificate)).toBe(false);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(true);

    // The place leaves the chain: its host and credential leave the orders at once, and the sweep writes its slot empty and forgets the record.
    const remote = (await writtenCredentials())[key]!.remoteKey;
    await putDeliveryChain(product.id, "app", { artefact: "app", steps: [{ target: "prd", gates: [] }] }, "app", "0".repeat(40));
    expect(await reaching()).toEqual([]);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(false);
    await refreshStagingTokens();
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: remote, key, data: { value: "" } }]);
    expect((await writtenCredentials())[key]).toBeUndefined();
  });

  it("is minted only for an afk hub's place, and a product's own server's place is tunnelled with nothing put in (AFK-11362)", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/stg-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`acme-${n()}`, { clientId: client.id });
    const own = `stg-${n()}.example.test`;
    const hub = `hub-${n()}.example.test`;
    const ported = `api-${n()}.example.test`;
    const listed = `listed-${n()}.example.test`;
    const place = (url: string) => ({ installation: "Acme's staging", rung: "staging", group: "acme", url });
    await putDeliveryTarget(product.id, "stg", { ...app, place: place(`https://${own}/`) } as never);
    await putDeliveryTarget(product.id, "stg-hub", { ...helm, place: place(`https://${hub}/`) } as never);
    await putDeliveryTarget(product.id, "stg-api", { kind: "terraform", repo: "app", dir: "tf", place: place(`https://${ported}:8443/`) } as never);
    await putDeliveryTarget(product.id, "stg-listed", { ...app, place: place(`https://${listed}/`) } as never);
    await putDeliveryChain(product.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [] }, { target: "stg-hub", gates: [] }, { target: "stg-api", gates: [] }, { target: "stg-listed", gates: [] }] }, "app", "0".repeat(40));
    // The product's own list names one place's host, with rules of its own.
    await putEgressEntry(product.id, listed, 443, { mode: "inspect", rules: [{ methods: ["GET"] }] }, "reads its staging", "x");

    // Every place is a staging place, but only the hub's has a driver.
    expect((await stagingPlacesOf(product)).map((p) => [p.target, p.hub, p.port ?? 443])).toEqual([["stg", false, 443], ["stg-hub", true, 443], ["stg-api", false, 8443], ["stg-listed", false, 443]]);
    expect(await stagingDriversOf(product)).toEqual([{ target: "stg-hub", host: hub }]);

    // A token minted for the product's own server before (as every place had one until AFK-11362).
    await refreshEnvironmentToken(product.id, own, Date.now(), false, { replay: "stg" });
    const stale = environmentCredentialKey(client.id, product.id, own);
    expect((await writtenCredentials())[stale]).toMatchObject({ replay: "stg", environmentHost: own });

    // The hub mints for the hub's place alone.
    writes.mockClear();
    await refreshStagingTokensOf(product, Date.now());
    const key = environmentCredentialKey(client.id, product.id, hub);
    expect((await writtenCredentials())[key]).toMatchObject({ replay: "stg-hub", environmentHost: hub });
    expect(writes.mock.calls.flatMap((c) => c[1] as { key: string }[]).map((w) => w.key)).toEqual([key]);
    for (const h of [ported, listed]) expect((await writtenCredentials())[environmentCredentialKey(client.id, product.id, h)]).toBeUndefined();

    const orders = async () => await gatewayOrders(cell.id);
    const replay = async () => (await orders()).clients.find((c) => c.id === client.id)!.products.find((p) => p.id === product.id && p.job === REPLAY_JOB)!;
    const entries = (await replay()).entries;
    // The hub's place signed in; the product's own servers reached as sent, their authorization theirs.
    expect(entries.find((e) => e.host === hub)).toEqual({ host: hub, mode: "inspect", upgrades: ["websocket"], inject: [{ header: "authorization", credential: key }] });
    expect(entries.filter((e) => e.host === own)).toEqual([{ host: own, mode: "tunnel" }]);
    expect(entries.filter((e) => e.host === ported)).toEqual([{ host: ported, port: 8443, mode: "tunnel" }]);
    // A place the product's list already names keeps that entry, and gets no second one.
    expect(entries.filter((e) => e.host === listed)).toEqual([{ host: listed, mode: "inspect", rules: [{ methods: ["GET"] }] }]);
    // Nothing is put in anywhere but the hub's place.
    expect(entries.filter((e) => e.host !== hub).some((e) => e.inject || e.sigv4 || e.clientCertificate)).toBe(false);
    // Reaching no more than before: the places' hosts and the product's own list.
    expect(entries.map((e) => e.host).sort()).toEqual([own, hub, ported, listed].sort());
    // The stale token stands no more: the orders drop it, and the sweep writes its slot empty and forgets it.
    expect((await orders()).credentials.map((c) => c.key)).not.toContain(stale);
    expect((await orders()).credentials.map((c) => c.key)).toContain(key);
    const remote = (await writtenCredentials())[stale]!.remoteKey;
    await refreshStagingTokens();
    expect(writes).toHaveBeenCalledWith(client.id, [{ path: remote, key: stale, data: { value: "" } }]);
    expect((await writtenCredentials())[stale]).toBeUndefined();
    expect((await writtenCredentials())[key]).toBeDefined();

    // No other variant reaches a staging place it didn't name before.
    const others = (await orders()).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === product.id && p.job !== REPLAY_JOB);
    for (const v of others) expect(v.entries.some((e) => e.host === own || e.host === hub || e.host === ported)).toBe(false);
  });

  it("reads a hub's install as the delivery targets read it", () => {
    for (const script of ["deploy/hub/install.sh stg-hub", " deploy/hub/install.sh  hub ", "deploy/hub/install.sh", "deploy/install.sh stg", "deploy/cell/install.sh stg", "deploy/hub/install.shx", "./deploy/hub/install.sh hub"]) {
      expect(installsHub(script), script).toBe(isHubInstall(script));
    }
    expect(installsHub("deploy/hub/install.sh stg-hub")).toBe(true);
    expect(installsHub("deploy/install.sh stg")).toBe(false);
  });

  it("is minted for no place where no cell serves the client", async () => {
    const client = await createClient(`Client ${n()}`);
    const product = await createProduct(`afk-${n()}`, { clientId: client.id });
    await putDeliveryTarget(product.id, "stg", { ...helm, place: { installation: "Acme's staging", rung: "staging", group: "acme", url: "https://stg.example.test/" } } as never);
    await putDeliveryChain(product.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [] }] }, "app", "0".repeat(40));
    place.kind = "hub";
    try {
      expect(await stagingDriversOf(product)).toEqual([]);
    } finally {
      place.kind = "cell";
    }
  });
});
