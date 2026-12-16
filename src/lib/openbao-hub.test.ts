import { afterEach, describe, expect, it } from "vitest";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHubBoardKey, hubBoardKeyFiles } from "./openbao-hub";
import { openBaoConfig, setOpenBaoConfigForTests, signJwt } from "./openbao";

const HUB = { AFK_CELLS_OPENBAO_ADDR: "https://openbao.openbao.svc:8200/", AFK_CELLS_OPENBAO_CA_FILE: "/etc/afk-internal-ca/ca.crt" };

function dir() {
  return path.join(mkdtempSync(path.join(tmpdir(), "afk-hub-board-")), "secrets");
}

afterEach(() => {
  delete process.env.AFK_OPENBAO;
  setOpenBaoConfigForTests(undefined);
});

describe("the hub's board key into OpenBao (AFK-2005)", () => {
  it("makes the key, its public half and openbao.json naming the hub's OpenBao and CA", async () => {
    const d = dir();
    const pub = await ensureHubBoardKey(HUB, d);
    const files = hubBoardKeyFiles(d);
    expect(pub).toContain("BEGIN PUBLIC KEY");
    expect(readFileSync(files.pub, "utf8")).toBe(pub);
    expect(statSync(files.priv).mode & 0o777).toBe(0o600);
    expect(statSync(files.config).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(files.config, "utf8"))).toEqual({
      addr: "https://openbao.openbao.svc:8200",
      scope: "board",
      key: files.priv,
      ca: "/etc/afk-internal-ca/ca.crt",
    });
  });

  it("keeps the key it made, and brings openbao.json up to date", async () => {
    const d = dir();
    const first = await ensureHubBoardKey(HUB, d);
    const priv = readFileSync(hubBoardKeyFiles(d).priv, "utf8");
    const again = await ensureHubBoardKey({ AFK_CELLS_OPENBAO_ADDR: "http://openbao.openbao.svc:8200" }, d);
    expect(again).toBe(first);
    expect(readFileSync(hubBoardKeyFiles(d).priv, "utf8")).toBe(priv);
    expect(JSON.parse(readFileSync(hubBoardKeyFiles(d).config, "utf8"))).toEqual({
      addr: "http://openbao.openbao.svc:8200",
      scope: "board",
      key: hubBoardKeyFiles(d).priv,
    });
  });

  it("uses a key another replica made first, and writes its public half", async () => {
    const d = dir();
    await ensureHubBoardKey(HUB, d);
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(hubBoardKeyFiles(d).priv, privateKey.export({ type: "pkcs8", format: "pem" }));
    const pub = await ensureHubBoardKey(HUB, d);
    expect(pub).toBe(publicKey.export({ type: "spki", format: "pem" }));
    expect(readFileSync(hubBoardKeyFiles(d).pub, "utf8")).toBe(pub);
  });

  it("makes nothing on a hub that names no OpenBao", async () => {
    expect(await ensureHubBoardKey({}, dir())).toBeNull();
  });

  it("is the config the server reads, and it signs what the public half verifies", async () => {
    const d = dir();
    const pub = (await ensureHubBoardKey(HUB, d))!;
    process.env.AFK_OPENBAO = hubBoardKeyFiles(d).config;
    const config = openBaoConfig()!;
    expect(config).toMatchObject({ addr: "https://openbao.openbao.svc:8200", scope: "board", ca: "/etc/afk-internal-ca/ca.crt" });
    const jwt = signJwt(config, { sub: "afk-server", kind: "server" });
    const [h, b, s] = jwt.split(".");
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${b}`), createPublicKey(pub), Buffer.from(s, "base64url"))).toBe(true);
  });

  it("reads openbao.json again once written, for the server to answer from without the file (AFK-14248)", async () => {
    const d = dir();
    process.env.AFK_OPENBAO = hubBoardKeyFiles(d).config;
    await ensureHubBoardKey(HUB, d);
    rmSync(hubBoardKeyFiles(d).config);
    expect(openBaoConfig()?.addr).toBe("https://openbao.openbao.svc:8200");
  });
});
