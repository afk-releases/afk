import { describe, expect, it } from "vitest";
import { claimSoakEvent, endSoakEvent, soakEventsOf, soakEventsOfCommit } from "./bound/soak-events";

describe("a load run's report of the place's release proof (AFK-5519)", () => {
  it("keeps the proof's state and todo a passed run reported, and none where it reported none", async () => {
    const productId = `p-${Math.random()}`;
    const one = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 1 }))!;
    const two = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 2 }))!;
    await endSoakEvent(one.id, { state: "passed", load: 2, memoryMib: 300, crashes: 0, stalls: 0, proof: { state: "passed", todo: "PRF-3", cause: null } });
    await endSoakEvent(two.id, { state: "passed", load: 2, memoryMib: 300, crashes: 0, stalls: 0 });
    const [a, b] = await soakEventsOf(productId, "stg", "v1");
    expect(a.proof).toEqual({ state: "passed", todo: "PRF-3", cause: null });
    expect(b.proof).toBeNull();
  });

  it("keeps a proof that couldn't run, with no todo", async () => {
    const productId = `p-${Math.random()}`;
    const e = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 1 }))!;
    await endSoakEvent(e.id, { state: "passed", load: 0, proof: { state: "unrun", todo: null, cause: null } });
    expect((await soakEventsOf(productId, "stg", "v1"))[0].proof).toEqual({ state: "unrun", todo: null, cause: null });
  });

  it("keeps why a proof couldn't run, where the run said (AFK-10322)", async () => {
    const productId = `p-${Math.random()}`;
    const one = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 1 }))!;
    const two = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 2 }))!;
    await endSoakEvent(one.id, { state: "passed", load: 0, proof: { state: "unrun", todo: "PRF-4", cause: "cap" } });
    await endSoakEvent(two.id, { state: "passed", load: 0, proof: { state: "unrun", todo: null, cause: "spent" } });
    const [a, b] = await soakEventsOf(productId, "stg", "v1");
    expect(a.proof).toEqual({ state: "unrun", todo: "PRF-4", cause: "cap" });
    expect(b.proof).toEqual({ state: "unrun", todo: null, cause: "spent" });
  });
});

describe("a load run's report of what the place holds (AFK-13490)", () => {
  it("keeps the live heap, external and native memory a passed run reported, and none where it reported none", async () => {
    const productId = `p-${Math.random()}`;
    const one = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 1 }))!;
    const two = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 2 }))!;
    await endSoakEvent(one.id, { state: "passed", load: 2, memoryMib: 781, heapMib: 153, nativeMib: 386, externalMib: 12, crashes: 0, stalls: 0 });
    await endSoakEvent(two.id, { state: "passed", load: 2, memoryMib: 607, crashes: 0, stalls: 0 });
    const [a, b] = await soakEventsOf(productId, "stg", "v1");
    expect([a.memoryMib, a.heapMib, a.nativeMib, a.externalMib]).toEqual([781, 153, 386, 12]);
    expect([b.memoryMib, b.heapMib, b.nativeMib, b.externalMib]).toEqual([607, null, null, null]);
  });
});

describe("a load run's report of the place's run of afk's setup (AFK-14021)", () => {
  it("keeps it as reported, its why and tail whole, and none where the run printed none", async () => {
    const productId = `p-${Math.random()}`;
    const one = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 1 }))!;
    const two = (await claimSoakEvent({ productId, target: "stg", version: "v1", kind: "load", round: 2 }))!;
    const setup = { state: "failed" as const, pods: ["staged", "fetched", "linked"], cause: null, why: "setup failed through the kept copy linked from its image", tail: " EROFS  EROFS: read-only file system\n    at async linkBin" };
    await endSoakEvent(one.id, { state: "passed", load: 2, setup });
    await endSoakEvent(two.id, { state: "passed", load: 2 });
    expect((await soakEventsOf(productId, "stg", "v1")).map((e) => e.setup)).toEqual([setup, null]);
  });
});

describe("a version's events read by its commit, whole or abbreviated (AFK-12718)", () => {
  const whole = "0f4f22a1b2c3d4e5f60718293a4b5c6d7e8f9012";

  it("matches a 12-character version to the whole commit, and the whole to an abbreviation, as sameCommit does", async () => {
    const productId = `p-${Math.random()}`;
    const e = (await claimSoakEvent({ productId, target: "stg", version: whole.slice(0, 12), kind: "load", round: 1 }))!;
    await endSoakEvent(e.id, { state: "passed", load: 2, build: { state: "passed", limitBytes: 2 ** 30, peakMib: 95 } });
    expect((await soakEventsOfCommit(productId, "stg", whole)).map((x) => x.build)).toEqual([{ state: "passed", limitBytes: 2 ** 30, peakMib: 95 }]);
    expect(await soakEventsOfCommit(productId, "stg", whole.slice(0, 7))).toHaveLength(1);
    expect(await soakEventsOfCommit(productId, "stg-other", whole)).toEqual([]);
  });

  it("matches no other commit, nor a prefix shorter than 7 characters", async () => {
    const productId = `p-${Math.random()}`;
    await claimSoakEvent({ productId, target: "stg", version: whole, kind: "load", round: 1 });
    await claimSoakEvent({ productId, target: "stg", version: "0f4f22b", kind: "load", round: 1 });
    expect(await soakEventsOfCommit(productId, "stg", "0f4f22")).toEqual([]);
    expect((await soakEventsOfCommit(productId, "stg", "0f4f22b")).map((x) => x.version)).toEqual(["0f4f22b"]);
  });
});
