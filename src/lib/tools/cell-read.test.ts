import { afterEach, describe, expect, it, vi } from "vitest";
import type { Cell, CellReadArgs, CellReadResult } from "@/lib/cells/types";
import { createClient } from "@/lib/store/bound/clients";
import { connection } from "@/lib/store/bound/connection";
import { recordHistoryQuery } from "@/lib/store/bound/history";
import { createProduct } from "@/lib/store/bound/products";
import { afkReadsOf } from "@/lib/store/bound/reach";
import { createSession } from "@/lib/store/bound/sessions";
import { withRequestNote, type RequestNote } from "../request-note";
import { makeRules } from "../redaction";
import { CELL_READ_MS, CELL_READ_REFUSAL, READ_CELL_DESCRIPTION, cellReadTools, logCellRead, type CellReadToolDeps } from "./cell-read";
import type { TextTool } from "../harness-tool";

/**
 * read_cell (AFK-7221): product afk's sessions alone read a cell's logs,
 * events and pods, through the cell's agent; what comes back is redacted
 * and People masked as read_hub_log's is, and every call is recorded,
 * refused ones too, and listed in every other client's log of afk's reads.
 */

const asked: { cellId: string; task: { action: string; args: CellReadArgs }; timeoutMs: number }[] = [];
vi.mock("../cells/ask", () => ({
  askCell: vi.fn(async (cellId: string, task: { action: string; args: CellReadArgs }, timeoutMs: number) => {
    asked.push({ cellId, task, timeoutMs });
    return { lines: ["2026-11-15T16:00:01Z afk-cell-agent-1/agent hello"], namespaces: ["afk-cell-fixture"], masked: 0, errors: [] };
  }),
}));

vi.mock("../store/bound/cells", async (orig) => ({
  ...(await orig<typeof import("../store/bound/cells")>()),
  listCells: vi.fn(async () => [CELL]),
}));

const platformSlug = process.env.AFK_HISTORY_PLATFORM;
let n = 0;

afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
  asked.length = 0;
});

/** A made-up secret, built at run time so no scanner reads a literal one in the repo. */
const SECRET = ["fixture", "gateway", "key", "1c0d"].join("-");
const CELL = vi.hoisted(() => ({ id: "cell-1", name: "Fixture's cell", kind: "hosted", forgottenAt: null }) as Cell);
const ANSWER: CellReadResult = {
  events: [
    { namespace: "kube-system", kind: "Pod", name: "external-secrets-0", type: "Warning", reason: "Failed", message: `could not read key ${SECRET} for laurence@example.test`, count: 1, last: "2026-11-15T16:00:00Z" },
    { namespace: "fixture-devs-sessions", kind: "Pod", name: "s-1", type: "Warning", reason: "FailedScheduling", message: "0/2 nodes for Ada Lovelace", count: 2, last: "2026-11-15T16:00:01Z" },
  ],
  namespaces: ["kube-system", "fixture-devs-sessions"],
  masked: 3,
  errors: [],
};

/** The tool on a fake cell that keeps what it was asked, and the real store's record of each call. */
function tool(productId: string, sessionId: string, answer: CellReadResult = ANSWER) {
  const cellAsked: { cellId: string; args: CellReadArgs }[] = [];
  const deps: CellReadToolDeps = {
    cells: async () => [CELL, { ...CELL, id: "local", name: "This machine", kind: "local" }],
    ask: async (cellId, args) => (cellAsked.push({ cellId, args }), answer),
    rules: async () => makeRules([[SECRET, "a gateway key"]]),
    people: async () => ["Ada Lovelace"],
    record: recordHistoryQuery,
    logRead: logCellRead,
  };
  const [t] = cellReadTools({ productId, sessionId }, deps);
  return { run: (args: object) => (t as TextTool).run(args as never), cellAsked };
}

/** What history_queries holds for a session's calls, oldest first. */
async function recorded(sessionId: string) {
  return (await connection.db.prepare("SELECT sql, rows, error FROM history_queries WHERE session_id = ? ORDER BY at, sql").all(sessionId)) as { sql: string; rows: number; error: string | null }[];
}

async function aBoard() {
  const devs = await createClient(`Devs ${(n += 1)}`);
  const other = await createClient(`Other ${n}`);
  const platform = await createProduct(`Platform ${n}`, { clientId: devs.id });
  const theirs = await createProduct(`Theirs ${n}`, { clientId: other.id });
  process.env.AFK_HISTORY_PLATFORM = platform.slug;
  const ours = await createSession("product", platform.id, "afk's exploration");
  const theirSession = await createSession("product", theirs.id, "their exploration");
  return { devs, other, platform, theirs, ours, theirSession };
}

describe("read_cell", () => {
  it("serves product afk's session, asks the named cell's agent as the reader's client, records the call and lists it in every other client's log of afk's reads", async () => {
    const b = await aBoard();
    const { run, cellAsked } = tool(b.platform.id, b.ours.id);
    const got = JSON.parse(await run({ cell: "fixture's cell", read: "events", minutes: 30 }));
    expect(cellAsked).toEqual([{ cellId: "cell-1", args: { read: "events", readerClientId: b.devs.id, sinceSeconds: 1800, tailLines: 5000 } }]);
    expect(got).toMatchObject({ cell: "Fixture's cell", read: "events", namespaces: ["kube-system", "fixture-devs-sessions"], cut: 0, dropped: 0 });
    expect(await recorded(b.ours.id)).toEqual([{ sql: 'read_cell {"cell":"fixture\'s cell","read":"events","minutes":30}', rows: 2, error: null }]);
    expect((await afkReadsOf(b.other.id)).map((r) => [r.kind, r.what])).toEqual([["history", "Read a cell's logs and events, which name every client it serves"]]);
    expect(await afkReadsOf(b.devs.id)).toEqual([]);
  });

  it("writes every other client's log of a cell read in one statement, whatever the number of clients (AFK-5991)", async () => {
    const b = await aBoard();
    const more = [await createClient(`More ${n}.1`), await createClient(`More ${n}.2`)];
    const note: RequestNote = { statements: 0, bytes: null, source: "line" };
    await withRequestNote(note, () => logCellRead(b.ours.id, b.devs.id, "read_cell events"));
    expect(note.statements).toBe(1);
    for (const client of [b.other, ...more]) {
      expect((await afkReadsOf(client.id)).map((r) => r.detail)).toEqual(["read_cell events"]);
    }
    expect(await afkReadsOf(b.devs.id)).toEqual([]);
  });

  it("redacts secrets and masks People in what the cell answered, as read_hub_log does", async () => {
    const b = await aBoard();
    const { run } = tool(b.platform.id, b.ours.id);
    const text = await run({ cell: "cell-1", read: "events" });
    expect(text).not.toContain(SECRET);
    expect(text).not.toMatch(/laurence@example\.test|Ada Lovelace/);
    const got = JSON.parse(text);
    expect(got.events.map((e: { message: string }) => e.message)).toEqual(["could not read key [redacted: a gateway key …1c0d] for [person]", "0/2 nodes for [person]"]);
    expect(got.redacted).toBe(1);
    expect(got.masked).toBe(3 + 2);
  });

  it("takes a kube-system pod's labels through the rules and People as every other text, and passes hostNetwork as the cell gave it (AFK-10921)", async () => {
    const b = await aBoard();
    const pod = (name: string, labels: Record<string, string>) => ({ namespace: "kube-system", name, phase: "Running", reason: null, conditions: [], node: "n-1", priorityClass: null, containers: [], hostNetwork: false, labels });
    const answer: CellReadResult = { pods: [pod("konnectivity-agent-a", { app: "konnectivity-agent", note: `${SECRET} by Ada Lovelace` })], namespaces: ["kube-system"], masked: 0, errors: [] };
    const text = await tool(b.platform.id, b.ours.id, answer).run({ cell: "cell-1", read: "pods" });
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text).pods).toEqual([{ ...pod("konnectivity-agent-a", { app: "konnectivity-agent", note: "[redacted: a gateway key …1c0d] by [person]" }) }]);
    expect(READ_CELL_DESCRIPTION).toContain("in kube-system alone its labels and whether it runs on the host network (`hostNetwork`)");
  });

  it("says what a log read left unread: the containers whose scan stopped, and the lines the cell didn't send (AFK-8984)", async () => {
    const b = await aBoard();
    const lines = { lines: ["2026-11-15T16:00:01Z afk-cell-agent-1/agent hello"], namespaces: ["afk-cell-fixture"], masked: 0, errors: [] };
    const full = JSON.parse(await tool(b.platform.id, b.ours.id, { ...lines, cut: 40, scanFull: ["afk-cell-agent-1/agent"] }).run({ cell: "cell-1", read: "agent-log" }));
    expect(full.unread).toEqual({ lines: 40, containers: ["afk-cell-agent-1/agent"] });
    // The tool tells a session what unread means and what to do about it.
    expect(READ_CELL_DESCRIPTION).toContain("`unread` names each `pod/container` whose older lines it didn't scan, and how many lines the cell read and didn't send, so narrow `minutes` to reach them");
    // An agent from before it, or a read that left nothing, says nothing.
    expect(JSON.parse(await tool(b.platform.id, b.ours.id, lines).run({ cell: "cell-1", read: "agent-log" })).unread).toBeUndefined();
  });

  it("filters on the text as returned, so a filter can't ask whether a secret is there", async () => {
    const b = await aBoard();
    const { run } = tool(b.platform.id, b.ours.id);
    expect(JSON.parse(await run({ cell: "cell-1", read: "events", grep: SECRET })).events).toEqual([]);
    expect(JSON.parse(await run({ cell: "cell-1", read: "events", grep: "failedscheduling" })).events.map((e: { name: string }) => e.name)).toEqual(["s-1"]);
  });

  it("refuses another product's session, asks no cell, and records the refusal", async () => {
    const b = await aBoard();
    const { run, cellAsked } = tool(b.theirs.id, b.theirSession.id);
    await expect(run({ cell: "cell-1", read: "events" })).rejects.toThrow(`read_cell: ${CELL_READ_REFUSAL}`);
    expect(cellAsked).toEqual([]);
    expect(await recorded(b.theirSession.id)).toEqual([{ sql: 'read_cell {"cell":"cell-1","read":"events"}', rows: 0, error: CELL_READ_REFUSAL }]);
    expect(await afkReadsOf(b.devs.id)).toEqual([]);
  });

  it("refuses a pod's log outside kube-system and external-secrets before asking, and a cell with no agent", async () => {
    const b = await aBoard();
    const { run, cellAsked } = tool(b.platform.id, b.ours.id);
    await expect(run({ cell: "cell-1", read: "pod-log", namespace: "fixture-devs-sessions", pod: "s-1" })).rejects.toThrow(/only in kube-system and external-secrets, never in a client's namespace/);
    await expect(run({ cell: "This machine", read: "events" })).rejects.toThrow(/no cell joined to this hub is named "This machine": Fixture's cell/);
    expect(cellAsked).toEqual([]);
  });

  it("sends the read to the cell as a cell-read order over the hub-to-cell wire", async () => {
    const b = await aBoard();
    const { cellReadTools: live } = await import("./cell-read");
    const [t] = live({ productId: b.platform.id, sessionId: b.ours.id });
    const got = JSON.parse(await (t as TextTool).run({ cell: "cell-1", read: "agent-log" } as never));
    expect(asked).toEqual([{ cellId: "cell-1", task: { action: "cell-read", args: { read: "agent-log", readerClientId: b.devs.id, sinceSeconds: 3600, tailLines: 5000 } }, timeoutMs: CELL_READ_MS }]);
    expect(got.lines).toEqual(["2026-11-15T16:00:01Z afk-cell-agent-1/agent hello"]);
  });
});
