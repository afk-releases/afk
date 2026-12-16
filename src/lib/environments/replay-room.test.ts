import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { DeliveryChain } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { replayNeedOf, replayPlacesOf } from "./replay-room";
import { REPLAY_SIDECARS } from "./room-resources";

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

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

const JOURNEYS = `base_url: E2E_BASE_URL
copy:
  run: sh e2e/serve.sh "$PORT"
  health: /api/version
  memory: 8g
  cpu: 2500m
journeys:
  SHOP-12:
    test:
      file: e2e/journeys/checkout.spec.ts
      name: a basket checked out
    fast: e2e
    slow: pnpm exec playwright test e2e/journeys/checkout.spec.ts
    surfaces:
      - kind: browser
        name: Desk
`;

const CHECKS = `image: node:24
memory: 3g
cpu: 1000m
setup:
  - pnpm install --frozen-lockfile
checks:
  e2e:
    run: pnpm e2e
    timeout: 15m
    memory: 6g
    cpu: 1250m
`;

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function productWith(checks = CHECKS, journeys = JOURNEYS): Pick<Product, "repos"> {
  const dir = mkdtempSync(path.join(tmpdir(), "replay-room-"));
  dirs.push(dir);
  mkdirSync(path.join(dir, ".afk"));
  writeFileSync(path.join(dir, ".afk/journeys.yaml"), journeys);
  writeFileSync(path.join(dir, ".afk/checks.yaml"), checks);
  return { repos: [{ cloned: true, localPath: dir }] } as unknown as Pick<Product, "repos">;
}

const target = (name: string, place: DeliveryTarget["spec"]["place"]) => ({ name, spec: { place } }) as unknown as DeliveryTarget;
const chain = (steps: { target: string; replayed?: boolean }[]) =>
  ({ spec: { artefact: "app", steps: steps.map((s) => ({ target: s.target, gates: s.replayed ? [{ gate: "journeys-replayed" }] : [] })) } }) as unknown as DeliveryChain;

const STG = target("stg", { installation: "Shop's cluster", rung: "staging", group: "shop", url: "https://stg.shop.test/" });
const PRD = target("prd", { installation: "Shop's cluster", rung: "production", group: "shop" });

const ROUND = { cpuMillis: 1250 + REPLAY_SIDECARS.cpuMillis, memoryBytes: 6 * GiB + REPLAY_SIDECARS.memoryBytes, diskBytes: 0 };
const COPY = { cpuMillis: 2500 + REPLAY_SIDECARS.cpuMillis, memoryBytes: 8 * GiB + REPLAY_SIDECARS.memoryBytes, diskBytes: 0 };

describe("replayPlacesOf", () => {
  it("reads rounds from a staging step whose place names a URL, and copies from a replayed step with no staging before it", () => {
    expect(replayPlacesOf([chain([{ target: "stg" }, { target: "prd", replayed: true }])], [STG, PRD])).toEqual({ rounds: true, copies: false });
    expect(replayPlacesOf([chain([{ target: "prd", replayed: true }])], [PRD])).toEqual({ rounds: false, copies: true });
    expect(replayPlacesOf([chain([{ target: "prd" }])], [PRD])).toEqual({ rounds: false, copies: false });
  });

  it("runs no rounds on a staging place that names no URL", () => {
    const bare = target("stg", { installation: "Shop's cluster", rung: "staging", group: "shop" });
    expect(replayPlacesOf([chain([{ target: "stg" }, { target: "prd", replayed: true }])], [bare, PRD])).toEqual({ rounds: false, copies: false });
  });
});

describe("replayNeedOf", () => {
  it("holds a round's fast check and its sidecars where the replays run on staging, not copy:'s figures", async () => {
    // afk's own figures (AFK-8390): 1.8 CPUs and about 7.1 GiB, where copy: would hold 3.05 CPUs and 9.06 GiB.
    expect(await replayNeedOf(productWith(), { rounds: true, copies: false })).toEqual(ROUND);
  });

  it("holds copy:'s figures where the replays run on copies", async () => {
    expect(await replayNeedOf(productWith(), { rounds: false, copies: true })).toEqual(COPY);
  });

  it("holds the larger of each resource where both run", async () => {
    const big = CHECKS.replace("memory: 6g", "memory: 10g");
    expect(await replayNeedOf(productWith(big), { rounds: true, copies: true })).toEqual({ cpuMillis: COPY.cpuMillis, memoryBytes: 10 * GiB + REPLAY_SIDECARS.memoryBytes, diskBytes: 0 });
  });

  it("holds copy:'s figures for a round's journey marked replay: copy, whose attempt serves a copy (AFK-10901)", async () => {
    expect(await replayNeedOf(productWith(CHECKS, JOURNEYS + "    replay: copy\n"), { rounds: true, copies: false })).toEqual(COPY);
    // Marked and holding more than copy: would, the copy still holds copy:'s figures.
    const big = CHECKS.replace("memory: 6g", "memory: 10g");
    expect(await replayNeedOf(productWith(big, JOURNEYS + "    replay: copy\n"), { rounds: true, copies: false })).toEqual(COPY);
  });

  it("holds nothing where the product's replays run nowhere", async () => {
    expect(await replayNeedOf(productWith(), { rounds: false, copies: false })).toBeNull();
  });

  it("adds the check's services, and holds no less than setup's", async () => {
    const services = CHECKS.replace("    cpu: 1250m\n", "    cpu: 1250m\n    services:\n      db:\n        image: postgres:17\n        memory: 512m\n");
    // The service names no CPU, so it takes the file's 1000m.
    expect(await replayNeedOf(productWith(services), { rounds: true, copies: false })).toEqual({ cpuMillis: ROUND.cpuMillis + 1000, memoryBytes: ROUND.memoryBytes + 512 * MiB, diskBytes: 0 });
    const heavySetup = CHECKS.replace("memory: 3g\ncpu: 1000m", "memory: 16g\ncpu: 4000m");
    expect(await replayNeedOf(productWith(heavySetup), { rounds: true, copies: false })).toEqual({ cpuMillis: 4000, memoryBytes: 16 * GiB, diskBytes: 0 });
  });

  it("holds the fast check's figures for a copy whose copy: names neither cpu: nor memory:", async () => {
    const bare = JOURNEYS.replace("  memory: 8g\n  cpu: 2500m\n", "");
    expect(await replayNeedOf(productWith(CHECKS, bare), { rounds: false, copies: true })).toEqual(ROUND);
  });

  it("holds no copy figure for a product whose journeys name no copy:, since a copy replay can't start without one", async () => {
    const none = JOURNEYS.replace(/copy:\n(  .*\n)+/, "");
    expect(await replayNeedOf(productWith(CHECKS, none), { rounds: false, copies: true })).toBeNull();
  });

  it("counts nothing for a fast check that runs on a Mac", async () => {
    const mac = CHECKS.replace("    run: pnpm e2e\n", "    where: mac\n    mac: { scheme: App, project: ios/App.xcodeproj }\n");
    expect(await replayNeedOf(productWith(mac), { rounds: true, copies: true })).toBeNull();
  });

  it("takes no setup floor for a fast check that runs no setup", async () => {
    const heavySetup = CHECKS.replace("memory: 3g\ncpu: 1000m", "memory: 16g\ncpu: 4000m").replace("    cpu: 1250m\n", "    cpu: 1250m\n    setup: false\n");
    expect(await replayNeedOf(productWith(heavySetup), { rounds: true, copies: false })).toEqual(ROUND);
  });

  it("asks 250m for a fast check whose CPU nothing names", async () => {
    const unnamed = CHECKS.replace("cpu: 1000m\n", "").replace("    cpu: 1250m\n", "");
    expect(await replayNeedOf(productWith(unnamed), { rounds: true, copies: false })).toEqual({ cpuMillis: 250 + REPLAY_SIDECARS.cpuMillis, memoryBytes: ROUND.memoryBytes, diskBytes: 0 });
  });

  it("parks on a held read of the product's files, leaving the thread free, and answers once they land (AFK-14248)", async () => {
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (slow.hold = { entered: resolve, release: new Promise<void>((r) => (release = r)) }));
    let settled = false;
    const reading = replayNeedOf(productWith(), { rounds: true, copies: false }).then((n) => ((settled = true), n));
    await Promise.race([entered, reading]);
    expect(settled).toBe(false);
    expect(await new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled), 0))).toBe(true);
    slow.hold = null;
    release();
    expect(await reading).toEqual(ROUND);
  });
});
