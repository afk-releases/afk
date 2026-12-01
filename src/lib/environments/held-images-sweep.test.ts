import { describe, expect, it } from "vitest";
import { heldDigestTag } from "../cells/release";
import type { EnvHoldArgs, EnvHoldResult } from "../cells/types";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";
import { HELD_IMAGES_MEMO_MS, heldEnvImages, holdEnvironmentImages, type HeldImagesMemo, type HeldImagesReach } from "./held-images-sweep";
import { runsItsImages, TAKEN_DOWN } from "./taken-down";

// The hub's side of holding an environment's own images in its cell's Zot (AFK-10882).
const ZOT = "zot.afk-cell-fixture.svc";
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const env = (name: string, c: string) => `${ZOT}/products/fixture/env-${name}@${digest(c)}`;
const product = { id: "p1", slug: "fixture", clientId: "c1" } as Product;
const row = (state: ProductEnvironment["state"], images: Record<string, string>, output: string | null = null) => ({ name: "do-copy-1", state, images, output }) as unknown as ProductEnvironment;

function world(rows: ProductEnvironment[], answer: (args: EnvHoldArgs) => EnvHoldResult | Error = () => ({ kept: 0, gone: [], elsewhere: [], failed: [], untagged: 0 })) {
  const asked: { cellId: string; args: EnvHoldArgs }[] = [];
  const reach: HeldImagesReach = {
    products: async () => [product],
    rows: async () => rows,
    cellOf: async () => "cell-1",
    ask: async (cellId, args) => {
      asked.push({ cellId, args });
      const a = answer(args);
      if (a instanceof Error) throw a;
      return a;
    },
  };
  const memo: HeldImagesMemo = { asked: new Map(), refused: new Set() };
  return { reach, asked, memo };
}

describe("which rows still run their images (AFK-10747, AFK-10882)", () => {
  it("deploying, deployed, interrupted and failed hold them; stopped and taken down don't", () => {
    expect(runsItsImages(row("deploying", {}))).toBe(true);
    expect(runsItsImages(row("deployed", {}))).toBe(true);
    expect(runsItsImages(row("interrupted", {}))).toBe(true);
    // A failed redeploy leaves the pods it replaced running.
    expect(runsItsImages(row("failed", {}, "✗ the build failed"))).toBe(true);
    expect(runsItsImages(row("failed", {}, `${TAKEN_DOWN}pod x sat in ImagePullBackOff`))).toBe(false);
    expect(runsItsImages(row("stopped", {}))).toBe(false);
  });
});

describe("an environment's own images held in its cell's Zot (AFK-10882)", () => {
  it("names each env- image a running row names, by the tag of its digest, and nothing a release, a stopped row or another repository holds", () => {
    const images = heldEnvImages([
      row("deployed", { hub: env("hub", "a"), runner: `${ZOT}/release/runner@${digest("b")}`, web: `${ZOT}/products/fixture/check-web@${digest("c")}` }),
      row("failed", { hub: env("hub", "d") }),
      row("stopped", { hub: env("hub", "e") }),
      row("deploying", { hub: env("hub", "a") }),
    ]);
    expect(images).toEqual([
      { ref: env("hub", "a"), tag: heldDigestTag(digest("a")) },
      { ref: env("hub", "d"), tag: heldDigestTag(digest("d")) },
    ]);
    expect(images[0].tag).toBe(`_held-${"a".repeat(12)}`);
  });

  it("names each env- image a running row's deploys asked its cell to install, which a failed or superseded redeploy may leave running (AFK-11168)", () => {
    const asked = (images: Record<string, string>) => ({ deploy: "d1", sha: "s1", release: null, images });
    const images = heldEnvImages([
      { ...row("failed", { hub: env("hub", "a") }, "✗ rollout status timed out"), installs: [asked({ hub: env("hub", "a") }), asked({ hub: env("hub", "b") })] },
      { ...row("stopped", {}), installs: [asked({ hub: env("hub", "c") })] },
    ]);
    expect(images.map((i) => i.ref)).toEqual([env("hub", "a"), env("hub", "b")]);
  });

  it("asks the cell serving the product's client with the whole set, once while it stands, and again once it changes or an hour has passed", async () => {
    const rows = [row("deployed", { hub: env("hub", "a") })];
    const { reach, asked, memo } = world(rows);
    await holdEnvironmentImages(0, reach, memo);
    expect(asked).toEqual([{ cellId: "cell-1", args: { clientId: "c1", product: "fixture", images: [{ ref: env("hub", "a"), tag: heldDigestTag(digest("a")) }] } }]);
    await holdEnvironmentImages(10 * 60_000, reach, memo);
    expect(asked.length).toBe(1);
    // The environment moves to another image: the new set, which takes the old tag off.
    rows[0] = row("deployed", { hub: env("hub", "b") });
    await holdEnvironmentImages(20 * 60_000, reach, memo);
    expect(asked.at(-1)!.args.images.map((i) => i.ref)).toEqual([env("hub", "b")]);
    // Torn down: an empty set, so the agent takes every tag off.
    rows.length = 0;
    await holdEnvironmentImages(30 * 60_000, reach, memo);
    expect(asked.at(-1)!.args.images).toEqual([]);
    await holdEnvironmentImages(40 * 60_000, reach, memo);
    expect(asked.length).toBe(3);
    await holdEnvironmentImages(30 * 60_000 + HELD_IMAGES_MEMO_MS, reach, memo);
    expect(asked.length).toBe(4);
  });

  it("asks again next tick after a timeout, an error or a tag it couldn't write, and records nothing", async () => {
    const rows = [row("deployed", { hub: env("hub", "a") })];
    for (const answer of [new Error("the cell did not finish the env-hold in 2 min"), { kept: 0, gone: [], elsewhere: [], failed: [`${env("hub", "a")}: tagging it answered 500`], untagged: 0 }]) {
      const { reach, asked, memo } = world(rows, () => answer);
      const lines = await holdEnvironmentImages(0, reach, memo);
      expect(lines[0]).toMatch(/^✗ |: ✗ not held: /);
      await holdEnvironmentImages(60_000, reach, memo);
      expect(asked.length).toBe(2);
      expect(memo.asked.size).toBe(0);
    }
  });

  it("names a refusal by an agent that predates env-hold once per cell, keeps asking, and keeps today's retention", async () => {
    const { reach, asked, memo } = world([row("deployed", { hub: env("hub", "a") })], () => new Error("the cell said it could not: no such task: env-hold"));
    const first = await holdEnvironmentImages(0, reach, memo);
    expect(first).toEqual([
      "✗ fixture: held none of its environments' images, since its cell's agent predates env-hold (the cell said it could not: no such task: env-hold), so Zot's retention takes an image ten newer builds of its repository pass, as before",
    ]);
    expect(await holdEnvironmentImages(10 * 60_000, reach, memo)).toEqual([]);
    expect(asked.length).toBe(2);
  });

  it("names an image gone from its cell's Zot, and one on another cell's host", async () => {
    const { reach, memo } = world([row("deployed", { hub: env("hub", "a") })], (args) => ({ kept: 0, gone: [args.images[0].ref], elsewhere: ["zot.other/products/fixture/env-web@x"], failed: [], untagged: 1 }));
    const [line] = await holdEnvironmentImages(0, reach, memo);
    expect(line).toBe(
      `fixture: held 0 of its environments' images in its cell's Zot, and took 1 _held- tags off images none runs; ✗ ${env("hub", "a")} is gone from its cell's Zot, so its environment can't pull it on a node that hasn't already; 1 named on another cell's host, which no longer serves it, left as they are`,
    );
  });

  it("asks nothing for a product whose client no cell serves", async () => {
    const { reach, asked, memo } = world([row("deployed", { hub: env("hub", "a") })]);
    reach.cellOf = async () => null;
    await holdEnvironmentImages(0, reach, memo);
    expect(asked).toEqual([]);
  });
});
