import { describe, expect, it, vi } from "vitest";

/** A writeFile, readFile and rename a test holds, as a cold volume would; the rest are the real ones. */
const slow = vi.hoisted(() => ({ hold: null as null | { only: "writeFile" | "readFile" | "rename"; entered: () => void; release: Promise<void> } }));
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const held = async (call: "writeFile" | "readFile" | "rename") => {
    const hold = slow.hold;
    if (!hold || hold.only !== call) return;
    hold.entered();
    await hold.release;
  };
  const writeFile = (async (...args: Parameters<typeof real.writeFile>) => {
    await held("writeFile");
    return real.writeFile(...args);
  }) as typeof real.writeFile;
  const readFile = (async (...args: Parameters<typeof real.readFile>) => {
    await held("readFile");
    return real.readFile(...args);
  }) as typeof real.readFile;
  const rename = (async (...args: Parameters<typeof real.rename>) => {
    await held("rename");
    return real.rename(...args);
  }) as typeof real.rename;
  return { ...real, default: { ...real, writeFile, readFile, rename }, writeFile, readFile, rename };
});
vi.mock("./openbao", async (actual) => ({
  ...(await actual<typeof import("./openbao")>()),
  bao: async () => ({}),
  sessionLogin: async () => ({ token: "hvs.session", period: 3600 }),
}));

const { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const path = await import("node:path");
const { startSessionToken, sessionBaoTokenFile, sessionSecretsDir, sessionsWithSecrets } = await import("./session-secrets");
const { sessionCredentialFiles } = await import("./credential-files");
const { closeScreen, openScreen, registerScreen, reopenScreen, screenConfig, screenConfigPath, screenPort } = await import("./screens");
const { secretFiles } = await import("./cells/pod-boot");
const { kubeGuardFile } = await import("./kube-guard");
const { removeAside } = await import("./remove-tree");
const { CELLS_ROOT, SESSION_SECRETS_ROOT } = await import("./repo-path");
const { loadGatewayKey, mintGatewayToken, readGatewayToken } = await import("./gateway/token");

/** Holds the one call until `release` is called; `entered` settles when it starts. */
function holdVolume(only: "writeFile" | "readFile" | "rename") {
  let release!: () => void;
  let inside = 0;
  const entered = new Promise<void>((resolve) => {
    slow.hold = { only, entered: () => (inside++, resolve()), release: new Promise<void>((r) => (release = r)) };
  });
  return { entered, inside: () => inside, release: () => ((slow.hold = null), release()) };
}

const timerFires = (settled: () => boolean) => new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled()), 0));

/** Starts `call` on a held volume, shows a timer runs while it waits there, then lets it finish. */
async function parksOn<T>(only: "writeFile" | "readFile" | "rename", call: () => Promise<T>): Promise<T> {
  const volume = holdVolume(only);
  let settled = false;
  const running = call().then((r) => ((settled = true), r));
  await Promise.race([volume.entered, running]);
  expect(volume.inside()).toBe(1);
  expect(await timerFires(() => settled)).toBe(true);
  volume.release();
  return running;
}

describe("a session's spawn on a slow volume (AFK-14253)", () => {
  it("parks on its OpenBao token's write, leaving the thread free, and keeps the token once it lands", async () => {
    const id = `slow-token-${process.pid}`;
    expect(await parksOn("writeFile", () => startSessionToken(id, { sub: id, productId: "p", clientId: "c", job: "do" }))).toBe("hvs.session");
    expect(readFileSync(sessionBaoTokenFile(id), "utf8")).toBe("hvs.session");
  });

  it("parks on a file-held credential's copy into the session's own dir, and hands its path once it lands", async () => {
    const id = `slow-cred-${process.pid}`;
    const held = path.join(mkdtempSync(path.join(tmpdir(), "afk-slow-cred-")), "kubeconfig");
    writeFileSync(held, "kube");
    const env = await parksOn("readFile", () =>
      sessionCredentialFiles({
        sessionId: id,
        productId: "p",
        clientId: "c",
        productName: "Shop",
        job: "do",
        credentials: [{ id: "k", envVar: "KUBECONFIG", filePath: held, jobs: ["do"], todos: [] } as never],
      }),
    );
    expect(env.KUBECONFIG).toBe(path.join(sessionSecretsDir(id), "credentials", "kubeconfig"));
    expect(readFileSync(env.KUBECONFIG, "utf8")).toBe("kube");
  });

  it("parks on its screen config's write, and registers the screen once it lands", async () => {
    const id = `slow-screen-${process.pid}`;
    const port = await parksOn("writeFile", () => openScreen(id));
    expect(readFileSync(screenConfigPath(id), "utf8")).toContain(`--remote-debugging-port=${port}`);
    await closeScreen(id);
    expect(existsSync(screenConfigPath(id))).toBe(false);
  });

  it("parks on an adopted session's screen config, and keeps a state its spawn made meanwhile", async () => {
    const id = `slow-reopen-${process.pid}`;
    mkdirSync(path.dirname(screenConfigPath(id)), { recursive: true });
    writeFileSync(screenConfigPath(id), JSON.stringify(screenConfig(5555)));
    const volume = holdVolume("readFile");
    const reopening = reopenScreen(id);
    await volume.entered;
    registerScreen(id, 4444);
    volume.release();
    await reopening;
    expect(screenPort(id)).toBe(4444);
    await closeScreen(id);
  });

  it("lists no session with secrets where the root was never made", async () => {
    const aside = `${SESSION_SECRETS_ROOT}.aside-${process.pid}`;
    const had = existsSync(SESSION_SECRETS_ROOT);
    if (had) renameSync(SESSION_SECRETS_ROOT, aside);
    try {
      expect(await sessionsWithSecrets()).toEqual([]);
    } finally {
      if (had) renameSync(aside, SESSION_SECRETS_ROOT);
    }
  });

  it("parks on each read of its pod's secrets walk", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-slow-walk-"));
    mkdirSync(path.join(dir, "credentials"));
    writeFileSync(path.join(dir, "credentials", "npm-token"), "npm");
    expect(await parksOn("readFile", () => secretFiles(dir))).toEqual([{ rel: "credentials/npm-token", content: "npm" }]);
  });

  it("parks on the kube guard's write, and two spawns at once share the one write", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-slow-guard-"));
    const volume = holdVolume("rename");
    const both = [kubeGuardFile(dir), kubeGuardFile(dir)];
    await volume.entered;
    expect(await timerFires(() => false)).toBe(true);
    expect(volume.inside()).toBe(1);
    volume.release();
    const [file, again] = await Promise.all(both);
    expect(again).toBe(file);
    expect(readFileSync(file, "utf8")).toContain("current-context: afk-no-default");
  });

  it("checks the guard again on the next spawn once a check has ended, so a guard deleted since is written again", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-slow-guard-"));
    const file = await kubeGuardFile(dir);
    rmSync(file, { force: true });
    expect(await kubeGuardFile(dir)).toBe(file);
    expect(readFileSync(file, "utf8")).toContain("current-context: afk-no-default");
  });

  it("parks on the gateway's signing key's read at boot, then signs from the key it kept", async () => {
    const g = globalThis as { __afkGatewayKey?: unknown };
    const kept = g.__afkGatewayKey;
    delete g.__afkGatewayKey;
    try {
      rmSync(path.join(CELLS_ROOT, "gateway-token.pem"), { force: true });
      await parksOn("readFile", () => loadGatewayKey());
      expect(existsSync(path.join(CELLS_ROOT, "gateway-token.pem"))).toBe(true);
      const token = mintGatewayToken({ session: "s1", client: "c", product: "p", job: "do" });
      expect(readGatewayToken(token)?.session).toBe("s1");
    } finally {
      g.__afkGatewayKey = kept;
    }
  });

  it("parks on the rename that moves a session's tree aside", async () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "afk-slow-aside-")), "s-1");
    mkdirSync(dir);
    await parksOn("rename", () => removeAside(dir));
    expect(existsSync(dir)).toBe(false);
  });
});
