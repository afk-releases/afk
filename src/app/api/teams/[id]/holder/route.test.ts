import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInOnHub } from "@/lib/hub-sign-in";
import { createClient } from "@/lib/store/bound/clients";
import { grantRole, listPendingGuests } from "@/lib/store/bound/roles";
import { createTeam, getTeam } from "@/lib/store/bound/teams";
import type { Sight } from "@/lib/sight";
import { PUT as HOLDER } from "./route";

/*
 * A team's holder named only while what the press saw still stands
 * (AFK-14974): `from`, a person's id, `pending:<id>` for one named before
 * sign-in, or null for nobody. A change made first answers 409 naming whom
 * the team is with now, and writes nothing; a write with no `from`, as a
 * caller before it sends, writes whatever stands.
 */

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "ada" }]));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Acme: Sam an Admin, Jo and Priya Members, and a team nobody holds. */
async function board() {
  const client = await createClient(`Acme ${Math.random().toString(36).slice(2, 8)}`);
  const signIn = async (subject: string, name: string) => {
    const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
    return { id: p.id, name: p.name };
  };
  const [ada, sam, jo, priya] = await Promise.all([signIn("ada", "Ada Okafor"), signIn("sam", "Sam Okafor"), signIn("jo", "Jo Bell"), signIn("priya", "Priya Shah")]);
  const atClient = { kind: "client" as const, id: client.id };
  await grantRole({ personId: sam.id, scope: atClient, role: "admin", by: ada });
  for (const p of [jo, priya]) await grantRole({ personId: p.id, scope: atClient, role: "member", by: ada });
  const team = await createTeam({ clientId: client.id, name: "Brand and content", people: [], holderPersonId: null, productIds: [], by: sam });
  const asSam: { sight: Sight; person: string } = { sight: { all: null, clients: { [client.id]: "admin" }, products: {} }, person: sam.id };
  return { client, team, sam, jo, priya, asSam };
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const put = (teamId: string, as: { sight: Sight; person: string }, body: unknown) =>
  HOLDER(
    new Request(`http://afk/api/teams/${teamId}/holder`, { method: "PUT", headers: { [SIGHT_HEADER]: JSON.stringify(as.sight), [PERSON_HEADER]: `person:${as.person}` }, body: JSON.stringify(body) }),
    ctx(teamId),
  );
const answer = async (res: Response) => ({ status: res.status, ...((await res.json()) as { error?: string; holder?: { id: string; name: string } | null }) });
const pendingOf = async (teamId: string) => (await listPendingGuests()).filter((e) => e.teamId === teamId && e.asHolder);

describe("a team's holder, named from what the press saw (AFK-14974)", () => {
  it("names Jo over nobody, and answers whom it is with", async () => {
    const b = await board();
    const res = await answer(await put(b.team.id, b.asSam, { holderId: b.jo.id, from: null }));
    expect([res.status, res.holder]).toEqual([200, { id: b.jo.id, name: "Jo Bell" }]);
    expect((await getTeam(b.team.id))?.holder?.id).toBe(b.jo.id);
  });

  it("refuses a pick over nobody once Priya was named first, naming her, and writes nothing", async () => {
    const b = await board();
    await put(b.team.id, b.asSam, { holderId: b.priya.id, from: null });
    const res = await answer(await put(b.team.id, b.asSam, { holderId: b.jo.id, from: null }));
    expect(res).toEqual({ status: 409, error: "Priya Shah holds Brand and content now.", holder: { id: b.priya.id, name: "Priya Shah" } });
    expect((await getTeam(b.team.id))?.holder?.id).toBe(b.priya.id);
  });

  it("refuses a pick over Jo once the team went back to nobody", async () => {
    const b = await board();
    await put(b.team.id, b.asSam, { holderId: b.jo.id });
    await put(b.team.id, b.asSam, { holderId: null, from: b.jo.id });
    const res = await answer(await put(b.team.id, b.asSam, { holderId: b.priya.id, from: b.jo.id }));
    expect(res).toEqual({ status: 409, error: "Nobody holds Brand and content now.", holder: null });
    expect((await getTeam(b.team.id))?.holder).toBeNull();
  });

  it("refuses a pick over nobody once someone not in afk yet was named, keeping them, and takes them back on a pick made over them", async () => {
    const b = await board();
    const named = await answer(await put(b.team.id, b.asSam, { pending: { name: "Maria Costa", email: "maria@acme.example" }, from: null }));
    const [entry] = await pendingOf(b.team.id);
    expect(named.holder).toEqual({ id: `pending:${entry.id}`, name: "Maria Costa" });
    const over = await answer(await put(b.team.id, b.asSam, { holderId: b.jo.id, from: null }));
    expect(over).toEqual({ status: 409, error: "Maria Costa holds Brand and content now.", holder: { id: `pending:${entry.id}`, name: "Maria Costa" } });
    expect(await pendingOf(b.team.id)).toHaveLength(1);
    // Someone else not in afk yet, named over nobody, is refused the same way.
    const again = await answer(await put(b.team.id, b.asSam, { pending: { name: "Nia Ade", email: "nia@acme.example" }, from: null }));
    expect([again.status, (await pendingOf(b.team.id)).map((e) => e.name)]).toEqual([409, ["Maria Costa"]]);
    // A pick made over Maria takes her entry back.
    expect((await answer(await put(b.team.id, b.asSam, { holderId: b.jo.id, from: `pending:${entry.id}` }))).status).toBe(200);
    expect([(await getTeam(b.team.id))?.holder?.id, await pendingOf(b.team.id)]).toEqual([b.jo.id, []]);
  });

  it("writes whatever stands where the press says no `from`, as a caller before AFK-14974 does", async () => {
    const b = await board();
    await put(b.team.id, b.asSam, { holderId: b.priya.id });
    expect((await put(b.team.id, b.asSam, { holderId: b.jo.id })).status).toBe(200);
    expect((await getTeam(b.team.id))?.holder?.id).toBe(b.jo.id);
  });

  it("refuses a `from` that is neither an id nor null", async () => {
    const b = await board();
    expect((await put(b.team.id, b.asSam, { holderId: b.jo.id, from: 4 })).status).toBe(400);
  });
});
