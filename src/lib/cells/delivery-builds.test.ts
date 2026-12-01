import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A delivery's build on a hub, the hub's side (AFK-1195): what it asks of
 * the client's cell, with each image's args filled for the target and its
 * `previous` the target's own, and what it makes of the answer.
 */

const asked: { cellId: string; action: string; args: Record<string, any> }[] = [];
let answer: Record<string, unknown> = {};
vi.mock("./ask", () => ({
  askCell: async (cellId: string, task: { action: string; args: Record<string, any> }) => {
    asked.push({ cellId, ...task });
    return answer;
  },
}));
const offered: string[] = [];
vi.mock("./checks", () => ({
  offerTree: (cellId: string, _gitDir: string, sha: string) => {
    offered.push(`${cellId}:${sha}`);
    return "token-1";
  },
  withdrawTree: (t: string) => offered.push(`withdrawn:${t}`),
}));
vi.mock("../store/bound/cells", () => ({
  getCell: async () => ({ name: "Fixture cell" }),
}));
vi.mock("../store/bound/clients", () => ({
  getClient: async (id: string) => (id === "c1" ? { id: "c1", name: "Fixture client", cellId: "cell-1" } : { id, name: "Cell-less", cellId: null }),
}));

const { buildForDeliveryInCell, deliveryKeyOf } = await import("./delivery-builds");
const { parseEnvironmentSpec } = await import("../environments/spec");

const sha = "0123456789abcdef0123456789abcdef01234567";
const d = (clientId = "c1") => ({
  product: { id: "p", slug: "fixture", name: "Fixture", clientId } as never,
  target: "stg",
  platform: "linux/amd64" as const,
  repo: { name: "fixture" } as never,
  gitDir: "/nowhere",
  sha,
  spec: parseEnvironmentSpec("images:\n  web:\n    args: { ENV: \"${env}\" }\n    contexts: { previous: previous }\n  api: {}\nmanifests: deploy/\n") as never,
  fill: { sha, env: "stg" },
  previous: (image: string) => (image === "web" ? `zot.fixture.x/products/fixture/delivery-stg/web@sha256:${"a".repeat(64)}` : null),
  log: () => {},
});

beforeEach(() => {
  asked.length = 0;
  offered.length = 0;
});

describe("a delivery's build on a hub", () => {
  it("asks the client's cell to build each image for the target, filled for it, with its own previous, then withdraws the tree", async () => {
    const digest = `sha256:${"b".repeat(64)}`;
    answer = {
      images: {
        web: { ref: `zot.fixture.x/products/fixture/delivery-stg/web@${digest}`, repository: "zot.fixture.x/products/fixture/delivery-stg/web", digest },
        api: { ref: `zot.fixture.x/products/fixture/delivery-stg/api@${digest}`, repository: "zot.fixture.x/products/fixture/delivery-stg/api", digest },
      },
      native: "linux/arm64",
      emulated: true,
      output: "built",
    };
    const r = await buildForDeliveryInCell(d());
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ cellId: "cell-1", action: "delivery-build" });
    expect(asked[0].args).toMatchObject({ clientId: "c1", product: "fixture", target: "stg", sha, tree: "token-1", platform: "linux/amd64" });
    expect(asked[0].args.images[0]).toMatchObject({ name: "web", args: { ENV: "stg" }, previous: { previous: `sha256:${"a".repeat(64)}` } });
    expect(asked[0].args.images[1].previous).toBeUndefined();
    expect(r).toMatchObject({ cell: "Fixture cell", native: "linux/arm64", emulated: true });
    expect(r.images.web.digest).toBe(digest);
    expect(offered).toEqual([`cell-1:${sha}`, "withdrawn:token-1"]);
  });

  it("refuses an answer missing an image, and a client no cell serves", async () => {
    answer = { images: {}, native: "linux/amd64", emulated: false, output: "" };
    await expect(buildForDeliveryInCell(d())).rejects.toThrow(/named no digest for web/);
    expect(offered.at(-1)).toBe("withdrawn:token-1");
    await expect(buildForDeliveryInCell(d("c2"))).rejects.toThrow(/served by no cell/);
  });
});

describe("a hub delivery build's secrets (AFK-1168)", () => {
  it("names each secret's OpenBao key and field to the cell, never its value, and refuses another client's", async () => {
    const digest = `sha256:${"b".repeat(64)}`;
    answer = { images: { web: { ref: `x/web@${digest}`, repository: "x/web", digest }, api: { ref: `x/api@${digest}`, repository: "x/api", digest } }, native: "linux/amd64", emulated: false, output: "" };
    await buildForDeliveryInCell({ ...d(), secrets: (image: string) => (image === "web" ? [{ id: "bundle_signing_key", ref: "openbao:delivery/afk/clients/c1/signing", field: "value" }] : []) });
    expect(asked[0].args.images[0].secrets).toEqual([{ id: "bundle_signing_key", key: "afk/clients/c1/signing", property: "value" }]);
    expect(asked[0].args.images[1].secrets).toBeUndefined();
    expect(() => deliveryKeyOf("openbao:delivery/afk/clients/c2/signing", "c1")).toThrow(/this client's delivery secrets/);
    expect(() => deliveryKeyOf("/tmp/signing.json", "c1")).toThrow(/this client's delivery secrets/);
  });
});
