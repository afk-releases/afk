// Who the user menu says you are (AFK-978, AFK-1036): the person the proxy
// named, from the store. On a hub, the door's verified sign-in, with Sign
// out to the door's logout; on a Mac its one person with the tailnet's
// display name over the login, and no Sign out.

import { afterEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  people: new Map<string, { id: string; name: string; email: string | null }>(),
  identities: new Map<string, { issuer: string; subject: string }[]>(),
  mac: { id: "p-mac" },
}));
vi.mock("./store/bound/people", () => ({
  getPerson: async (id: string) => store.people.get(id) ?? null,
  personIdentities: async (id: string) => store.identities.get(id) ?? [],
}));
vi.mock("./people", () => ({
  TAILNET_ISSUER: "tailnet",
  MAC_ISSUER: "mac",
  macPerson: async () => ({ id: store.mac.id, name: store.people.get(store.mac.id)?.name ?? "" }),
}));

// Your roles (AFK-1037) are `people-view.ts`'s, tested there and in roles.test.ts.
const ROLES = { roles: [{ role: "admin", scope: "All clients" }], from: "mac", provider: null, readAt: null };
vi.mock("./people-view", () => ({ yourRoles: async () => ROLES }));

import { DOOR_LOGOUT, whoYouAre } from "./you";

function person(id: string, name: string, email: string | null, identities: { issuer: string; subject: string }[]) {
  store.people.set(id, { id, name, email });
  store.identities.set(id, identities);
}

afterEach(() => {
  store.people.clear();
  store.identities.clear();
});

describe("whoYouAre", () => {
  it("on a hub, is the person the door's token named, by name over email, with Sign out", async () => {
    person("p-ada", "Ada Lovelace", "ada@example.com", [{ issuer: "https://idp", subject: "ada" }]);
    expect(await whoYouAre("person:p-ada", true)).toEqual({ id: "p-ada", name: "Ada Lovelace", signIn: "ada@example.com", signOut: DOOR_LOGOUT, roles: ROLES });
    expect(DOOR_LOGOUT).toBe("/oauth2/logout");
  });

  it("on a hub, never names a machine's verdict as a person", async () => {
    expect(await whoYouAre("runner:s1", true)).toMatchObject({ id: null, name: "Signed in" });
  });

  it("on a Mac, is its one person, the tailnet's display name over the login, with no Sign out", async () => {
    person("p-mac", "Avery Quinn", "avery@github", [{ issuer: "tailnet", subject: "avery@github" }]);
    const you = { id: "p-mac", name: "Avery Quinn", signIn: "avery@github", signOut: null, roles: ROLES };
    expect(await whoYouAre("person:p-mac", false)).toEqual(you);
    // Whoever reaches a Mac is its person, named by the proxy or not.
    expect(await whoYouAre(null, false)).toEqual(you);
  });

  it("on a Mac with no tailnet owner and no AFK_USER, is the macOS account afk runs as", async () => {
    person("p-mac", "Avery Quinn", null, [{ issuer: "mac", subject: "avery" }]);
    expect(await whoYouAre("person:p-mac", false)).toEqual({ id: "p-mac", name: "Avery Quinn", signIn: "on this Mac", signOut: null, roles: ROLES });
  });
});
