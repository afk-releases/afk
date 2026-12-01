import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAccount, getAccount } from "@/lib/store/bound/accounts";
import { listSettingWrites } from "@/lib/store/bound/people";
import type { AccountProvider } from "@/lib/domain/clients";
import { PERSON_HEADER } from "@/lib/sign-in";

const { PATCH } = await import("./route");

/* AFK-2047: only a paid account takes budgets, and the route says why the
   others don't rather than answering 200 and changing nothing. */
async function patchBudgets(provider: AccountProvider) {
  const n = Math.random();
  const a = await createAccount(`Budgets ${provider} ${n}`, `/tokens/b-${n}.json`, { provider });
  const req = new Request(`http://x/api/accounts/${a.id}`, {
    method: "PATCH",
    body: JSON.stringify({ budgets: { daily: 5, weekly: null, monthly: 50 } }),
  });
  const res = await PATCH(req, { params: Promise.resolve({ id: a.id }) });
  return { status: res.status, body: await res.json(), after: (await getAccount(a.id))!.budgets };
}

/* AFK-10638: a Claude subscription's resets in hand, recorded from the Resets dialog. */
async function patchResets(provider: AccountProvider, resets: unknown) {
  const n = Math.random();
  const a = await createAccount(`Resets ${provider} ${n}`, `/tokens/r-${n}.json`, { provider });
  const req = new Request(`http://x/api/accounts/${a.id}`, { method: "PATCH", body: JSON.stringify({ resets }) });
  const res = await PATCH(req, { params: Promise.resolve({ id: a.id }) });
  return { status: res.status, body: await res.json(), after: (await getAccount(a.id))!.resets };
}

describe("PATCH /api/accounts/[id] resets", () => {
  it("records a subscription's count and last day, as the dialog sends them", async () => {
    const r = await patchResets("subscription", { held: "2", until: "2026-12-10" });
    expect(r.status).toBe(200);
    expect(r.after).toMatchObject({ held: 2, until: "2026-12-10" });
    expect(r.body.accounts.find((a: { resets?: { held: number } }) => a.resets?.held === 2)).toBeTruthy();
  });

  it("refuses a count with no day, and any provider but a subscription", async () => {
    const r = await patchResets("subscription", { held: 1, until: "" });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("Give the last day the resets can be used.");
    const paid = await patchResets("anthropic", { held: 1, until: "2026-12-10" });
    expect(paid.status).toBe(400);
    expect(paid.body.error).toBe("Only a Claude subscription holds resets.");
    expect(paid.after).toBeUndefined();
  });
});

describe("PATCH /api/accounts/[id] budgets", () => {
  it("refuses a scripted account's, saying it calls no model", async () => {
    const r = await patchBudgets("scripted");
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("A scripted account calls no model, so it has no budgets.");
    expect(r.after).toEqual({ daily: null, weekly: null, monthly: null });
  });

  it("refuses a subscription's, as before", async () => {
    const r = await patchBudgets("subscription");
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/subscription has no budgets/);
  });

  it("sets a paid account's", async () => {
    const r = await patchBudgets("anthropic");
    expect(r.status).toBe(200);
    expect(r.after).toEqual({ daily: 5, weekly: null, monthly: 50 });
  });
});

/* AFK-2757: Make default is retired with `is_default`'s last write. All
   clients' accounts are its Default pool, written through /api/pools. */
describe("PATCH /api/accounts/[id] isDefault", () => {
  it("is refused, naming the pool API, and changes nothing", async () => {
    const n = Math.random();
    const a = await createAccount(`Default ${n}`, `/tokens/d-${n}.json`, { provider: "scripted" });
    const req = new Request(`http://x/api/accounts/${a.id}`, { method: "PATCH", body: JSON.stringify({ isDefault: true }) });
    const res = await PATCH(req, { params: Promise.resolve({ id: a.id }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/\/api\/pools\?scope=all/);
    expect((await getAccount(a.id))!.isDefault).toBe(false);
  });
});

/* AFK-2634: an account's Roles Anywhere trust follows its credential, so
   what reads it without the secret (the pick, the dialog) reads the same as
   what signs. A key replacing it drops the trust anchor and profile, and
   settings can't put them on an account that holds a key. */
describe("PATCH /api/accounts/[id] and a Roles Anywhere account's trust", () => {
  it("keeps the trust anchor and profile only beside the Roles Anywhere mark", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { signsThroughRolesAnywhere } = await import("@/lib/domain/clients");
    const trust = {
      region: "eu-west-2",
      trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:trust-anchor/0f7c0b1e-1111-4222-8333-444455556666",
      profileArn: "arn:aws:rolesanywhere:eu-west-2:123456789012:profile/1f7c0b1e-1111-4222-8333-444455556666",
      roleArn: "arn:aws:iam::123456789012:role/afk-bedrock",
    };
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-ra-patch-")), "secret.json");
    writeFileSync(file, JSON.stringify({ rolesAnywhere: "true" }), { mode: 0o600 });
    const a = await createAccount(`Roles Anywhere ${Math.random()}`, file, { provider: "bedrock", providerSettings: trust });
    const patch = async (body: unknown) => {
      const res = await PATCH(new Request(`http://x/api/accounts/${a.id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: a.id }) });
      return { status: res.status, after: (await getAccount(a.id))! };
    };
    expect(signsThroughRolesAnywhere((await getAccount(a.id))!)).toBe(true);

    // An access key replaces it, as the token dialog sends it: no settings at all.
    let r = await patch({ accessKeyId: "AKIAEXAMPLEFIXTURE", secretAccessKey: "fixture-secret" });
    expect(r.status).toBe(200);
    expect(r.after.providerSettings).toEqual({ region: "eu-west-2", roleArn: trust.roleArn });
    expect(signsThroughRolesAnywhere(r.after)).toBe(false);

    // Settings alone can't make a key account read as Roles Anywhere.
    r = await patch({ providerSettings: { ...trust, residency: "in_region" } });
    expect(r.status).toBe(200);
    expect(r.after.providerSettings).toEqual({ region: "eu-west-2", roleArn: trust.roleArn, residency: "in_region" });

    // Roles Anywhere again, with its trust in the same write, as Add account and the token dialog send it.
    r = await patch({ rolesAnywhere: true, providerSettings: trust });
    expect(r.status).toBe(200);
    expect(r.after.providerSettings).toEqual(trust);
    expect(signsThroughRolesAnywhere(r.after)).toBe(true);
  });
});

/* AFK-6738: the replace route takes a Kiro account's new key as it does a
   Foundry one's, keeps its Region and price, and refuses budgets in Kiro's
   own words. */
describe("PATCH /api/accounts/[id] on a Kiro account", () => {
  it("replaces its key in place, and refuses budgets", async () => {
    const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-kiro-patch-")), "secret.json");
    const was = ["ksk", "_", "oldKeyForTheRouteTest", "0001"].join("");
    const next = ["ksk", "_", "newKeyForTheRouteTest", "0002"].join("");
    writeFileSync(file, JSON.stringify({ apiKey: was }), { mode: 0o600 });
    const settings = { region: "eu-central-1", creditPrice: 0.04 };
    const a = await createAccount(`Kiro ${Math.random()}`, file, { provider: "kiro", providerSettings: settings, modelMap: { "claude-opus-5-5": "claude-opus-5.5" } });
    const patch = (body: unknown) => PATCH(new Request(`http://x/api/accounts/${a.id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: a.id }) });

    const res = await patch({ apiKey: next });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(next);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ apiKey: next });
    expect((await getAccount(a.id))!.providerSettings).toEqual(settings);

    const budgets = await patch({ budgets: { daily: 5, weekly: null, monthly: null } });
    expect(budgets.status).toBe(400);
    expect((await budgets.json()).error).toBe("A Kiro account has no budgets: the monthly credits on its seat stop it.");
  });
});

/* AFK-6878: a map changed from Check is stored, and the settings-write record
   names the map before and after, since it decides what each session runs. */
describe("PATCH /api/accounts/[id] modelMap", () => {
  it("stores the map and records it before and after", async () => {
    const before = { sonnet: "eu.anthropic.claude-sonnet-4-5" };
    const a = await createAccount(`Map ${Math.random()}`, `/tokens/m-${Math.random()}.json`, { provider: "bedrock", providerSettings: { region: "eu-west-2" }, modelMap: before });
    const after = { sonnet: "eu.anthropic.claude-sonnet-4-5", opus: "eu.anthropic.claude-opus-4-5" };
    const res = await PATCH(new Request(`http://x/api/accounts/${a.id}`, { method: "PATCH", body: JSON.stringify({ modelMap: { ...after, haiku: " " } }) }), { params: Promise.resolve({ id: a.id }) });
    expect(res.status).toBe(200);
    expect((await getAccount(a.id))!.modelMap).toEqual(after);
    const write = (await listSettingWrites(500)).find((w) => w.what === "account.update" && (w.value as { id?: string } | null)?.id === a.id);
    expect(write?.value).toMatchObject({ shape: true, modelMap: { before, after } });
  });
});

/* AFK-7507: how an account's sessions reach afk's tools is a person's press,
   an Admin at All clients' as the manifest asks, recorded with who and when. */
describe("PATCH /api/accounts/[id] toolsByCommand", () => {
  const ADMIN = { [PERSON_HEADER]: "person:ada" };
  async function account() {
    const n = Math.random();
    return await createAccount(`Tools ${n}`, `/tokens/t-${n}.json`, { provider: "subscription" });
  }
  const patchTools = (id: string, body: unknown, headers: Record<string, string>) =>
    PATCH(new Request(`http://x/api/accounts/${id}`, { method: "PATCH", body: JSON.stringify(body), headers }), { params: Promise.resolve({ id }) });

  it("is off on a new account, and set and recorded by a person's press", async () => {
    const a = await account();
    expect(a.toolsByCommand).toBe(false);
    const res = await patchTools(a.id, { toolsByCommand: true }, ADMIN);
    expect(res.status).toBe(200);
    const listed = ((await res.json()) as { accounts: { id: string; toolsByCommand: boolean }[] }).accounts.find((x) => x.id === a.id);
    expect(listed?.toolsByCommand).toBe(true);
    const write = (await listSettingWrites(50)).find((w) => w.what === "account.update" && (w.value as { id?: string }).id === a.id);
    expect(write?.value).toMatchObject({ id: a.id, toolsByCommand: true });
    expect((await patchTools(a.id, { toolsByCommand: false }, ADMIN)).status).toBe(200);
    expect((await getAccount(a.id))?.toolsByCommand).toBe(false);
  });

  it("refuses a session's, a driver's and a machine's token, and a call no proxy named", async () => {
    const a = await account();
    for (const who of ["runner:abc", "driver:copy.example", "cell:c1", null]) {
      const res = await patchTools(a.id, { toolsByCommand: true }, who ? { [PERSON_HEADER]: who } : {});
      expect(res.status, String(who)).toBe(403);
    }
    expect((await getAccount(a.id))?.toolsByCommand).toBe(false);
  });

  it("refuses a value that isn't true or false", async () => {
    const a = await account();
    expect((await patchTools(a.id, { toolsByCommand: "command" }, ADMIN)).status).toBe(400);
  });
});

/* AFK-8556: an account can be removed while nothing uses it. The route
   names each use that keeps it, as the ⋯ menu does, and refuses every one;
   once removed, it leaves the list and takes no other change. */
describe("PATCH /api/accounts/[id] remove", () => {
  const ADMIN = { [PERSON_HEADER]: "person:ada" };
  const remove = (id: string, headers: Record<string, string> = ADMIN, body: unknown = { remove: true }) =>
    PATCH(new Request(`http://x/api/accounts/${id}`, { method: "PATCH", body: JSON.stringify(body), headers }), { params: Promise.resolve({ id }) });
  // Ends in a digit (AFK-8947): a name ending in "s" takes a bare apostrophe ("Shop 1a2bs' pool"), so a tag
  // that drew a final "s" made the named refusals read other than the test expects, one run in 36.
  const tag = () => `${Math.random().toString(36).slice(2, 9)}0`;

  it("refuses while a pool, a pin, a share or an unended session uses it, naming each, and removes it once none does", async () => {
    const { createClient } = await import("@/lib/store/bound/clients");
    const { createProduct, setTodoAccount } = await import("@/lib/store/bound/products");
    const { createTodo, setTodoState } = await import("@/lib/store/bound/todo-writes");
    const { createSession, setSessionStatus, setSessionSpawnAccount } = await import("@/lib/store/bound/sessions");
    const { setPool } = await import("@/lib/store/bound/pools");
    const { setAccountShare, listAccounts } = await import("@/lib/store/bound/accounts");
    const { BY_HUMAN, BY_PLATFORM } = await import("@/lib/domain/todos");
    const n = tag();
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-remove-")), "token");
    writeFileSync(file, "sk-ant-oat01-DECOY", { mode: 0o600 });
    const a = await createAccount(`Spare ${n}`, file, { provider: "anthropic" });
    const { signInPerson } = await import("@/lib/store/bound/people");
    const ada = await signInPerson({ issuer: "https://idp.example", subject: `ada-${n}`, name: "Ada" });
    const other = await createAccount(`Other ${n}`, `/tokens/o-${n}`, { provider: "anthropic" });
    const client = await createClient(`Acme ${n}`);
    const sharer = await createClient(`Beta ${n}`);
    const product = await createProduct(`Shop ${n}`, { clientId: client.id });
    await setPool({ kind: "product", id: product.id }, [{ accountId: a.id }]);
    const todo = await createTodo(product.id, "pinned work", BY_HUMAN);
    await setTodoAccount(BY_PLATFORM, todo.id, a.id);
    await setAccountShare(a.id, sharer.id, 2);
    const session = await createSession("todo", todo.id, "Do", "do");
    await setSessionSpawnAccount(session.id, a.id);

    const listed = async (id: string) => {
      const { GET } = await import("../route");
      const body = (await (await GET(new Request("http://x/api/accounts"))).json()) as { accounts: { id: string; uses?: unknown }[] };
      return body.accounts.find((x) => x.id === id);
    };
    expect((await listed(a.id))?.uses).toEqual({ pools: [`Shop ${n}`], todos: [todo.ref], shares: [`Beta ${n}`], sessions: 1 });
    expect((await listed(other.id))?.uses).toEqual({});

    const refused = await remove(a.id);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe(
      `Spare ${n} can't be removed while it's used by Shop ${n}'s pool, the pin on ${todo.ref}, a share with Beta ${n} and 1 session not yet ended.`,
    );
    expect((await getAccount(a.id))?.removedAt).toBeFalsy();

    // Each use given up in turn: the last one standing still refuses.
    await setPool({ kind: "product", id: product.id }, [{ accountId: other.id }]);
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await setAccountShare(a.id, sharer.id, 0);
    expect((await (await remove(a.id)).json()).error).toBe(`Spare ${n} can't be removed while it's used by 1 session not yet ended.`);
    await setSessionStatus(session.id, "ended");

    const res = await remove(a.id, { [PERSON_HEADER]: `person:${ada.id}` });
    expect(res.status).toBe(200);
    const { accounts } = (await res.json()) as { accounts: { id: string }[] };
    expect(accounts.some((x) => x.id === a.id)).toBe(false);
    expect((await getAccount(a.id))?.removedAt).toBeTruthy();
    expect(existsSync(file)).toBe(false);
    expect((await listAccounts({ removed: true })).find((x) => x.id === a.id)?.name).toBe(`Spare ${n}`);
    const write = (await listSettingWrites(50)).find((w) => w.what === "account.remove" && (w.value as { id?: string }).id === a.id);
    expect(write).toMatchObject({ person: { id: ada.id, name: "Ada" }, value: { id: a.id, name: `Spare ${n}`, provider: "anthropic" } });

    // Removed, it takes no change, no place in a pool and no pin.
    const rename = await PATCH(new Request(`http://x/api/accounts/${a.id}`, { method: "PATCH", body: JSON.stringify({ name: "Back" }), headers: ADMIN }), { params: Promise.resolve({ id: a.id }) });
    expect(rename.status).toBe(409);
    await expect(setPool({ kind: "product", id: product.id }, [{ accountId: a.id }])).rejects.toThrow(/no account/);
  });

  it("refuses an account in All clients' pool, naming it", async () => {
    const res = await remove("default");
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/can't be removed while it's used by All clients' pool/);
  });

  it("refuses a session's, a driver's and a machine's token, and a body with more than the removal", async () => {
    const a = await createAccount(`Spare ${tag()}`, `/tokens/s-${tag()}`, { provider: "anthropic" });
    for (const who of ["runner:abc", "driver:copy.example", "cell:c1"]) {
      expect((await remove(a.id, { [PERSON_HEADER]: who })).status, who).toBe(403);
    }
    expect((await remove(a.id, ADMIN, { remove: true, name: "x" })).status).toBe(400);
    expect((await remove(a.id, ADMIN, { remove: "yes" })).status).toBe(400);
    expect((await getAccount(a.id))?.removedAt).toBeFalsy();
  });
});
