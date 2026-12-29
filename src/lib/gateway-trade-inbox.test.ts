import { afterEach, describe, expect, it } from "vitest";
import { readInbox } from "./inbox";
import { itemPhrase, itemPush } from "./inbox-push";
import { accountsAtLimit } from "./limit-marks";
import { forgetGatewayTrades, tradesReported } from "./cells/gateway-trades";
import { createAccount } from "./store/bound/accounts";

/**
 * A Roles Anywhere trade a cell's gateway can't make (AFK-15210), as the
 * Inbox says it: one credential item for the account, to the Admins, whose
 * row, push and pane say the gateway in that cell can't get AWS credentials
 * for it, gone once a trade there works.
 */

const SINCE = "2026-12-24T11:04:00.000Z";
const WHY = "getaddrinfo EAI_AGAIN rolesanywhere.eu-west-2.amazonaws.com";
const tag = () => Math.random().toString(36).slice(2, 8);
const item = async (id: string) => (await readInbox()).items.find((i) => i.key === `alert:credential:${id}`);

afterEach(() => forgetGatewayTrades());

describe("a failing trade's credential item (AFK-15210)", () => {
  it("says the gateway in that cell can't get AWS credentials for the account, to the Admins, while no live hour serves", async () => {
    const account = await createAccount(`Bedrock ${tag()}`, `/tokens/${tag()}`, { provider: "bedrock", providerSettings: { region: "eu-west-2" } });
    const subject = `The gateway in Fixture cell can't get AWS credentials for ${account.name}`;
    tradesReported("cell-1", { name: "Fixture cell" }, [{ credential: "c1-claude-b1-crt", account: account.id, why: WHY, since: SINCE, live: true }]);
    expect(await item(account.id)).toBeUndefined();

    tradesReported("cell-1", { name: "Fixture cell" }, [{ credential: "c1-claude-b1-crt", account: account.id, why: WHY, since: SINCE, live: false }]);
    const it = (await item(account.id))!;
    expect(it).toMatchObject({ kind: "alert", title: subject, subject, from: { lead: account.name, trail: "Bedrock account" }, at: SINCE, to: { kind: "admins" } });
    // No `credential`, so a tab on the release before draws the body as written rather than as a refused key.
    expect(it.credential).toBeUndefined();
    expect(it.alert!.id).toBe(`credential:${account.id}`);
    expect(it.alert!.body[0]).toContain(`waits in place and starts by itself once a trade there works`);
    expect(it.alert!.body[1]).toBe(WHY);
    expect(itemPush(it).body).toContain(subject);
    expect(itemPhrase(it)).toBe(subject);
    expect((await accountsAtLimit()).get(account.id)).toBe(`${account.name} waits on the gateway in Fixture cell, which can't get AWS credentials for it`);

    // A trade there works: the agent tells of it no more, and the item goes.
    tradesReported("cell-1", { name: "Fixture cell" }, []);
    expect(await item(account.id)).toBeUndefined();
  });
});
