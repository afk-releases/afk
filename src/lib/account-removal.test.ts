import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account } from "./domain/clients";

/*
 * AFK-8556: a removed account's credential leaves for good, wherever afk
 * holds it. These stand in for OpenBao, the gateway's writer and the Kiro
 * sign-in's drop, and read what each was asked.
 */
const dropped = vi.hoisted(() => [] as string[]);
vi.mock("./kiro-signin", async (original) => {
  const real = await original<typeof import("./kiro-signin")>();
  return {
    ...real,
    // As the real drop does to the slots: a Kiro slot's is written empty and forgotten (AFK-9290).
    dropAccountSignIn: async (account: Account) => {
      dropped.push(account.id);
      const { clearWritten, writtenCredentials } = await import("./gateway/written");
      await clearWritten(Object.entries(await writtenCredentials()).filter(([, w]) => w.account === account.id && w.provider === "kiro"), "test");
    },
  };
});

// Each token afk was asked to discard, passed on to the real discard.
const discarded = vi.hoisted(() => [] as string[]);
vi.mock("./account-token", async (original) => {
  const real = await original<typeof import("./account-token")>();
  return { ...real, discardToken: async (p: string) => (discarded.push(p), real.discardToken(p)) };
});

const { createAccount, getAccount, listAccounts } = await import("./store/bound/accounts");
const { recordWritten, writtenCredentials } = await import("./gateway/written");
const { setGatewayWriterFetchForTests } = await import("./gateway/writer");
const { setOpenBaoConfigForTests, setOpenBaoFetchForTests, resetAfkOwnForTests } = await import("./openbao");
const { accountHelperDir } = await import("./account-token");
const { clearRemovedCredential, removeAccount } = await import("./account-removal");

const tag = () => randomBytes(5).toString("hex");
const dir = mkdtempSync(path.join(tmpdir(), "afk-removal-"));

/** Each call the gateway's writer made: the path and what it wrote. */
let gatewayWrites: { path: string; data: unknown }[] = [];
/** Each call OpenBao got for afk's own mount: method and path. */
let baoCalls: { method: string; path: string }[] = [];
const addrBefore = process.env.AFK_CELLS_OPENBAO_ADDR;

beforeEach(() => {
  gatewayWrites = [];
  baoCalls = [];
  dropped.length = 0;
  process.env.AFK_CELLS_OPENBAO_ADDR = "http://cells-bao:8200";
  setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth/jwt-cells/login")) return new Response(JSON.stringify({ auth: { client_token: "hvs.writer" } }), { status: 200 });
    const m = /\/v1\/gateway\/data\/(.*)$/.exec(url);
    if (m) gatewayWrites.push({ path: m[1], data: JSON.parse(String(init.body)).data });
    return new Response("{}", { status: 200 });
  }) as never);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = path.join(dir, `jwt-${tag()}.pem`);
  writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }));
  setOpenBaoConfigForTests({ addr: "http://bao.test", scope: "board", key });
  setOpenBaoFetchForTests(async (input, init) => {
    const api = new URL(String(input)).pathname.replace(/^\/v1\//, "");
    if (api.startsWith("auth/")) return new Response(JSON.stringify({ auth: { client_token: "hvs.server", lease_duration: 900 } }), { status: 200 });
    baoCalls.push({ method: init?.method ?? "GET", path: api });
    return new Response(null, { status: 204 });
  });
  resetAfkOwnForTests();
});

afterEach(() => {
  setGatewayWriterFetchForTests(null);
  setOpenBaoConfigForTests(undefined);
  setOpenBaoFetchForTests(null);
  resetAfkOwnForTests();
  if (addrBefore === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
  else process.env.AFK_CELLS_OPENBAO_ADDR = addrBefore;
});

describe("removeAccount (AFK-8556)", () => {
  it("deletes every version of its secret in OpenBao, and writes each of its gateway slots empty and forgets them", async () => {
    const n = tag();
    const gone = await createAccount(`Gone ${n}`, `openbao:afk/accounts/gone-${n}`, { provider: "anthropic" });
    const kept = await createAccount(`Kept ${n}`, `openbao:afk/accounts/kept-${n}`, { provider: "anthropic" });
    await recordWritten(`c1-claude-gone${n}`, { client: "c1", remoteKey: `cells/clients/c1/claude-accounts/${gone.id}`, property: "value", account: gone.id, provider: "anthropic" });
    await recordWritten(`c2-claude-gone${n}`, { client: "c2", remoteKey: `cells/clients/c2/claude-accounts/${gone.id}`, property: "value", account: gone.id, provider: "anthropic" });
    await recordWritten(`c1-claude-${n}`, { client: "c1", remoteKey: "cells/clients/c1/claude", property: "value", account: gone.id, provider: "anthropic" });
    await recordWritten(`c1-claude-kept${n}`, { client: "c1", remoteKey: `cells/clients/c1/claude-accounts/${kept.id}`, property: "value", account: kept.id, provider: "anthropic" });
    mkdirSync(accountHelperDir(gone), { recursive: true });
    writeFileSync(path.join(accountHelperDir(gone), "claude-api-key"), "sk-ant-api03-DECOY");

    const outcome = await removeAccount(gone);
    expect(outcome).toMatchObject({ removed: { id: gone.id } });
    expect("left" in outcome && outcome.left).toBeFalsy();

    // The metadata goes, which takes every version with it: never a new empty version on top.
    expect(baoCalls).toEqual([{ method: "DELETE", path: `afk/metadata/accounts/gone-${n}` }]);
    // Each slot written for it, the client's one slot included, is written empty; the other account's isn't touched.
    expect(gatewayWrites.map((w) => w.path).sort()).toEqual(
      ["cells/clients/c1/claude", `cells/clients/c1/claude-accounts/${gone.id}`, `cells/clients/c2/claude-accounts/${gone.id}`].sort(),
    );
    expect(gatewayWrites.every((w) => JSON.stringify(w.data) === JSON.stringify({ value: "" }))).toBe(true);
    const left = await writtenCredentials();
    expect(Object.values(left).filter((w) => w.account === gone.id)).toEqual([]);
    expect(left[`c1-claude-kept${n}`]).toMatchObject({ account: kept.id });
    expect(existsSync(accountHelperDir(gone))).toBe(false);

    expect((await getAccount(gone.id))?.removedAt).toBeTruthy();
    expect((await listAccounts()).some((a) => a.id === gone.id)).toBe(false);
    expect((await listAccounts({ removed: true })).some((a) => a.id === gone.id)).toBe(true);
  });

  it("drops a Kiro sign-in, which writes its slot empty, and writes it no second time", async () => {
    const n = tag();
    const seat = await createAccount(`Seat ${n}`, `openbao:afk/accounts/seat-${n}`, {
      provider: "kiro",
      providerSettings: { region: "us-east-1", signIn: { by: { id: "person:ada", name: "Ada" }, at: "2026-11-20T10:00:00.000Z", expiry: null } } as never,
    });
    await recordWritten(`c1-claude-seat${n}`, { client: "c1", remoteKey: `cells/clients/c1/claude-accounts/${seat.id}`, property: "value", account: seat.id, provider: "kiro", region: "us-east-1" });

    expect(await removeAccount(seat)).toMatchObject({ removed: { id: seat.id } });
    expect(dropped).toEqual([seat.id]);
    expect(gatewayWrites).toEqual([{ path: `cells/clients/c1/claude-accounts/${seat.id}`, data: { value: "" } }]);
    expect(baoCalls).toEqual([{ method: "DELETE", path: `afk/metadata/accounts/seat-${n}` }]);
  });

  it("keeps the slots not yet written empty where a write is refused part way, and says what it left (AFK-9290)", async () => {
    const n = tag();
    const gone = await createAccount(`Part ${n}`, `openbao:afk/accounts/part-${n}`, { provider: "anthropic" });
    await recordWritten(`c1-claude-part${n}`, { client: "c1", remoteKey: `cells/clients/c1/claude-accounts/${gone.id}`, property: "value", account: gone.id, provider: "anthropic" });
    await recordWritten(`c2-claude-part${n}`, { client: "c2", remoteKey: `cells/clients/c2/claude-accounts/${gone.id}`, property: "value", account: gone.id, provider: "anthropic" });
    setGatewayWriterFetchForTests((async (url: string) => {
      if (url.endsWith("/auth/jwt-cells/login")) return new Response(JSON.stringify({ auth: { client_token: "hvs.writer" } }), { status: 200 });
      if (url.includes("/clients/c2/")) return new Response("sealed", { status: 503 });
      return new Response("{}", { status: 200 });
    }) as never);
    const outcome = await removeAccount(gone);
    expect(outcome).toMatchObject({ removed: { id: gone.id }, left: expect.stringContaining(`c2-claude-part${n} wasn't written empty`) });
    const left = await writtenCredentials();
    expect(left[`c1-claude-part${n}`]).toBeUndefined();
    expect(left[`c2-claude-part${n}`]).toMatchObject({ account: gone.id });
  });

  it("leaves the status bar's gauges, and keeps its readings for Spend", async () => {
    setOpenBaoConfigForTests(null);
    const { recordLimitReading, limitGaugeStatuses, accountsWithReadings } = await import("./store/bound/limit-readings");
    const a = await createAccount(`Read ${tag()}`, path.join(dir, `read-${tag()}`), { provider: "subscription" });
    await recordLimitReading({ accountId: a.id, window: "seven_day", resetsAt: new Date(Date.now() + 86_400_000).toISOString(), utilization: 0.4 });
    expect((await limitGaugeStatuses()).some((g) => g.accountId === a.id)).toBe(true);
    await removeAccount(a);
    expect((await limitGaugeStatuses()).some((g) => g.accountId === a.id)).toBe(false);
    expect((await accountsWithReadings({ removed: true })).some((x) => x.id === a.id)).toBe(true);
  });

  it("deletes a token file on an installation without OpenBao, as a Mac's", async () => {
    setOpenBaoConfigForTests(null);
    const file = path.join(dir, `token-${tag()}`);
    writeFileSync(file, "sk-ant-oat01-DECOY", { mode: 0o600 });
    const a = await createAccount(`Mac ${tag()}`, file, { provider: "subscription" });
    expect(await removeAccount(a)).toMatchObject({ removed: { id: a.id } });
    expect(existsSync(file)).toBe(false);
    expect(dropped).toEqual([]);
  });

  it("leaves the seeded default's token file, pinned to the real home, to the real board", async () => {
    setOpenBaoConfigForTests(null);
    const { DEFAULT_ACCOUNT_TOKEN_PATH } = await import("./repo-path");
    const real = process.env.AFK_REAL_BOARD;
    process.env.AFK_REAL_BOARD = "0";
    try {
      discarded.length = 0;
      // The seeded default, whose token is that file: its clearing alone, since All clients' pool keeps it from removal.
      const seeded = (await getAccount("default"))!;
      expect(seeded.tokenPath).toBe(DEFAULT_ACCOUNT_TOKEN_PATH);
      await clearRemovedCredential(seeded);
      expect(discarded).toEqual([]);
    } finally {
      if (real === undefined) delete process.env.AFK_REAL_BOARD;
      else process.env.AFK_REAL_BOARD = real;
    }
  });

  it("says what it couldn't delete, keeps the account removed, and clears again when asked again", async () => {
    const n = tag();
    const a = await createAccount(`Flaky ${n}`, `openbao:afk/accounts/flaky-${n}`, { provider: "anthropic" });
    setOpenBaoFetchForTests(async (input) => {
      const api = new URL(String(input)).pathname.replace(/^\/v1\//, "");
      if (api.startsWith("auth/")) return new Response(JSON.stringify({ auth: { client_token: "hvs.server", lease_duration: 900 } }), { status: 200 });
      return new Response(JSON.stringify({ errors: ["Vault is sealed"] }), { status: 503 });
    });
    const first = await removeAccount(a);
    expect(first).toMatchObject({ removed: { id: a.id } });
    expect("left" in first && first.left).toMatch(new RegExp(`^Flaky ${n} was removed, but afk couldn't delete all of its credential`));
    expect((await getAccount(a.id))?.removedAt).toBeTruthy();

    setOpenBaoFetchForTests(async (input, init) => {
      const api = new URL(String(input)).pathname.replace(/^\/v1\//, "");
      if (api.startsWith("auth/")) return new Response(JSON.stringify({ auth: { client_token: "hvs.server", lease_duration: 900 } }), { status: 200 });
      baoCalls.push({ method: init?.method ?? "GET", path: api });
      return new Response(null, { status: 204 });
    });
    const again = await removeAccount((await getAccount(a.id))!);
    expect("left" in again && again.left).toBeFalsy();
    expect(baoCalls).toEqual([{ method: "DELETE", path: `afk/metadata/accounts/flaky-${n}` }]);
  });
});
