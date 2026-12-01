import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";

// A resource listed the moment its CRD is established, against a real
// kube-apiserver (AFK-8158): the API server builds its storage and watch
// cache on that first request and answers 429 with a Retry-After until it is
// ready, which the agent's client waits out rather than throwing. A list
// may meet a 404 first, while the server's discovery lags the CRD, and only
// that is polled past here; a 429 reaching the case fails it.

let api: KubeApi;
beforeAll(async () => {
  api = await startKubeApi();
}, 120_000);
afterAll(async () => {
  await api?.stop();
});

const CRDS = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions";
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("a CRD's resource listed at once", () => {
  it("answers once its storage is ready, without the caller waiting on a 429", async () => {
    await api.kube.create(CRDS, {
      apiVersion: "apiextensions.k8s.io/v1",
      kind: "CustomResourceDefinition",
      metadata: { name: "widgets.fixture.example.test" },
      spec: {
        group: "fixture.example.test",
        scope: "Namespaced",
        names: { plural: "widgets", singular: "widget", kind: "Widget" },
        versions: [{ name: "v1", served: true, storage: true, schema: { openAPIV3Schema: { type: "object", "x-kubernetes-preserve-unknown-fields": true } } }],
      },
    });
    for (const until = Date.now() + 60_000; ; await sleep(100)) {
      const read = await api.kube.get(`${CRDS}/widgets.fixture.example.test`);
      if (read?.status?.conditions?.some((c: any) => c.type === "Established" && c.status === "True")) break;
      if (Date.now() > until) throw new Error("the CRD wasn't established in 60 s");
    }
    const from = Date.now();
    let notFound = 0;
    let items: Record<string, any>[] | null = null;
    while (!items) {
      items = await api.kube.list("/apis/fixture.example.test/v1/widgets").catch((e: Error) => {
        if (!/: 404\b/.test(e.message) || Date.now() - from > 60_000) throw e;
        notFound++;
        return null;
      });
      if (!items) await sleep(100);
    }
    console.log(`list-at-once: listed after ${notFound} of 404 (${((Date.now() - from) / 1000).toFixed(1)} s)`);
    expect(items).toEqual([]);
  });
});
