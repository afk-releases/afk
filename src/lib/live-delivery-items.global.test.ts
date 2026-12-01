import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The live Delivery items are one set per process (AFK-7403, Verification
 * standard 2.15). Next loads `live-delivery-items.ts` once per bundle: the
 * harness tool route's, where a session's confirming call opens an item, and
 * Install now's, whose press drops it, and `holds()` reads it from others.
 * Loading it twice under `vi.resetModules` makes two such copies; an item
 * opened through one is seen, and dropped, through the other. Its own file,
 * because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const tool = await import("./live-delivery-items");
  vi.resetModules();
  const press = await import("./live-delivery-items");
  expect(press.liveItemOn).not.toBe(tool.liveItemOn);
  return { tool, press };
}

describe("the live Delivery items, across bundles", () => {
  it("shows an item opened through one copy to the other, which drops it", async () => {
    const { tool, press } = await twoCopies();
    const item = { stop: new AbortController(), done: Promise.resolve() };
    const close = tool.openLiveItem("delivery-1", item);
    expect(press.liveItemOn("delivery-1")).toBe(item);
    press.dropLiveItems("delivery-1");
    expect(item.stop.signal.aborted).toBe(true);
    close();
    expect(press.liveItemOn("delivery-1")).toBeNull();
  });
});
