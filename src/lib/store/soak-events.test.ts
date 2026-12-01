import { describe, expect, it } from "vitest";
import { claimSoakEvent, endSoakEvent, soakEventsOf } from "./bound/soak-events";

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
