import { describe, expect, it, vi } from "vitest";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";

/** A mkdir, mkdtemp, rename, writeFile and readFile a test holds or fails, as a cold volume would; the rest are the real ones. */
const slow = vi.hoisted(() => ({
  hold: null as null | { entered: () => void; release: Promise<void> },
  fail: null as null | string,
}));
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const held = async () => {
    const hold = slow.hold;
    if (!hold) return;
    hold.entered();
    await hold.release;
  };
  const wrap = <F extends (...args: never[]) => Promise<unknown>>(name: string, f: F) =>
    (async (...args: Parameters<F>) => {
      await held();
      if (slow.fail === name) throw Object.assign(new Error(`EIO: ${name} failed`), { code: "EIO" });
      return f(...args);
    }) as unknown as F;
  const mkdir = wrap("mkdir", real.mkdir);
  const mkdtemp = wrap("mkdtemp", real.mkdtemp);
  const writeFile = wrap("writeFile", real.writeFile);
  const readFile = wrap("readFile", real.readFile);
  const rename = wrap("rename", real.rename);
  const over = { mkdir, mkdtemp, rename, writeFile, readFile };
  return { ...real, default: { ...real, ...over }, ...over };
});
// A root of this file's own: the takeover below moves deliveries/ aside, which would cut short another file's checkout in the shared one.
const root = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  return p.join(fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-context-")), "images");
});
vi.mock("../repo-path", async (actual) => ({ ...(await actual<typeof import("../repo-path")>()), IMAGES_ROOT: root }));
/** How many times the takeover has read which deliveries were running. */
const read = vi.hoisted(() => ({ running: 0 }));
vi.mock("../store/bound/deliveries", async (actual) => ({
  ...(await actual<typeof import("../store/bound/deliveries")>()),
  lastDelivered: async () => null,
  runningDeliveries: async () => (read.running++, []),
}));
vi.mock("./chain", async (actual) => ({ ...(await actual<typeof import("./chain")>()), chainOf: async () => null }));

const { existsSync } = await import("node:fs");
const { mkdir } = await import("node:fs/promises");
const path = (await import("node:path")).default;
const { contextFor, endContext } = await import("./context");
const { deliveryBuildArg } = await import("./secrets");
const { deliveriesInFlight } = await import("./deliver");

/** Holds every call until `release` is called; `entered` settles at the first one. */
function holdVolume() {
  let release!: () => void;
  let inside = 0;
  const entered = new Promise<void>((resolve) => {
    slow.hold = { entered: () => (inside++, resolve()), release: new Promise<void>((r) => (release = r)) };
  });
  return { entered, inside: () => inside, release: () => ((slow.hold = null), release()) };
}

const timerFires = (settled: () => boolean) => new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled()), 0));

describe("a delivery's work dir on a slow volume (AFK-14254)", () => {
  it("parks on a held mkdir and mkdtemp, leaving the thread free, and opens the call's own directory once they answer", async () => {
    const product = { id: "product-1", slug: "slow-volume" } as Product;
    const target = { name: "stg" } as DeliveryTarget;
    const volume = holdVolume();
    let settled = false;
    const opening = contextFor(product, target, "abc1234", []).then((c) => ((settled = true), c));
    await Promise.race([volume.entered, opening]);
    expect(volume.inside()).toBe(1);
    expect(await timerFires(() => settled)).toBe(true);
    volume.release();
    const ctx = await opening;
    try {
      expect(ctx.work).toMatch(/slow-volume\/stg\/call-/);
      expect(existsSync(ctx.work)).toBe(true);
    } finally {
      await endContext(ctx);
    }
  });
});

describe("the build secrets' key on a slow volume (AFK-14254)", () => {
  it("is read off the thread, and a read that fails is read again by the next delivery rather than kept", async () => {
    const secrets = { token: { ref: "openbao:delivery/x/token", value: "s3cret" } };
    slow.fail = "readFile";
    await expect(deliveryBuildArg("stg", secrets)).rejects.toThrow(/EIO: readFile failed/);
    slow.fail = null;

    const volume = holdVolume();
    let settled = false;
    const arg = deliveryBuildArg("stg", secrets).then((a) => ((settled = true), a));
    await Promise.race([volume.entered, arg]);
    expect(volume.inside()).toBe(1);
    expect(await timerFires(() => settled)).toBe(true);
    volume.release();
    const first = await arg;
    expect(first).toMatch(/^stg:[0-9a-f]{32}$/);
    expect(await deliveryBuildArg("stg", secrets)).toBe(first);
    expect(await deliveryBuildArg("stg", { token: { ...secrets.token, value: "rotated" } })).not.toBe(first);
  });
});

describe("the leader's takeover on a slow volume (AFK-14254)", () => {
  it("resumes no delivery, so makes no work dir, until the rename of what earlier deliveries left has answered", async () => {
    await mkdir(path.join(root, "deliveries", "slow-volume", "stg", "call-old"), { recursive: true });
    const volume = holdVolume();
    let settled = false;
    const takeover = deliveriesInFlight.takeOver().then((r) => ((settled = true), r));
    await Promise.race([volume.entered, takeover]);
    expect(await timerFires(() => settled)).toBe(true);
    // Only the rename is in: nothing has read the running deliveries, so nothing has reached mkdir or mkdtemp.
    expect(volume.inside()).toBe(1);
    expect(read.running).toBe(0);
    volume.release();
    expect(await takeover).toEqual({ resumed: 0, lost: 0 });
    expect(read.running).toBe(1);
    expect(existsSync(path.join(root, "deliveries", "slow-volume", "stg", "call-old"))).toBe(false);
  });
});
