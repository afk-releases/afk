import { describe, expect, it, vi } from "vitest";
import type { InboxStay } from "./domain/activity";

/** Stays newest first by when they left, each on a product or on none. */
const stays: InboxStay[] = Array.from({ length: 9 }, (_, i) => {
  const product = [null, "p-a", "p-b"][i % 3];
  return {
    id: `s${i}`,
    key: `ask:${i}`,
    arrivedAt: "2026-10-01T00:00:00.000Z",
    goneAt: `2026-10-12T00:00:${String(59 - i).padStart(2, "0")}.000Z`,
    row: {
      kind: "ask",
      ref: null,
      title: `Item ${i}`,
      product: product ? { id: product, name: product } : null,
      from: { lead: "x", trail: null },
      subject: `Item ${i}`,
      snippet: "",
      count: 1,
      settled: null,
    },
  };
});

/** A held setting no product owns, addressed to one approver, and one kept before its addressees were (AFK-2032). */
stays.push(
  { ...stays[0], id: "h1", key: "held:1", goneAt: "2026-10-11T00:00:00.000Z", row: { ...stays[0].row!, kind: "held", title: "Held 1", toPeople: ["approver"] } },
  { ...stays[0], id: "h2", key: "held:2", goneAt: "2026-10-10T00:00:00.000Z", row: { ...stays[0].row!, kind: "held", title: "Held 2" } },
);

vi.mock("./store/bound/inbox-pushes", () => ({
  listInboxHistory: async (before: { goneAt: string; id: string } | null, limit: number) =>
    stays.filter((s) => !before || s.goneAt! < before.goneAt).slice(0, limit),
  getInboxStay: async (id: string) => stays.find((s) => s.id === id) ?? null,
}));

const { readHistory, readHistoryStay } = await import("./inbox-history");

/* AFK-829: History at a scope lists the scope's stays and those with no product, a full page at a time. */
describe("readHistory at a scope", () => {
  it("reads on past other products' stays to fill a page, and pages on from the last it listed", async () => {
    const scope = new Set(["p-a"]);
    const first = await readHistory(null, 2, scope);
    expect(first.items.map((i) => i.title)).toEqual(["Item 0", "Item 1"]);
    const second = await readHistory(first.next, 2, scope);
    expect(second.items.map((i) => i.title)).toEqual(["Item 3", "Item 4"]);
    const third = await readHistory(second.next, 2, scope);
    expect(third.items.map((i) => i.title)).toEqual(["Item 6", "Item 7"]);
    const fourth = await readHistory(third.next, 2, scope);
    expect(fourth).toMatchObject({ items: [{ title: "Held 1" }, { title: "Held 2" }], next: null });
  });

  it("lists everything at All", async () => {
    expect((await readHistory(null, 20)).items).toHaveLength(11);
  });
});

/* AFK-3452: a link names one History row by its stay, which opens wherever it sits, in the scope's products. */
describe("readHistoryStay", () => {
  it("reads the row a stay names, as History lists it", async () => {
    const item = await readHistoryStay("s7");
    expect(item).toMatchObject({ key: "stay:s7", title: "Item 7", at: stays[7].goneAt });
  });

  it("reads a stay with no product at any scope, and none on another product", async () => {
    expect((await readHistoryStay("s3", new Set(["p-a"])))?.title).toBe("Item 3");
    expect(await readHistoryStay("s2", new Set(["p-a"]))).toBeNull();
    expect(await readHistoryStay("nope")).toBeNull();
  });
});

/* AFK-2032: on a hub, each reader is sent what the live Inbox sent them, and a stay's addressees never. */
describe("History cut to its reader", () => {
  const viewer = { sight: { all: null, clients: {}, products: { "p-a": "viewer" as const } }, personId: "viewer" };
  const approver = { ...viewer, personId: "approver" };
  const atAll = { sight: { all: "viewer" as const, clients: {}, products: {} }, personId: "someone" };

  it("lists a product's reader their product's stays alone, a full page at a time", async () => {
    const first = await readHistory(null, 2, null, viewer);
    expect(first.items.map((i) => i.title)).toEqual(["Item 1", "Item 4"]);
    expect((await readHistory(first.next, 2, null, viewer)).items.map((i) => i.title)).toEqual(["Item 7"]);
  });

  // AFK-2031: a held stay with its addressees kept reaches them alone, as the
  // live Inbox only ever listed it to them. This read 11 for a reader at All
  // before, Held 1 included, though the live list never showed it to them;
  // Audit still records the held setting's ask and how it settled.
  it("lists a held setting no product owns to its addressee alone, and every other stay at All", async () => {
    expect((await readHistory(null, 20, null, approver)).items.map((i) => i.title)).toEqual(["Item 1", "Item 4", "Item 7", "Held 1"]);
    const all = (await readHistory(null, 20, null, atAll)).items.map((i) => i.title);
    expect(all).toHaveLength(10);
    expect(all).not.toContain("Held 1");
    expect(all).toContain("Held 2");
  });

  it("opens a linked stay only where its reader would have listed it", async () => {
    expect(await readHistoryStay("s3", null, viewer)).toBeNull();
    expect(await readHistoryStay("h1", null, viewer)).toBeNull();
    expect((await readHistoryStay("h1", null, approver))?.title).toBe("Held 1");
    expect((await readHistoryStay("s3", null, atAll))?.title).toBe("Item 3");
    expect(await readHistoryStay("h1", null, atAll)).toBeNull();
  });

  it("sends no stay's addressees", async () => {
    expect((await readHistory(null, 20, null, atAll)).items.some((i) => "toPeople" in i)).toBe(false);
    expect(await readHistoryStay("h1", null, approver)).not.toHaveProperty("toPeople");
  });
});

/* AFK-2031: a client's own stay (a client-level session's stuck row) shows at its client, to whoever reads that client. */
describe("a client's own stay", () => {
  const clientStay: InboxStay = {
    id: "c1",
    key: "stuck:sess-c",
    arrivedAt: "2026-10-01T00:00:00.000Z",
    goneAt: "2026-10-09T00:00:00.000Z",
    row: { kind: "stuck", ref: null, title: "Client exploration", product: null, client: { id: "c-a", name: "Acme" }, from: { lead: "Acme exploration", trail: null }, subject: "Asking you", snippet: "", count: 1, settled: null },
  };
  const read = (reader: { sight: { all: "viewer" | null; clients: Record<string, "member" | "admin" | "viewer">; products: Record<string, "viewer"> }; personId: string }) =>
    readHistoryStay("c1", null, reader);

  it("is read at its client and at All, and by nobody holding only a product or another client", async () => {
    stays.push(clientStay);
    try {
      expect((await read({ sight: { all: null, clients: { "c-a": "viewer" }, products: {} }, personId: "v" }))?.client).toEqual({ id: "c-a", name: "Acme" });
      expect(await read({ sight: { all: "viewer", clients: {}, products: {} }, personId: "all" })).not.toBeNull();
      expect(await read({ sight: { all: null, clients: {}, products: { "p-a": "viewer" } }, personId: "p" })).toBeNull();
      expect(await read({ sight: { all: null, clients: { "c-b": "admin" }, products: {} }, personId: "b" })).toBeNull();
    } finally {
      stays.pop();
    }
  });

  it("is listed at its client's scope and at All, and at no product's", async () => {
    stays.push(clientStay);
    try {
      expect(await readHistoryStay("c1", new Set(["p-a"]), null, "c-a")).not.toBeNull();
      expect(await readHistoryStay("c1", new Set(["p-a"]))).toBeNull();
      expect(await readHistoryStay("c1", new Set(["p-b"]), null, "c-b")).toBeNull();
      expect(await readHistoryStay("c1")).not.toBeNull();
    } finally {
      stays.pop();
    }
  });

  // AFK-14294: the client's History opens to a role at its products alone, and lists them none of the client's own stays.
  it("lists none of the client's own stays at its client's scope to someone whose roles are only at its products", async () => {
    stays.push(clientStay);
    try {
      expect(await readHistoryStay("c1", new Set(["p-a"]), { sight: { all: null, clients: {}, products: { "p-a": "member" } }, personId: "p" }, "c-a")).toBeNull();
    } finally {
      stays.pop();
    }
  });

  it("reads a stay with neither product nor client, as stored before, at All alone", async () => {
    expect((await readHistoryStay("s0"))?.client).toBeNull();
    expect(await readHistoryStay("s0", null, { sight: { all: null, clients: { "c-a": "admin" }, products: {} }, personId: "a" })).toBeNull();
    expect(await readHistoryStay("s0", null, { sight: { all: "viewer", clients: {}, products: {} }, personId: "all" })).not.toBeNull();
  });
});
