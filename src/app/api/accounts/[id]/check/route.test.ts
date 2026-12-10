import { describe, expect, it, vi } from "vitest";
import type { CheckReport } from "@/lib/account-check";
import { requestNote, withRequestNote } from "@/lib/request-note";
import { countStatements, inCountedCall } from "@/lib/store/connection";
import { createAccount, getAccount, markCredentialUnreadable, markProviderStop, markTokenRefused, setAccountShare } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { SIGHT_HEADER } from "@/lib/access";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";

/* AFK-1983: the route stamps a refusal from the report's own `refused`, never
   by matching its words, and a sign-in lifts every stamp a turn that ran
   would, the unreadable credential's among them. */
const next = vi.hoisted(() => ({
  report: null as CheckReport | null,
  held: null as Promise<CheckReport> | null,
  calls: 0,
  seen: null as null | (() => void),
}));
vi.mock("@/lib/account-check", () => ({
  checkAccount: async () => {
    next.calls++;
    next.seen?.();
    return next.held ? await next.held : next.report;
  },
}));

const { GET, POST } = await import("./route");

const report = (r: Partial<CheckReport>): CheckReport => ({
  signedIn: false,
  error: null,
  refused: false,
  problems: [],
  rows: [],
  checkedAt: new Date().toISOString(),
  ...r,
});

async function check(id: string, r: Partial<CheckReport>) {
  next.report = report(r);
  const res = await POST(new Request(`http://x/api/accounts/${id}/check`, { method: "POST" }), { params: Promise.resolve({ id }) });
  expect(res.status).toBe(200);
  return (await getAccount(id))!;
}

const fresh = async () => {
  const n = Math.random();
  return await createAccount(`Check ${n}`, `/tokens/check-${n}.token`);
};

describe("POST /api/accounts/[id]/check", () => {
  it("stamps a refusal the report names, whatever its words", async () => {
    const a = await fresh();
    expect((await check(a.id, { error: "Bedrock refused this API key in eu-west-2, and takes it in us-east-1.", refused: true })).tokenRefusedAt).not.toBeNull();
  });

  it("stamps nothing for a failure that isn't a refusal, even one whose words say refused", async () => {
    const a = await fresh();
    expect((await check(a.id, { error: "The test turn failed: refused this connection.", refused: false })).tokenRefusedAt).toBeNull();
  });

  it("lifts every stamp on a sign-in", async () => {
    const a = await fresh();
    await markTokenRefused(a.id);
    await markProviderStop(a.id, "Credit balance is too low.");
    await markCredentialUnreadable(a.id, "its token file is empty");
    const after = await check(a.id, { signedIn: true });
    expect({ refused: after.tokenRefusedAt, stop: after.providerStop, unreadable: after.credentialUnreadable }).toEqual({ refused: null, stop: null, unreadable: null });
  });
});

/* AFK-4711: the sign-in can outlast the door's 15 s cut, so a POST asking to be answered at once is, with the check
   running on after the reply; GET reads it back, and a second POST while it runs joins it. */
describe("POST /api/accounts/[id]/check with background", () => {
  const post = (id: string) =>
    POST(new Request(`http://x/api/accounts/${id}/check`, { method: "POST", body: JSON.stringify({ background: true }) }), { params: Promise.resolve({ id }) });
  const get = async (id: string) => (await (await GET(new Request(`http://x/api/accounts/${id}/check`), { params: Promise.resolve({ id }) })).json()).check;

  it("answers inside the door's cut with a check that never ends", async () => {
    const a = await fresh();
    next.held = new Promise(() => {});
    const started = Date.now();
    const res = await post(a.id);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(res.status).toBe(202);
    expect((await res.json()).check).toMatchObject({ state: "checking" });
    expect(await get(a.id)).toMatchObject({ state: "checking" });
    next.held = null;
  });

  it("stamps the account after the reply, and GET reads the report back; a POST while it runs joins it", async () => {
    const a = await fresh();
    let end!: (r: CheckReport) => void;
    next.held = new Promise((r) => (end = r));
    next.calls = 0;
    await post(a.id);
    await post(a.id);
    expect(next.calls).toBe(1);
    expect((await getAccount(a.id))!.tokenRefusedAt).toBeNull();
    end(report({ refused: true, error: "The key was refused." }));
    await vi.waitFor(async () => expect((await get(a.id)).state).toBe("done"));
    expect((await get(a.id)).report).toMatchObject({ refused: true, error: "The key was refused." });
    expect((await getAccount(a.id))!.tokenRefusedAt).not.toBeNull();
    next.held = null;
  });

  it("runs the check outside the request's note and count, so none of its work is that request's (2.44)", async () => {
    const a = await fresh();
    let end!: (r: CheckReport) => void;
    next.held = new Promise((r) => (end = r));
    const inside: { note: unknown; counted: boolean }[] = [];
    next.seen = () => inside.push({ note: requestNote(), counted: inCountedCall() });
    const note = { statements: 0, bytes: null };
    const { value: res } = await countStatements(() => withRequestNote(note, () => post(a.id)));
    expect(res.status).toBe(202);
    end(report({ signedIn: true }));
    await vi.waitFor(async () => expect((await get(a.id)).state).toBe("done"));
    expect(inside).toEqual([{ note: undefined, counted: false }]);
    next.seen = null;
    next.held = null;
  });

  it("reads null for an account never checked, and 404 for no account", async () => {
    const a = await fresh();
    expect(await get(a.id)).toBeNull();
    const res = await GET(new Request("http://x/api/accounts/none/check"), { params: Promise.resolve({ id: "none" }) });
    expect(res.status).toBe(404);
  });
});

/** Proof session, a proof's steps on staging's fixture board (AFK-13307): an account a client of its sight may run on, and no other. */
describe("POST /api/accounts/[id]/check as Proof session (AFK-13307)", () => {
  it("checks an account a client of its sight may run on, and refuses one none may", async () => {
    const client = await createClient(`Proof check ${Math.random()}`);
    const shared = await fresh();
    const elsewhere = await fresh();
    await setAccountShare(shared.id, client.id, 1);
    const headers = { [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: { [client.id]: "admin" }, products: {} }), [PRESSED_BY_HEADER]: "AFK-9601" };
    const post = (id: string) => POST(new Request(`http://x/api/accounts/${id}/check`, { method: "POST", headers }), { params: Promise.resolve({ id }) });
    next.report = report({ signedIn: true });
    const before = next.calls;
    expect((await post(shared.id)).status).toBe(200);
    const refused = await post(elsewhere.id);
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([403, "afk refused this request: Proof session checks only an account a fixture client may run on."]);
    expect(next.calls - before).toBe(1);
  });
});

/** Proof session's read of how a background Check ends (AFK-13737): held to the same accounts as its Check, ahead of the memo. */
describe("GET /api/accounts/[id]/check as Proof session (AFK-13737)", () => {
  const proofOver = (clientId: string) => ({ [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: { [clientId]: "admin" }, products: {} }), [PRESSED_BY_HEADER]: "AFK-13737" });
  const get = (id: string, headers: Record<string, string> = {}) => GET(new Request(`http://x/api/accounts/${id}/check`, { headers }), { params: Promise.resolve({ id }) });

  it("reads the end of a Check its steps started on an account a client of its sight may run on", async () => {
    const client = await createClient(`Proof read ${Math.random()}`);
    const shared = await fresh();
    await setAccountShare(shared.id, client.id, 1);
    const headers = proofOver(client.id);
    let end!: (r: CheckReport) => void;
    next.held = new Promise((r) => (end = r));
    const started = await POST(new Request(`http://x/api/accounts/${shared.id}/check`, { method: "POST", headers, body: JSON.stringify({ background: true }) }), { params: Promise.resolve({ id: shared.id }) });
    expect(started.status).toBe(202);
    end(report({ signedIn: true }));
    await vi.waitFor(async () => expect(((await (await get(shared.id, headers)).json()) as { check: { state: string } }).check.state).toBe("done"));
    const res = await get(shared.id, headers);
    expect([res.status, ((await res.json()) as { check: { report: CheckReport } }).check.report.signedIn]).toEqual([200, true]);
    next.held = null;
  });

  it("refuses an account no client of its sight may run on, even where a person's read has filled the memo", async () => {
    const client = await createClient(`Proof read ${Math.random()}`);
    const elsewhere = await fresh();
    await check(elsewhere.id, { signedIn: true });
    // A person's read, which the memo keeps by URL.
    expect((await get(elsewhere.id)).status).toBe(200);
    const refused = await get(elsewhere.id, proofOver(client.id));
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([403, "afk refused this request: Proof session reads only the check of an account a fixture client may run on."]);
  });
});
