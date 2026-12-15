import { describe, expect, it, vi } from "vitest";

/** A stat and a readFile a test holds, as a cold volume would, each counted; the rest are the real ones. */
const slow = vi.hoisted(() => ({
  hold: null as null | { only?: "stat" | "readFile"; entered: () => void; release: Promise<void> },
  calls: { stat: 0, readFile: 0 },
}));
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const held = async (call: "stat" | "readFile") => {
    const hold = slow.hold;
    if (!hold) return;
    if (hold.only && hold.only !== call) return;
    hold.entered();
    await hold.release;
  };
  const stat = (async (...args: Parameters<typeof real.stat>) => {
    slow.calls.stat++;
    await held("stat");
    return real.stat(...args);
  }) as typeof real.stat;
  const readFile = (async (...args: Parameters<typeof real.readFile>) => {
    slow.calls.readFile++;
    await held("readFile");
    return real.readFile(...args);
  }) as typeof real.readFile;
  return { ...real, default: { ...real, stat, readFile }, stat, readFile };
});

const { mkdirSync, mkdtempSync, writeFileSync, utimesSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const path = await import("node:path");
const { declaredEnvironment } = await import("./declared");

function repoDeclaring(yaml: string) {
  const localPath = mkdtempSync(path.join(tmpdir(), "afk-declared-"));
  mkdirSync(path.join(localPath, ".afk"));
  writeFileSync(path.join(localPath, ".afk/environment.yaml"), yaml);
  return { repos: [{ id: "r1", name: "app", localPath, cloned: true }] } as unknown as Parameters<typeof declaredEnvironment>[0];
}

/** Holds every stat and read until `release` is called; `entered` settles at the first one. */
function holdVolume(only?: "stat" | "readFile") {
  let release!: () => void;
  let inside = 0;
  const entered = new Promise<void>((resolve) => {
    slow.hold = { only, entered: () => (inside++, resolve()), release: new Promise<void>((r) => (release = r)) };
  });
  return { entered, inside: () => inside, release: () => ((slow.hold = null), release()) };
}

const timerFires = (settled: () => boolean) => new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled()), 0));

describe("a slow volume (AFK-14206)", () => {
  it("parks on a held stat and read, leaving the thread free, and answers once they do", async () => {
    const product = repoDeclaring("manifests: deploy/\nby_eye: stg\n");
    const volume = holdVolume();
    let settled = false;
    const reading = declaredEnvironment(product).then((d) => ((settled = true), d));
    await Promise.race([volume.entered, reading]);
    expect(volume.inside()).toBe(1);
    expect(await timerFires(() => settled)).toBe(true);
    volume.release();
    const d = await reading;
    expect(d?.spec?.kind).toBe("cluster");
    expect(d?.spec?.byEye).toBe("stg");
    expect(d?.repo.name).toBe("app");
  });

  it("holds the read itself off the thread too, after a stat that answers", async () => {
    const product = repoDeclaring("manifests: deploy/\n");
    const before = { ...slow.calls };
    const volume = holdVolume("readFile");
    let settled = false;
    const reading = declaredEnvironment(product).then((d) => ((settled = true), d));
    await Promise.race([volume.entered, reading]);
    expect(slow.calls).toEqual({ stat: before.stat + 1, readFile: before.readFile + 1 });
    expect(await timerFires(() => settled)).toBe(true);
    volume.release();
    expect((await reading)?.spec?.kind).toBe("cluster");
  });

  it("shares one stat and one read among concurrent misses on a file, and reads it again only once it changes", async () => {
    const product = repoDeclaring("manifests: deploy/\n");
    const file = path.join(product.repos[0].localPath, ".afk/environment.yaml");
    const before = { ...slow.calls };
    const volume = holdVolume();
    const three = [declaredEnvironment(product), declaredEnvironment(product), declaredEnvironment(product)];
    await volume.entered;
    volume.release();
    for (const d of await Promise.all(three)) expect(d?.spec?.kind).toBe("cluster");
    expect(slow.calls).toEqual({ stat: before.stat + 1, readFile: before.readFile + 1 });

    expect((await declaredEnvironment(product))?.spec?.kind).toBe("cluster");
    expect(slow.calls).toEqual({ stat: before.stat + 2, readFile: before.readFile + 1 });

    writeFileSync(file, "manifests: deploy/\nby_eye: stg\n");
    utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect((await declaredEnvironment(product))?.spec?.byEye).toBe("stg");
    expect(slow.calls).toEqual({ stat: before.stat + 3, readFile: before.readFile + 2 });
  });

  it("is null where no cloned repo carries the file, and says why one can't be parsed", async () => {
    const bare = { repos: [{ id: "r1", name: "app", localPath: mkdtempSync(path.join(tmpdir(), "afk-declared-")), cloned: true }] } as unknown as Parameters<typeof declaredEnvironment>[0];
    expect(await declaredEnvironment(bare)).toBeNull();
    const broken = repoDeclaring("manifests: [\n");
    const d = await declaredEnvironment(broken);
    expect(d?.spec).toBeNull();
    expect(d?.error).toBeTruthy();
  });
});
