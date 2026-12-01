import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PACK_BYTES, packBytes, packManifest } from "../src/lib/delivery/delivery-job.ts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";

// What a delivery Job's pack counts against what a real kube-apiserver
// admits (AFK-8641): a ConfigMap whose binaryData decodes to PACK_BYTES is
// created, and one past the 1 MiB that ValidateConfigMap allows is refused,
// so the margin pack keeps is under the server's own bound.

let api: KubeApi;
beforeAll(async () => {
  api = await startKubeApi();
}, 120_000);
afterAll(async () => {
  await api?.stop();
});

const AT = "/api/v1/namespaces/default/configmaps";
const MIB = 1024 * 1024;

describe("a delivery Job's pack in a ConfigMap", () => {
  it("is admitted at PACK_BYTES decoded", async () => {
    const binaryData = { "repo.tgz": randomBytes(PACK_BYTES - 4096).toString("base64"), "deploy.tgz": randomBytes(4096).toString("base64") };
    expect(packBytes({}, binaryData)).toBe(PACK_BYTES);
    const made = await api.kube.create(AT, packManifest("pack-at-limit", "default", { "afk.dev/fixture": "pack" }, binaryData));
    expect(made.metadata.name).toBe("pack-at-limit");
    const read = await api.kube.get(`${AT}/pack-at-limit`);
    expect(Buffer.from(read!.binaryData["repo.tgz"], "base64").length).toBe(PACK_BYTES - 4096);
  });

  it("is refused past 1 MiB decoded", async () => {
    const binaryData = { "repo.tgz": randomBytes(MIB + 1).toString("base64") };
    await expect(api.kube.create(AT, packManifest("pack-past-mib", "default", {}, binaryData))).rejects.toThrow(/: 422 .*more than 1048576 bytes$/);
    expect(await api.kube.get(`${AT}/pack-past-mib`)).toBeNull();
  });
});
