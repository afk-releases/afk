import { describe, expect, it, vi } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import type { ReleaseGroup, ReleasesPayload, ReleaseTodos, VersionGroup, VersionRow, VersionsAcrossPayload, VersionsPayload } from "@/lib/domain/releases";

/**
 * afk's own release row is the installation's (AFK-1723): on a hub it
 * carries the train's builds and proof and every hosted cell, so only an
 * Admin at All clients is sent it, on the product's Releases, on Releases
 * across products, and on the move it opens. Anyone else reads afk's other
 * rows as before. So with the release train's group of versions (AFK-5513),
 * and a version of it opened.
 */
const fixture = vi.hoisted(() => ({ productId: "", builds: 1 }));

/** A stored Delivery on public's step, as the kept reading words it before any reader's cut (AFK-14586). */
const STORED = { key: "card", label: "your approval", mark: "you" as const, card: "questions:q1", approval: "stored" as const };

/** The stored Delivery's gate as a move's sheet carries it, and a rollback waiting on the ops manager and a Production approver (AFK-14591). */
const SHEET_CARD = { ...STORED, reading: "your approval", lines: [], overridable: false, override: null };
const EVALUATED = { deliveryId: "d4", version: "v1", from: "v2", at: "2026-12-20T12:00:00.000Z", by: "afk", state: "waits on the ops manager's call and your approval", onApproval: true, why: null };

const group = (key: string, places: string[]): ReleaseGroup => ({
  key,
  heading: key,
  places: places.map((label) => ({ key: label, label, line: "", health: null, url: null })),
  rows: [
    {
      key: key === "afk-release" ? "afk" : `chain:${key}`,
      name: key,
      line: null,
      repo: key,
      chain: key === "afk-release" ? null : key,
      takes: [key],
      places: places.map((name) => ({ name, target: null, carries: { by: "none" as const } })),
      cells: places.map((label) => ({ version: `v-${label}`, commit: false, at: null, line: label === "cells" ? "a-hosted-cell" : null, empty: null, building: null })),
      moves: places.slice(1).map(() => ({ version: "next", commit: false, gates: [{ key: "proof", label: key === "afk-release" ? "the train proving" : "a soak", mark: "under-way" as const }, ...(key === "public" ? [STORED] : [])], quiet: null, reason: null, deliveryId: null })),
      waitsOnYou: key === "public",
      onTheWay: true,
    },
  ],
});

vi.mock("@/lib/releases-read", async (actual) => {
  const real = await actual<typeof import("@/lib/releases-read")>();
  const read = async (id: string): Promise<ReleasesPayload | null> =>
    id === fixture.productId
      ? {
          productId: id,
          productName: "afk",
          source: "chains",
          placed: true,
          groups: [group("afk-release", ["Workshop", "hub", "cells"]), group("public", ["Workshop", "public"])],
          environmentError: null,
          serves: [],
        }
      : null;
  return {
    ...real,
    // The pages read it kept (AFK-2270), the move sheet afresh: both stand in for the read.
    readReleases: read,
    releasesNow: read,
    readMove: async (id: string, row: string) => (id === fixture.productId ? { row, gates: ["the train's proof"] } : null),
    moveNow: async (id: string, row: string) => (id === fixture.productId ? { row, gates: [SHEET_CARD], rollbacks: [EVALUATED] } : null),
  };
});

const version = (repo: string, sha: string): VersionRow => {
  const rung = { state: "done" as const, at: "2026-11-08T10:00:00.000Z", until: null, line: null };
  const absent = { state: "absent" as const, at: null, until: null, line: null };
  return { key: `${repo}@${sha}`, repo, sha, at: rung.at, carries: 2, rungs: { built: rung, staging: absent, production: rung, released: absent }, stands: "In production", tone: "moving" };
};
// The train's builds, newest first: the first is `a…`, and every fifth refused (AFK-9410).
const builds = (n: number): VersionRow[] =>
  Array.from({ length: n }, (_, i) => ({ ...version("afk", i === 0 ? "a".repeat(40) : i.toString(16).padStart(40, "c")), tone: i % 5 === 4 ? ("refused" as const) : ("moving" as const) }));
const versionGroups = (): VersionGroup[] => [
  { name: "afk", train: true, versions: builds(fixture.builds) },
  { name: "public", train: false, versions: [version("site", "b".repeat(40))] },
];

vi.mock("@/lib/versions-read", async (actual) => {
  const real = await actual<typeof import("@/lib/versions-read")>();
  const read = async (id: string): Promise<VersionsPayload | null> =>
    id === fixture.productId ? { view: "versions", productId: id, productName: "afk", groups: versionGroups(), placed: true } : null;
  return {
    ...real,
    versionsNow: read,
    keptVersions: read,
    // A release's todos by its key, and a commit resolved to its release, as the kept list would answer them (AFK-12339).
    releaseTodosNow: async (id: string, key: string): Promise<ReleaseTodos | null> =>
      id === fixture.productId && /^(afk|site)@/.test(key) ? { view: "todos", key, train: key.startsWith("afk@"), todos: [{ ref: "AFK-1", title: "A todo", kind: "bug", sha: "d".repeat(40), landedAt: null }] } : null,
    versionsOpenedNow: async (id: string, commit: string): Promise<VersionsPayload | null> => {
      const groups = versionGroups();
      const at = groups.find((g) => g.versions.some((v) => v.sha === commit));
      if (id !== fixture.productId || !at) return null;
      return { view: "versions", productId: id, productName: "afk", groups, placed: true, opened: { group: at.name, key: at.versions.find((v) => v.sha === commit)!.key, marked: null, todos: [] } };
    },
  };
});

const { createProduct } = await import("@/lib/store/bound/products");
const { GET } = await import("./route");
const { GET: MOVE } = await import("./move/route");
const { GET: ACROSS } = await import("../../../releases/route");

const afk = await createProduct(`afk ${Math.random().toString(36).slice(2, 8)}`);
fixture.productId = afk.id;

const as = (sight: object) => ({ [SIGHT_HEADER]: JSON.stringify({ clients: {}, products: {}, ...sight }), [PERSON_HEADER]: "person:someone" });
const viewer = as({ all: null, products: { [afk.id]: "viewer" } });
const memberAll = as({ all: "member" });
const adminAll = as({ all: "admin" });
const ctx = { params: Promise.resolve({ id: afk.id }) };

async function releases(headers: Record<string, string>): Promise<ReleasesPayload> {
  const res = await GET(new Request(`http://afk.test/api/products/${afk.id}/releases`, { headers }), ctx);
  expect(res.status).toBe(200);
  return (await res.json()) as ReleasesPayload;
}

describe("afk's release row on Releases", () => {
  it("reaches only an Admin at All clients: a Viewer on afk alone sees no cells place", async () => {
    const theirs = await releases(viewer);
    expect(theirs.groups.map((g) => g.key)).toEqual(["public"]);
    expect(theirs.groups.flatMap((g) => g.places.map((p) => p.key))).not.toContain("cells");
    expect(JSON.stringify(theirs)).not.toContain("a-hosted-cell");
    expect((await releases(memberAll)).groups.map((g) => g.key)).toEqual(["public"]);
    expect((await releases(adminAll)).groups.map((g) => g.key)).toEqual(["afk-release", "public"]);
    // A Mac's person, who carries no sight of their own, reads it whole.
    expect((await releases({})).groups.map((g) => g.key)).toEqual(["afk-release", "public"]);
  });

  it("leaves the train's versions out of Releases across products for anyone else", async () => {
    const across = async (headers: Record<string, string>) => {
      const res = await ACROSS(new Request(`http://afk.test/api/releases?product=${afk.id}`, { headers }));
      expect(res.status).toBe(200);
      return (await res.json()) as VersionsAcrossPayload;
    };
    expect((await across(viewer)).rows[0].version?.repo).toBe("site");
    expect(JSON.stringify(await across(viewer))).not.toContain("a".repeat(40));
    expect((await across(adminAll)).rows[0].version?.repo).toBe("afk");
  });

  it("sends the train's group of versions only to an Admin at All clients", async () => {
    const versions = async (headers: Record<string, string>) => {
      const res = await GET(new Request(`http://afk.test/api/products/${afk.id}/releases?versions=1`, { headers }), ctx);
      expect(res.status).toBe(200);
      return (await res.json()) as VersionsPayload;
    };
    expect((await versions(viewer)).groups.map((g) => g.name)).toEqual(["public"]);
    expect((await versions(adminAll)).groups.map((g) => g.name)).toEqual(["afk", "public"]);
  });

  it("answers the release before's ?version= as not found, which its drawer reads as the version gone (AFK-12340)", async () => {
    const res = await GET(new Request(`http://afk.test/api/products/${afk.id}/releases?version=${"a".repeat(40)}`, { headers: adminAll }), ctx);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });

  it("pages each group's versions under the chip asked, counting the whole window, so the answer stays flat however many builds it holds (AFK-9410)", async () => {
    const versions = async (ask: string, headers: Record<string, string> = adminAll) => {
      const res = await GET(new Request(`http://afk.test/api/products/${afk.id}/releases?versions=1${ask}`, { headers }), ctx);
      expect(res.status).toBe(200);
      const text = await res.text();
      return { body: JSON.parse(text) as VersionsPayload, bytes: text.length };
    };
    try {
      fixture.builds = 250;
      const first = (await versions("")).body.groups[0];
      expect(first.versions).toHaveLength(100);
      expect(first.versions[0].sha).toBe("a".repeat(40));
      expect(first.counts).toEqual({ all: 250, moving: 200, refused: 50, released: 0 });
      expect(first.more).toBe(150);
      const two = (await versions("&shown=200")).body.groups[0];
      expect([two.versions.length, two.more]).toEqual([200, 50]);
      // A count that isn't a whole page asks for the page that holds it, and one past any window for the first.
      expect((await versions("&shown=150")).body.groups?.[0].versions).toHaveLength(200);
      expect((await versions("&shown=250")).body.groups[0].more).toBe(0);
      expect((await versions("&shown=1e9")).body.groups[0].versions).toHaveLength(100);
      const refused = (await versions("&show=refused")).body.groups[0];
      expect(refused.versions.every((v) => v.tone === "refused")).toBe(true);
      expect([refused.versions.length, refused.more, refused.counts?.all]).toEqual([50, 0, 250]);
      expect((await versions("&show=nonsense")).body.groups[0].versions).toHaveLength(100);
      // A group of a few is whole, with nothing older.
      expect((await versions("")).body.groups[1]).toMatchObject({ name: "public", more: 0, counts: { all: 1 } });
      // The train's group and its counts still go only to an Admin at All clients.
      expect((await versions("", viewer)).body.groups.map((g) => g.name)).toEqual(["public"]);
      // Ten times the builds, the same bytes but for the counts' digits.
      const small = (await versions("")).bytes;
      fixture.builds = 2500;
      expect((await versions("")).bytes - small).toBeLessThan(20);
    } finally {
      fixture.builds = 1;
    }
  });

  it("sends a release's todos, and a release ?v= opens, of the train's group only to an Admin at All clients (AFK-12339)", async () => {
    const ask = async (q: string, headers: Record<string, string>) => {
      const res = await GET(new Request(`http://afk.test/api/products/${afk.id}/releases?versions=1&${q}`, { headers }), ctx);
      return { status: res.status, body: (await res.json()) as Partial<ReleaseTodos> & Partial<Omit<VersionsPayload, "view">> & { error?: string } };
    };
    const release = `todos=afk@${"a".repeat(40)}`;
    const todos = [await ask(release, viewer), await ask(release, adminAll), await ask(`todos=site@${"b".repeat(40)}`, viewer), await ask("todos=nothing", adminAll)];
    expect(todos.map((t) => [t.status, t.body])).toMatchObject([
      [200, { error: "not found" }],
      [200, { view: "todos", train: true, todos: [{ ref: "AFK-1" }] }],
      [200, { view: "todos", train: false }],
      [404, { error: "not found" }],
    ]);

    // A commit opens its release in the list the person is sent, and none in a group they aren't.
    const train = `v=${"a".repeat(40)}`;
    const opened = [await ask(train, viewer), await ask(train, adminAll), await ask(`v=${"b".repeat(40)}`, viewer), await ask(`v=${"e".repeat(40)}`, adminAll)];
    expect(opened.map((o) => [o.status, o.body])).toMatchObject([
      [200, { error: "not found" }],
      [200, { opened: { group: "afk", key: `afk@${"a".repeat(40)}` } }],
      [200, { opened: { group: "public" }, groups: [{ name: "public" }] }],
      [404, { error: "not found" }],
    ]);
    try {
      // A release past the first page widens the page to hold it, under the chip asked for.
      fixture.builds = 250;
      const deep = (180).toString(16).padStart(40, "c");
      expect((await ask(`v=${deep}`, adminAll)).body.groups?.[0].versions).toHaveLength(200);
      expect((await ask(`v=${deep}&show=refused`, adminAll)).body.groups?.[0].versions).toHaveLength(50);
    } finally {
      fixture.builds = 1;
    }
  });

  it("opens its move only for an Admin at All clients, and answers anyone else as though nothing waited", async () => {
    const move = async (row: string, headers: Record<string, string>) =>
      MOVE(new Request(`http://afk.test/api/products/${afk.id}/releases/move?row=${row}&index=0`, { headers }), ctx);
    expect((await move("afk", viewer)).status).toBe(404);
    expect((await move("afk", memberAll)).status).toBe(404);
    expect((await move("afk", adminAll)).status).toBe(200);
    expect((await move("chain:public", viewer)).status).toBe(200);
  });
});

describe("whose approval Releases names (AFK-14586)", () => {
  const card = (r: ReleasesPayload) => r.groups.find((g) => g.key === "public")!.rows[0].moves[0].gates.find((g) => g.key === "card");

  it("names the Production approvers to anyone on a hub who isn't one, a machine included, and your approval on a Mac", async () => {
    vi.stubEnv("AFK_HUB", "1");
    try {
      for (const headers of [viewer, { [SIGHT_HEADER]: JSON.stringify({ all: "member", clients: {}, products: {} }), [PERSON_HEADER]: "driver:stg" }]) {
        const r = await releases(headers);
        expect(card(r)).toEqual({ ...STORED, label: "the Production approvers' approval", mark: "under-way" });
        expect(r.groups.find((g) => g.key === "public")!.rows[0].waitsOnYou).toBe(false);
      }
    } finally {
      vi.unstubAllEnvs();
    }
    expect(card(await releases({}))).toEqual(STORED);
  });

  it("names them on a move's sheet to a Member, and your approval to a Production approver and on a Mac (AFK-14591)", async () => {
    const sheet = async (headers: Record<string, string>) => {
      const res = await MOVE(new Request(`http://afk.test/api/products/${afk.id}/releases/move?row=chain:public&index=0`, { headers }), ctx);
      expect(res.status).toBe(200);
      return (await res.json()) as { gates: (typeof SHEET_CARD)[]; rollbacks: (typeof EVALUATED)[] };
    };
    const { signInOnHub } = await import("@/lib/hub-sign-in");
    const { grantRole } = await import("@/lib/store/bound/roles");
    const iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
    vi.stubEnv("AFK_HUB", "1");
    vi.stubEnv("AFK_OIDC_ISSUER", iss);
    try {
      const [ada, sam, jo] = await Promise.all(["ada", "sam", "jo"].map((subject) => signInOnHub({ issuer: iss, subject, name: subject, email: null, groups: [] })));
      await grantRole({ personId: sam.id, scope: { kind: "product", id: afk.id }, role: "production", by: { id: ada.id, name: ada.name } });
      await grantRole({ personId: jo.id, scope: { kind: "product", id: afk.id }, role: "member", by: { id: ada.id, name: ada.name } });
      const member = await sheet({ ...viewer, [PERSON_HEADER]: `person:${jo.id}` });
      expect(member.gates).toEqual([{ ...SHEET_CARD, label: "the Production approvers' approval", reading: "the Production approvers' approval", mark: "under-way" }]);
      expect(member.rollbacks).toEqual([{ ...EVALUATED, state: "waits on the ops manager's call and the Production approvers' approval" }]);
      const approver = await sheet({ ...viewer, [PERSON_HEADER]: `person:${sam.id}` });
      expect(approver).toMatchObject({ gates: [SHEET_CARD], rollbacks: [EVALUATED] });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await sheet({})).toMatchObject({ gates: [SHEET_CARD], rollbacks: [EVALUATED] });
  });
});
