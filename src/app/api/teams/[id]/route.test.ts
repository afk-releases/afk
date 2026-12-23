import { describe, expect, it } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { signInPerson } from "@/lib/store/bound/people";
import { createTeam, teamStalls } from "@/lib/store/bound/teams";
import { fileHold } from "@/lib/store/bound/todo-writes";
import { checkStalls } from "@/lib/requests/stall-check";
import type { TodoRequest } from "@/lib/domain/requests";
import type { Sight } from "@/lib/sight";
import { PATCH } from "./route";

/*
 * A never-met team's *Book a first conversation?* line (AFK-14974): it
 * stands only while no conversation is booked ahead. Setting the next
 * conversation takes it away at once, and the next daily check puts it
 * back once the booked date passes with nothing filed.
 */

const DAY = 86_400_000;

/** Acme: a team nobody has met, with one open request on its shop's list, and Sam who steers there. */
async function board() {
  const tag = Math.random().toString(36).slice(2, 8);
  const client = await createClient(`Acme ${tag}`);
  const shop = await createProduct(`Shop ${tag}`, { clientId: client.id });
  const sam = await signInPerson({ issuer: "https://idp.example", subject: `sam-${tag}`, name: "Sam Okafor" });
  const team = await createTeam({ clientId: client.id, name: "Identity and access", people: [], holderPersonId: sam.id, productIds: [], by: null });
  await fileHold({
    productId: shop.id,
    hold: "request",
    title: "Which group should shop staff sign in through?",
    body: "",
    action: null,
    check: null,
    request: { teamId: team.id, kind: "know", need: "The group", why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null } satisfies TodoRequest,
    filedBy: { creator: "agent", sessionId: null },
    forTodos: [],
  });
  const sight: Sight = { all: null, clients: { [client.id]: "admin" }, products: {} };
  return { team, sam, sight };
}

const lines = async (teamId: string) => ((await teamStalls([teamId])).get(teamId) ?? []).map((s) => s.key);

describe("a never-met team's first conversation (AFK-14974)", () => {
  it("takes the line away the moment a date is set, and the check puts it back once that date passes with nothing filed", async () => {
    const b = await board();
    await checkStalls(new Date());
    expect(await lines(b.team.id)).toEqual(["kickoff"]);
    const friday = new Date(Date.now() + 2 * DAY).toISOString();
    const req = new Request(`http://afk/api/teams/${b.team.id}`, { method: "PATCH", headers: { [SIGHT_HEADER]: JSON.stringify(b.sight), [PERSON_HEADER]: `person:${b.sam.id}` }, body: JSON.stringify({ nextConversationAt: friday }) });
    expect((await PATCH(req, { params: Promise.resolve({ id: b.team.id }) })).status).toBe(200);
    expect(await lines(b.team.id)).toEqual([]);
    // While the date is ahead, the check asks nothing.
    await checkStalls(new Date(Date.now() + DAY));
    expect(await lines(b.team.id)).toEqual([]);
    // Past it, with nothing filed, the line is back.
    await checkStalls(new Date(Date.now() + 3 * DAY));
    expect(await lines(b.team.id)).toContain("kickoff");
  });
});
