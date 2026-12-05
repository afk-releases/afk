import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Releases' kept readings are one per process (AFK-1672, Verification
 * standard 2.15). Next loads `releases-kept.ts` once per bundle: Releases'
 * route's, the product detail's, Override's and the clocks'. Loading it twice
 * under `vi.resetModules` makes two such copies; both read one map of
 * readings, one map of slots and one record of the keys let go (AFK-13204),
 * so what one keeps the other serves, and a key one lets go the other names
 * as let go. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const route = await import("./releases-kept");
  vi.resetModules();
  const clock = await import("./releases-kept");
  expect(clock.keep).not.toBe(route.keep);
  route.forgetKept();
  return { route, clock };
}

describe("Releases' kept readings, across bundles", () => {
  it("are kept once, whichever copy reads them", async () => {
    const { route, clock } = await twoCopies();
    let n = 0;
    const spec = { key: "releases:p1", ttlMs: 60_000, read: async () => ++n };
    expect((await route.keep(spec))!.value).toBe(1);
    expect(await clock.keep(spec)).toMatchObject({ value: 1, refreshing: false });
    expect(clock.keptReads("releases:p1")).toBe(1);
  });

  it("name a key one copy's slot let go as replaced to the other (AFK-13204)", async () => {
    const { route, clock } = await twoCopies();
    const { withRequestNote } = await import("./request-note");
    const path = (takes: string) => ({ key: `release-path:p1:${takes}`, slot: "release-path:p1", ttlMs: 60_000, read: async () => takes });
    await route.keep(path("a"));
    await route.keep(path("b"));
    const note: import("./request-note").RequestNote = { statements: 0, bytes: null };
    await withRequestNote(note, () => clock.keep(path("a")));
    expect([...(note.keeps?.values() ?? [])].map((k) => `${k.kind} ${k.why}`)).toEqual(["release-path replaced"]);
  });
});
