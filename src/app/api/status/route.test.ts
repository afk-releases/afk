import { describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { withRequestNote, type RequestNote } from "@/lib/request-note";
import { log } from "@/lib/log";
import type { AppStatus, QueueStatus } from "@/lib/domain/chrome-status";

let queue: QueueStatus;
// The ready sweep's last tick, as the test sets it: the read only carries it.
vi.mock("@/lib/ready-sweep", async (actual) => ({
  ...(await actual<typeof import("@/lib/ready-sweep")>()),
  currentQueueStatus: async () => queue,
}));

const { GET } = await import("./route");

const tag = () => Math.random().toString(36).slice(2);

function quiet(): QueueStatus {
  return { cells: [], live: 0, queued: 0, stalledOn: [], heldForAccount: [], heldForAccountProducts: [], products: [], held: [] };
}

async function read(headers: Record<string, string> = {}): Promise<AppStatus> {
  const res = await GET(new Request(`http://x/api/status?t=${tag()}`, { headers }));
  expect(res.status).toBe(200);
  return (await res.json()) as AppStatus;
}

/* AFK-4045: the account hold names work by ref, so a person is sent only the refs on products they see. */
describe("GET /api/status's account hold (AFK-4045)", () => {
  it("sends a Member of one client none of the other's account-held refs, and an Admin at All them all", async () => {
    const globex = await createClient(`Globex ${tag()}`);
    const acme = await createClient(`Acme ${tag()}`);
    const mine = await createProduct(`Website ${tag()}`, { clientId: globex.id });
    const theirs = await createProduct(`Till ${tag()}`, { clientId: acme.id });
    queue = {
      ...quiet(),
      heldForAccount: ["MINE-1", "THEIRS-1", "MINE-2"],
      heldForAccountProducts: [mine.id, theirs.id, mine.id],
    };
    const tom = {
      [SIGHT_HEADER]: JSON.stringify({ all: null, clients: { [globex.id]: "member" }, products: { [mine.id]: "member" } }),
      [PERSON_HEADER]: "person:tom",
    };
    const ann = { [SIGHT_HEADER]: JSON.stringify({ all: "admin", clients: {}, products: {} }), [PERSON_HEADER]: "person:ann" };

    const toTom = (await read(tom)).queue;
    expect(toTom.heldForAccount).toEqual(["MINE-1", "MINE-2"]);
    expect(toTom.heldForAccountProducts).toEqual([mine.id, mine.id]);

    const toAnn = (await read(ann)).queue;
    expect(toAnn.heldForAccount).toEqual(["MINE-1", "THEIRS-1", "MINE-2"]);
    expect(toAnn.heldForAccountProducts).toEqual([mine.id, theirs.id, mine.id]);
  });

  it("names a reader below All none where the queue carries no products, as a sweep of the release before left it", async () => {
    const client = await createClient(`Globex ${tag()}`);
    const mine = await createProduct(`Website ${tag()}`, { clientId: client.id });
    queue = { ...quiet(), heldForAccount: ["MINE-1"], heldForAccountProducts: undefined };
    const viewer = {
      [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [mine.id]: "viewer" } }),
      [PERSON_HEADER]: "person:vic",
    };
    expect((await read(viewer)).queue.heldForAccount).toEqual([]);
  });
});

/* AFK-14304: a Guest and nothing more reads their Guest clients by name, and nothing of the installation's. */
describe("GET /api/status for a Guest (AFK-14304)", () => {
  it("names their Guest client alone, none of its products, and no count, ref or cell of the board's", async () => {
    const acme = await createClient(`Acme ${tag()}`);
    const globex = await createClient(`Globex ${tag()}`);
    const shop = await createProduct(`Shop ${tag()}`, { clientId: acme.id });
    queue = { ...quiet(), live: 3, queued: 5, heldForAccount: ["SHOP-1"], heldForAccountProducts: [shop.id] };
    const maria = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: {}, guest: [acme.id] }), [PERSON_HEADER]: "person:maria" };
    const got = await read(maria);
    expect(got.nav.clients.map((c) => [c.id, c.products])).toEqual([[acme.id, []]]);
    expect(got.nav.clients.some((c) => c.id === globex.id)).toBe(false);
    expect([got.refPrefixes, got.queue, got.liveHere, got.release, got.limits]).toEqual([[], quiet(), undefined, null, []]);
  });
});

/* AFK-11001: a whole read names each of its reads, so the hub's log says which one set its time. */
describe("GET /api/status's parts (AFK-11001)", () => {
  const READS = [
    "listProductsWithContext",
    "listClients",
    "chromeInbox",
    "knownTodoPrefixes",
    "release",
    "currentQueueStatus",
    "workingCount",
    "limitStatuses",
    "accountBudgetStatuses",
    "demoCuesFor",
    "explorationsWaitingOn",
  ];

  it("times each of its eleven reads as a part, the gauges' reads under limitStatuses, and logs the look that computed them", async () => {
    queue = quiet();
    // A product made just now moves the memo's reads, so this look reads whole.
    await createProduct(`Parts ${tag()}`, { clientId: (await createClient(`Initech ${tag()}`)).id });
    const info = vi.spyOn(log, "info");
    try {
      const note: RequestNote = { statements: 0, bytes: null, id: "req-parts" };
      const res = await withRequestNote(note, () => GET(new Request(`http://x/api/status?t=${tag()}`)));
      expect(res.status).toBe(200);
      expect(note.memo).toBe("computed");
      const names = [...(note.parts?.keys() ?? [])];
      expect(names[0]).toBe("inbox summary beside");
      expect(names.filter((n) => n !== "inbox summary beside" && !n.includes("/"))).toEqual(READS);
      expect(names).toEqual(expect.arrayContaining(["limitStatuses/gauges", "limitStatuses/gauges/books", "limitStatuses/gauges/latest", "limitStatuses/pools", "limitStatuses/guard", "limitStatuses/holds"]));
      for (const name of READS) expect(note.parts!.get(name)!.ms, name).toBeGreaterThanOrEqual(0);
      // The products' read sends a statement of its own, counted on its part and not on the reads beside it.
      expect(note.parts!.get("listProductsWithContext")!.statements).toBeGreaterThanOrEqual(1);
      const lines = info.mock.calls.filter(([module]) => module === "status-parts").map(([, message]) => String(message));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^status parts computed, a first look by nobody, in [\d,]+ ms over \d+ statements, request req-parts: inbox summary beside /);
      expect(lines[0]).toMatch(/listProductsWithContext [\d,]+ ms \(\d+ statements?, [\d,]+ ms in flight, \d+ behind\)/);
    } finally {
      info.mockRestore();
    }
  });

  it("logs no parts for a look the memo answered", async () => {
    queue = quiet();
    const url = `http://x/api/status?t=${tag()}`;
    await withRequestNote({ statements: 0, bytes: null }, () => GET(new Request(url)));
    const info = vi.spyOn(log, "info");
    try {
      const note: RequestNote = { statements: 0, bytes: null };
      await withRequestNote(note, () => GET(new Request(url)));
      expect(note.memo).toBe("answered");
      expect(info.mock.calls.filter(([module]) => module === "status-parts")).toEqual([]);
    } finally {
      info.mockRestore();
    }
  });
});
