import { describe, expect, it, vi } from "vitest";

/** A readFile a test holds, as a cold volume would; the rest are the real ones. */
const slow = vi.hoisted(() => ({ hold: null as null | { entered: () => void; release: Promise<void> } }));
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof real.readFile>) => {
    const hold = slow.hold;
    if (hold) {
      hold.entered();
      await hold.release;
    }
    return real.readFile(...args);
  }) as typeof real.readFile;
  return { ...real, default: { ...real, readFile }, readFile };
});

const { readFileSync } = await import("node:fs");
const path = await import("node:path");
const { CELLS_ROOT } = await import("../repo-path");
const { cellsJwtPublicKey, loadCellsJwtKey } = await import("./openbao-jwt");

describe("the cells' OpenBao key at boot (AFK-14248)", () => {
  it("makes and reads its key off the thread, then answers from what it kept", async () => {
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (slow.hold = { entered: resolve, release: new Promise<void>((r) => (release = r)) }));
    let settled = false;
    const loading = loadCellsJwtKey().then(() => (settled = true));
    await Promise.race([entered, loading]);
    expect(settled).toBe(false);
    expect(await new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled), 0))).toBe(true);
    slow.hold = null;
    release();
    await loading;
    expect(cellsJwtPublicKey()).toBe(readFileSync(path.join(CELLS_ROOT, "openbao-jwt.pub.pem"), "utf8"));
  });
});
