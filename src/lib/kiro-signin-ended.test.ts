import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { IDC_STANDIN_PROFILE_ARN } from "./idc-stub";
import { accountStopLine, credentialStop } from "./account-stop";
import { accountsAtLimit } from "./limit-marks";
import { readInbox } from "./inbox";
import { placeOf } from "./inbox-address";
import { itemPhrase, itemPush, windowPush } from "./inbox-push";
import { createAccount, getAccount } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { setPool } from "./store/bound/pools";
import { createProduct } from "./store/bound/products";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { clearOrders, queue } from "./order-testing";
import { log } from "./log";
import { accessLapsed, dropAccountSignIn, forgetAccessToken, holdAccessToken, liftSignInFault, renewKiroSignIns } from "./kiro-signin";

/**
 * A Kiro sign-in that Identity Center ended, or that the renewal couldn't
 * renew (AFK-8032), on the stand-in Identity Center (`idc-stub.ts`): a
 * refresh token naming `ended` is answered `invalid_grant` "Resource not
 * found", and one the stand-in never issued `invalid_grant` "Invalid refresh
 * token provided", both an end (AFK-11143); one naming `busy` a bare 503, a
 * defect.
 */

const tag = () => Math.random().toString(36).slice(2, 8);

/** A sign-in account held by `holder`, whose secret holds `refreshToken`, pooled for a client with two placed todos. */
async function seat(refreshToken: string) {
  const n = tag();
  const dir = mkdtempSync(join(tmpdir(), "afk-kiro-ended-"));
  const file = join(dir, "signin.json");
  const write = (token: string) =>
    writeFileSync(
      file,
      JSON.stringify({
        signIn: "true",
        clientId: "standin-client-ended",
        clientSecret: "standin-client-secret-ended",
        refreshToken: token,
        idcRegion: "eu-west-2",
        startUrl: "https://fixture.awsapps.com/start",
        profileArn: IDC_STANDIN_PROFILE_ARN,
        clientSecretExpiresAt: "2027-02-14T00:00:00.000Z",
      }),
    );
  write(refreshToken);
  const holder = { id: `holder-${n}`, name: `Holder ${n}` };
  const mark = { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by: holder.id, at: "2026-11-23T09:00:00.000Z" };
  const account = await createAccount(`Seat ${n}`, file, { provider: "kiro", providerSettings: { region: "eu-central-1", signIn: mark }, holder });
  const client = await createClient(`Kiro client ${n}`);
  await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
  const product = await createProduct(`Kiro product ${n}`, { clientId: client.id });
  await queue([(await createTodo(product.id, "a", BY_HUMAN)).id, (await createTodo(product.id, "b", BY_HUMAN)).id]);
  return { account, holder, write };
}

const credentialItem = async (id: string) => (await readInbox()).items.find((i) => i.key === `alert:credential:${id}`);

describe("a sign-in that Identity Center ended (AFK-8032)", () => {
  it("holds its sessions with the plan's line, and sends its holder alone the item to sign in again", async () => {
    const { account, holder } = await seat("aorStandinendedXfixture");
    try {
      forgetAccessToken(account.id);
      await renewKiroSignIns();
      const now = (await getAccount(account.id))!;
      expect(now.providerSettings.signIn!.endedAt).toEqual(expect.any(String));
      expect(credentialStop(now)).toEqual({ kind: "signedOut", holder: holder.name });
      const line = `${account.name} waits for ${holder.name} to sign in again`;
      expect(accountStopLine(account.name, credentialStop(now)!)).toBe(line);
      expect((await accountsAtLimit()).get(account.id)).toBe(line);

      const item = (await credentialItem(account.id))!;
      expect(item).toMatchObject({
        kind: "alert",
        title: `${account.name} needs ${holder.name} to sign in again`,
        subject: `${account.name} needs ${holder.name} to sign in again`,
        from: { lead: account.name, trail: "Kiro account" },
        snippet: "2 todos waiting",
        at: now.providerSettings.signIn!.endedAt,
        // Who that reaches, on a hub and on a Mac, is `inbox-address.test.ts`'s.
        to: { kind: "holder", account: account.name },
        credential: { accountId: account.id, why: "signedOut", noun: "sign-in", signIn: true, holder, detail: null, waiting: 2 },
      });
      expect(item.alert!.body).toEqual([
        `Identity Center ended ${holder.name}'s sign-in to ${account.name}, so nothing on it can start. ` +
          `Clients' work on it waits in place and starts by itself once ${holder.name} signs in again in Settings › Model accounts.`,
      ]);
      expect(placeOf(item, item.to!.people[0])).toMatchObject({ place: "yours", why: `Waiting on you · you hold ${account.name}` });
      // Its push alone, and gathered with another, say its subject.
      expect(itemPush(item)).toEqual({ title: `${account.name} Kiro account`, body: `${account.name} needs ${holder.name} to sign in again: 2 todos waiting` });
      expect(itemPhrase(item)).toBe(`${account.name} needs ${holder.name} to sign in again`);
      expect(windowPush([item, { ...item, key: "alert:credential:other" }]).body).toContain(`${account.name} needs ${holder.name} to sign in again`);
    } finally {
      await clearOrders();
    }
  });

  it("asks Identity Center no more once ended, and a holder change drops the end with the sign-in", async () => {
    const { account } = await seat("aorStandinendedXagain");
    try {
      forgetAccessToken(account.id);
      await renewKiroSignIns();
      const ended = (await getAccount(account.id))!.providerSettings.signIn!.endedAt;
      let calls = 0;
      const counting = (async () => {
        calls++;
        throw new Error("asked");
      }) as unknown as typeof fetch;
      await renewKiroSignIns(Date.now() + 20 * 60_000, counting);
      expect(calls).toBe(0);
      expect((await getAccount(account.id))!.providerSettings.signIn!.endedAt).toBe(ended);

      await dropAccountSignIn((await getAccount(account.id))!);
      const dropped = (await getAccount(account.id))!;
      expect(dropped.providerSettings.signIn).toMatchObject({ by: null, at: null, endedAt: null, fault: null });
      // Waiting for a holder is the holder rule's, not a credential stop.
      expect(credentialStop(dropped)).toBeNull();
    } finally {
      await clearOrders();
    }
  });
});

describe("any invalid_grant on a refresh (AFK-11143)", () => {
  it("ends the sign-in whatever its description, and the warning carries Identity Center's answer", async () => {
    const { account, holder } = await seat("not-a-token-the-stand-in-issued");
    const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      forgetAccessToken(account.id);
      await renewKiroSignIns();
      const now = (await getAccount(account.id))!;
      expect(now.providerSettings.signIn!.endedAt).toEqual(expect.any(String));
      expect(now.providerSettings.signIn!.fault ?? null).toBeNull();
      expect(credentialStop(now)).toEqual({ kind: "signedOut", holder: holder.name });
      expect(warned).toHaveBeenCalledWith(
        "kiro-signin",
        `${account.name}'s sign-in wasn't renewed: Identity Center ended its sign-in, answering invalid_grant (Invalid refresh token provided)`,
      );
    } finally {
      warned.mockRestore();
      await clearOrders();
    }
  });
});

describe("a renewal's defect (AFK-8032)", () => {
  it("holds nothing while the hour's token still works, then holds in its own words, and the next good renewal lifts it", async () => {
    const { account, holder, write } = await seat("aorStandinbusyXfixture");
    try {
      // The hour's token is held: one bad answer holds nothing.
      holdAccessToken(account.id, "aoaStandinXheld", Date.now() + 2 * 60_000);
      await renewKiroSignIns();
      expect((await getAccount(account.id))!.providerSettings.signIn!.fault ?? null).toBeNull();
      expect(credentialStop((await getAccount(account.id))!)).toBeNull();

      // Once it has lapsed, the defect holds, in Identity Center's own words, and asks nobody to sign in.
      await renewKiroSignIns(Date.now() + 5 * 60_000);
      const held = (await getAccount(account.id))!;
      expect(held.providerSettings.signIn!.fault).toEqual({ at: expect.any(String), why: "Identity Center answered http_503" });
      expect(held.providerSettings.signIn!.endedAt ?? null).toBeNull();
      const line = `${account.name}'s sign-in couldn't be renewed: Identity Center answered http_503`;
      expect((await accountsAtLimit()).get(account.id)).toBe(line);
      expect(line).not.toMatch(/sign in again/);

      const item = (await credentialItem(account.id))!;
      expect(item).toMatchObject({
        subject: `${account.name}'s sign-in couldn't be renewed`,
        from: { lead: account.name, trail: "Kiro account" },
        to: expect.objectContaining({ kind: "admins" }),
        credential: { why: "renewal", detail: "Identity Center answered http_503", holder: null },
      });
      expect(item.alert!.body[0]).toContain("starts by itself at the next renewal that works");
      expect(item.alert!.body[1]).toBe("Identity Center answered http_503");
      expect(item.alert!.body.join(" ")).not.toMatch(/signs? in again/);
      expect(item.to!.people).not.toEqual([holder.id]);

      // The next renewal that works lifts the hold, and the item leaves.
      write("aorStandinXmended");
      await renewKiroSignIns(Date.now() + 15 * 60_000);
      expect((await getAccount(account.id))!.providerSettings.signIn!.fault ?? null).toBeNull();
      expect((await accountsAtLimit()).has(account.id)).toBe(false);
      expect(await credentialItem(account.id)).toBeUndefined();
    } finally {
      forgetAccessToken(account.id);
      await clearOrders();
    }
  });

  it("holds nothing in a boot's first hour where the hub holds no token, since the gateways may still hold one (AFK-9752)", async () => {
    const { account } = await seat("aorStandinbusyXfixture");
    try {
      // Hub memory is empty, as after a restart: the token the gateways hold may have most of its hour left.
      forgetAccessToken(account.id);
      await renewKiroSignIns(performance.timeOrigin + 59 * 60_000);
      expect((await getAccount(account.id))!.providerSettings.signIn!.fault ?? null).toBeNull();
      expect(accessLapsed(account.id, performance.timeOrigin + 59 * 60_000)).toBe(false);

      // An hour on from the boot, any token written before it has lapsed, so the defect holds.
      await renewKiroSignIns(performance.timeOrigin + 60 * 60_000);
      expect((await getAccount(account.id))!.providerSettings.signIn!.fault).toEqual({ at: expect.any(String), why: "Identity Center answered http_503" });
    } finally {
      await clearOrders();
    }
  });

  it("is lifted by a Check that signs in", async () => {
    const { account } = await seat("aorStandinbusyXfixture");
    try {
      forgetAccessToken(account.id);
      await renewKiroSignIns(performance.timeOrigin + 60 * 60_000);
      expect((await getAccount(account.id))!.providerSettings.signIn!.fault).toBeTruthy();
      await liftSignInFault(account.id);
      expect((await getAccount(account.id))!.providerSettings.signIn!.fault ?? null).toBeNull();
    } finally {
      await clearOrders();
    }
  });
});
