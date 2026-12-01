import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";
import { NAMESPACE, readOf, SANDBOX_CASES, sandboxPath } from "./sandbox-cases.fixture.ts";

// The cell agent's writes to a Sandbox, through its own client, against a
// real kube-apiserver at the cells' version with agent-sandbox's CRDs
// (AFK-7448, Verification standard 5.3). The `kube` check runs it, after
// scripts/kube-api.sh has fetched what it starts; where that is missing or
// the server doesn't start, beforeAll throws and every case fails.

let api: KubeApi;
beforeAll(async () => {
  api = await startKubeApi();
  await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: NAMESPACE } });
}, 120_000);
afterAll(async () => {
  await api?.stop();
});

describe("a Sandbox on a real API server", () => {
  it.each(SANDBOX_CASES.map((c) => [c.title, c] as const))("%s", async (_title, c) => {
    const name = await c.run(api.kube);
    expect(readOf(await api.kube.get(sandboxPath(name)))).toEqual(c.expected);
  });
});
