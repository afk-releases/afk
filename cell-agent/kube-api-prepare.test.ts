import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PREPARED_ENV, startKubeApi, UNPREPARED_ENV } from "./kube-api.fixture.ts";
import setup from "./kube-api-prepare.fixture.ts";

const KEYS = ["AFK_KUBE_API", PREPARED_ENV, UNPREPARED_ENV] as const;
const before = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (before[k] === undefined) delete process.env[k];
    else process.env[k] = before[k];
  }
});

describe("the kube project's prepare where it can't start a server (AFK-13947)", () => {
  it("names why for each file's start rather than aborting the run, where AFK_KUBE_API names no directory", async () => {
    delete process.env.AFK_KUBE_API;
    delete process.env[PREPARED_ENV];
    const teardown = await setup();
    expect(process.env[PREPARED_ENV]).toBeUndefined();
    expect(process.env[UNPREPARED_ENV]).toMatch(/AFK_KUBE_API names no directory/);
    await expect(startKubeApi()).rejects.toThrow(/prepared no server: AFK_KUBE_API names no directory/);
    teardown();
  });

  it("names the missing binary, and its teardown leaves nothing of the prepare behind", async () => {
    const empty = mkdtempSync(path.join(tmpdir(), "kube-api-empty-"));
    process.env.AFK_KUBE_API = empty;
    const made = () => readdirSync(tmpdir()).filter((n) => n.startsWith("kube-api-prepared-"));
    const ahead = made();
    const teardown = await setup();
    expect(process.env[UNPREPARED_ENV]).toContain(`${path.join(empty, process.arch === "arm64" ? "arm64" : "amd64", "etcd")} is missing`);
    await expect(startKubeApi()).rejects.toThrow(/is missing: scripts\/kube-api.sh/);
    teardown();
    expect(made().filter((n) => !ahead.includes(n))).toEqual([]);
    rmSync(empty, { recursive: true });
  });
});
