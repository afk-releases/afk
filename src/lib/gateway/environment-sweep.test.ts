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
import { putEgressEntry, removeEgressEntry } from "../store/bound/egress";
import { setPool } from "../store/bound/pools";
import { createProduct } from "../store/bound/products";
import { cellHost } from "../environments/place";
import { ENVIRONMENT_BINDING } from "./allow-list";
import { environmentTokenState, refreshEnvironmentTokens } from "./environment-token";
import { gatewayOrders } from "./orders";
import { azureReaderCredentialKey, environmentCredentialKey, isEnvironmentDriver, proofCredentialKey, recordWritten, stagingClusterCredentialKey, writtenCredentials } from "./written";

/*
 * An environment's driver token once the allow-list entry binding it is
 * removed (AFK-10500): the orders hand its record to no gateway, though the
 * token hasn't expired, and the egress sweep writes its slot empty and
 * forgets the record and its state, so an entry added again is minted at once.
 */

const n = () => Math.random().toString(36).slice(2, 8);
const BIND = { mode: "inspect" as const, inject: [{ header: "authorization", credential: ENVIRONMENT_BINDING }], upgrades: ["websocket"] };

describe("an environment's driver token no entry binds any more (AFK-10500)", () => {
  it("leaves the orders at once, and the sweep forgets it and its state", async () => {
    const cell = await addCell(`cell-${n()}`, "Test cell");
    const client = await createClient(`Client ${n()}`);
    const account = await createAccount(`Acct ${n()}`, `/tokens/env-${n()}.token`);
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`env-${n()}`, { clientId: client.id });
    const host = cellHost({ cell: "test", domain: DOMAIN, ingress: "gateway", gateway: null }, product.slug, "integration");
    const key = environmentCredentialKey(client.id, product.id, host);
    const listed = async () => (await gatewayOrders(cell.id)).credentials.some((c) => c.key === key);

    await putEgressEntry(product.id, host, 443, BIND, "Dos drive integration", "x");
    await refreshEnvironmentTokens();
    const record = (await writtenCredentials())[key];
    expect(record).toMatchObject({ product: product.id, environmentHost: host });
    expect(record.session).toBeUndefined();
    expect(await listed()).toBe(true);
    expect((await environmentTokenState(product.id, host))?.error).toBeNull();

    // The entry stays, binding nothing: the record leaves the orders before any sweep.
    await putEgressEntry(product.id, host, 443, { mode: "inspect", upgrades: ["websocket"] }, "Dos read integration", "x");
    expect(await listed()).toBe(false);
    // Removed outright, the same.
    await removeEgressEntry(product.id, host, 443);
    expect(await listed()).toBe(false);

    writes.mockClear();
    await refreshEnvironmentTokens();
    expect(writes).toHaveBeenCalledWith(client.id, [{ path: record.remoteKey, key, data: { value: "" } }]);
    expect((await writtenCredentials())[key]).toBeUndefined();
    expect(await environmentTokenState(product.id, host)).toBeNull();

    // Added again within the hour, it is minted on the next sweep rather than six hours on.
    writes.mockClear();
    await putEgressEntry(product.id, host, 443, BIND, "Dos drive integration", "x");
    await refreshEnvironmentTokens();
    expect(writes).toHaveBeenCalledWith(client.id, [expect.objectContaining({ path: record.remoteKey, key })]);
    expect(await listed()).toBe(true);
  });

  it("keeps a record another product's entry binds on the same host, and every held record no entry binds", async () => {
    const client = await createClient(`Client ${n()}`);
    const a = await createProduct(`a-${n()}`, { clientId: client.id });
    const b = await createProduct(`b-${n()}`, { clientId: client.id });
    const host = `integration-${a.slug}.${DOMAIN}`;
    // b's entry binds the host; a's record has no entry of a's own behind it.
    await putEgressEntry(b.id, host, 443, BIND, "Dos drive integration", "x");
    const own = environmentCredentialKey(client.id, a.id, host);
    await recordWritten(own, { client: client.id, remoteKey: `r-${n()}`, property: "value", product: a.id, environmentHost: host });
    const copyHost = `copy-${a.slug}.${DOMAIN}`;
    const copy = environmentCredentialKey(client.id, a.id, copyHost);
    await recordWritten(copy, { client: client.id, remoteKey: `r-${n()}`, property: "value", product: a.id, environmentHost: copyHost, session: "s1" });
    const stagingHost = `stg-${a.slug}.${DOMAIN}`;
    const staging = environmentCredentialKey(client.id, a.id, stagingHost);
    await recordWritten(staging, { client: client.id, remoteKey: `r-${n()}`, property: "value", product: a.id, environmentHost: stagingHost, replay: "stg" });

    // A proof's lease, a staging cluster's read and Azure's reader each stand by their own rule; no entry binds them.
    const proof = proofCredentialKey(client.id, a.id, "s2", 1);
    await recordWritten(proof, { client: client.id, remoteKey: `r-${n()}`, property: "value", product: a.id, environmentHost: stagingHost, session: "s2", proof: "stg", leasedAt: 1 });
    const cluster = stagingClusterCredentialKey(client.id, a.id, "s3");
    await recordWritten(cluster, { client: client.id, remoteKey: `r-${n()}`, property: "value", product: a.id, environmentHost: `api.${stagingHost}`, session: "s3", stagingCluster: "stg", leasedAt: 1 });
    const reader = azureReaderCredentialKey(client.id, a.id, "s4");
    await recordWritten(reader, { client: client.id, remoteKey: `r-${n()}`, property: "value", product: a.id, environmentHost: "management.azure.com", session: "s4", azureReader: "sub", leasedAt: 1 });
    // The same fields under an environment's own key still mark a held record, never a plain one.
    const heldUnderOwnKey = environmentCredentialKey(client.id, a.id, `held-${a.slug}.${DOMAIN}`);
    await recordWritten(heldUnderOwnKey, { client: client.id, remoteKey: `r-${n()}`, property: "value", product: a.id, environmentHost: `held-${a.slug}.${DOMAIN}`, stagingCluster: "stg", leasedAt: 1 });

    await refreshEnvironmentTokens();
    const written = await writtenCredentials();
    expect(written[own]).toBeUndefined();
    for (const key of [copy, staging, proof, cluster, reader, heldUnderOwnKey]) expect(written[key]).toBeDefined();
    for (const [key, w] of Object.entries(written).filter(([k]) => [copy, staging, proof, cluster, reader, heldUnderOwnKey].includes(k))) expect(isEnvironmentDriver(key, w)).toBe(false);
  });
});
