import { describe, expect, it, vi } from "vitest";

/** A writeFile and an rm a test holds, as a cold volume would; the rest are the real ones. */
const slow = vi.hoisted(() => {
  // A secrets directory of this file's own, where gitAsApp writes its config.
  process.env.AFK_SECRETS_DIR = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "afk-gaa-secrets-"));
  return { hold: null as null | { only: "writeFile" | "rm"; entered: () => void; release: Promise<void> } };
});
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const held = async (call: "writeFile" | "rm") => {
    const hold = slow.hold;
    if (!hold || hold.only !== call) return;
    hold.entered();
    await hold.release;
  };
  const writeFile = (async (...args: Parameters<typeof real.writeFile>) => {
    await held("writeFile");
    return real.writeFile(...args);
  }) as typeof real.writeFile;
  const rm = (async (...args: Parameters<typeof real.rm>) => {
    await held("rm");
    return real.rm(...args);
  }) as typeof real.rm;
  return { ...real, default: { ...real, writeFile, rm }, writeFile, rm };
});

const { chmodSync, existsSync, mkdtempSync, readdirSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const path = await import("node:path");
const { SECRETS_DIR } = await import("./repo-path");
const { gitAsApp } = await import("./git-of-record");
const { gitAsHost, remoteOf } = await import("./git-hosts");

/** Holds the one call until `release` is called; `entered` settles when it starts. */
function holdVolume(only: "writeFile" | "rm") {
  let release!: () => void;
  let inside = 0;
  const entered = new Promise<void>((resolve) => {
    slow.hold = { only, entered: () => (inside++, resolve()), release: new Promise<void>((r) => (release = r)) };
  });
  return { entered, inside: () => inside, release: () => ((slow.hold = null), release()) };
}

const timerFires = (settled: () => boolean) => new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled()), 0));

/** gitAsApp's call against a stand-in git on PATH that prints a line, with the suite's own git config left out. */
async function withStandInGit<T>(run: () => Promise<T>): Promise<T> {
  const bin = mkdtempSync(path.join(tmpdir(), "afk-gaa-git-"));
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "abc123\trefs/heads/main"\n`);
  chmodSync(path.join(bin, "git"), 0o755);
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_CONFIG_")) delete process.env[k];
  process.env.PATH = `${bin}:${saved.PATH}`;
  try {
    return await run();
  } finally {
    process.env = saved;
  }
}

const configs = () => readdirSync(path.join(SECRETS_DIR, "git-as-app"));

describe("gitAsApp on a slow volume (AFK-14248)", () => {
  it("parks on a held write of its config, leaving the thread free, and runs git once it lands", async () => {
    await withStandInGit(async () => {
      const volume = holdVolume("writeFile");
      let settled = false;
      const call = gitAsApp(["ls-remote", "https://github.com/acme/app.git"], tmpdir(), "ghs_token").then((r) => ((settled = true), r));
      await Promise.race([volume.entered, call]);
      expect(volume.inside()).toBe(1);
      expect(await timerFires(() => settled)).toBe(true);
      volume.release();
      expect((await call).stdout).toContain("refs/heads/main");
      expect(configs()).toEqual([]);
    });
  });

  it("parks on a held removal once git has ended, and answers only once the file is gone", async () => {
    await withStandInGit(async () => {
      const volume = holdVolume("rm");
      let settled = false;
      const call = gitAsApp(["ls-remote", "https://github.com/acme/app.git"], tmpdir(), "ghs_token").then((r) => ((settled = true), r));
      await Promise.race([volume.entered, call]);
      expect(volume.inside()).toBe(1);
      expect(configs()).toHaveLength(1);
      expect(await timerFires(() => settled)).toBe(true);
      expect(settled).toBe(false);
      volume.release();
      expect((await call).stdout).toContain("refs/heads/main");
      expect(configs()).toEqual([]);
      expect(existsSync(path.join(SECRETS_DIR, "git-as-app"))).toBe(true);
    });
  });
});

describe("gitAsHost on a slow volume (AFK-14248)", () => {
  const route = {
    id: "e1",
    connectionId: "k1",
    clientId: "acme",
    clientName: "Acme",
    name: "127.0.0.1",
    purpose: "land",
    productId: null,
    host: "127.0.0.1",
    repos: ["acme/ledger"],
    kind: "token",
    credentialRef: "unused",
    credential: { kind: "token", user: "oauth2", token: "host_token" },
    pin: null,
    fixture: true,
  } as unknown as Parameters<typeof gitAsHost>[0];
  const remote = remoteOf("http://127.0.0.1:9/acme/ledger.git")!;
  const hostConfigs = () => readdirSync(path.join(SECRETS_DIR, "git-as-host"));

  it("parks on a held write and a held removal of its config, leaving the thread free each time", async () => {
    await withStandInGit(async () => {
      for (const only of ["writeFile", "rm"] as const) {
        const volume = holdVolume(only);
        let settled = false;
        const call = gitAsHost(route, remote, ["ls-remote", "http://127.0.0.1:9/acme/ledger.git"], tmpdir()).then((r) => ((settled = true), r));
        await Promise.race([volume.entered, call]);
        expect(volume.inside()).toBe(1);
        expect(await timerFires(() => settled)).toBe(true);
        volume.release();
        expect((await call).stdout).toContain("refs/heads/main");
        expect(hostConfigs()).toEqual([]);
      }
    });
  });
});
