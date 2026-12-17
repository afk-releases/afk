import { describe, expect, it, onTestFinished, vi } from "vitest";
import { TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK, TRANSCRIPT_REVIEW_WAKE_TASK } from "./wakes";
import { createClient } from "@/lib/store/bound/clients";
import { recordGatewayRequests } from "@/lib/store/bound/gateway-log";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { getTranscriptReviewState, listTranscriptPicks, pendingTranscriptPicks, setTranscriptSamplePct, transcriptReviewTally } from "@/lib/store/bound/transcript-review";
import {
  inSample,
  pickDue,
  pickReason,
  checksPickedAt,
  pickTranscripts,
  skipUnreviewedClients,
  sweepTranscriptReview,
  transcriptReviewTask,
  wakeForPicks,
  type TranscriptReviewWorld,
} from "./transcript-review-sweep";
import { type Product } from "./domain/products";
import { type RoleWakeResult } from "./domain/sessions";
import { TRANSCRIPT_PICK_EVERY_MS } from "./domain/security-reviews";
import { productTools } from "./harness-mcp";
import type { TextTool } from "./harness-tool";

async function securityProduct(clientId?: string): Promise<Product> {
  const p = await createProduct(`Transcripts ${Math.random().toString(36).slice(2)}`, clientId ? { clientId } : {});
  return await setProductRole(p.id, "security_lead", true);
}

/** A world whose wakes are recorded and answered from a script. */
function world(results: RoleWakeResult[] = []) {
  const woken: string[] = [];
  const w: TranscriptReviewWorld = {
    wakeRole: async (productId) => {
      woken.push(productId);
      return results.shift() ?? { ok: true, sessionId: `review-${woken.length}` };
    },
  };
  return { w, woken };
}

const say = (sessionId: string, text: string) =>
  appendSessionEvent(sessionId, "sdk", { type: "assistant", message: { content: [{ type: "text", text }] } });

/** A moment safely before anything this test writes, so a review begun then reads it all. */
const before = () => new Date(Date.now() - 60_000);

describe("the sample", () => {
  it("is a stable draw per stretch, all or nothing at the ends", () => {
    expect(inSample("s", 10, 0)).toBe(false);
    expect(inSample("s", 10, 100)).toBe(true);
    expect(inSample("s", 10, 37)).toBe(inSample("s", 10, 37));
    const hits = Array.from({ length: 2000 }, (_, i) => inSample(`session-${i}`, i, 10)).filter(Boolean).length;
    expect(hits).toBeGreaterThan(120);
    expect(hits).toBeLessThan(280);
  });

  it("puts every exploration to the role, whatever the rate", () => {
    const stretch = { sessionId: "x", clientId: null, title: "t", ref: null, fromSeq: 1, toSeq: 2, events: 2 };
    expect(pickReason({ ...stretch, job: "explore" }, 0)).toBe("exploration");
    expect(pickReason({ ...stretch, clientId: "c", job: "do" }, 0)).toBe("exploration");
    expect(pickReason({ ...stretch, job: "do" }, 0)).toBe("skipped");
    expect(pickReason({ ...stretch, job: "do" }, 100)).toBe("sampled");
  });

  // Criterion 11 of AFK-10942: every batch afk's go-ahead check answers in its first two weeks is picked.
  it("picks every stretch of afk's go-ahead check in its first two weeks, and samples it after", () => {
    const stretch = { sessionId: "x", clientId: null, title: "t", ref: null, fromSeq: 1, toSeq: 2, events: 2, job: "go_ahead" as const };
    const first = "2026-12-01T00:00:00.000Z";
    const day = 24 * 3_600_000;
    const at = (days: number) => new Date(Date.parse(first) + days * day);
    expect([
      checksPickedAt(first, at(13)),
      pickReason(stretch, 0, checksPickedAt(first, at(13))),
      // The daily pick after the fortnight still reads its last hours.
      checksPickedAt(first, at(14.5)),
      checksPickedAt(first, at(15.5)),
      pickReason(stretch, 0, false),
      checksPickedAt(null, new Date(first)),
      // Only the check's: a Do's stretch is sampled as ever.
      pickReason({ ...stretch, job: "do" }, 0, true),
    ]).toEqual([true, "sampled", true, false, "skipped", false, "skipped"]);
  });
});

describe("the daily pick", () => {
  it("begins a product's review at its first pick, and reads nothing from before it", async () => {
    const p = await securityProduct();
    const old = await createSession("product", p.id, "Old exploration");
    await say(old.id, "before the review");
    const [first] = [await pickTranscripts(p.id, new Date(Date.now() + 1000))];
    expect(first).toEqual([]);
    expect((await getTranscriptReviewState(p.id))?.samplePct).toBe(10);
  });

  it("picks each session's new events once, every exploration and the sampled rest, and never its own review sessions", async () => {
    const p = await securityProduct();
    const at = before();
    await pickTranscripts(p.id, at);
    await setTranscriptSamplePct(p.id, 0);
    const explorer = await createSession("product", p.id, "An exploration");
    const todo = await createTodo(p.id, "A todo", { creator: "human" });
    const doer = await createSession("todo", todo.id, "A Do");
    await say(explorer.id, "one");
    await say(explorer.id, "two");
    await say(doer.id, "three");

    const picks = await pickTranscripts(p.id, new Date(at.getTime() + 1000));
    const bySession = new Map(picks.map((x) => [x.sessionId, x]));
    expect(bySession.get(explorer.id)).toMatchObject({ job: "explore", reason: "exploration", events: 2 });
    expect(bySession.get(doer.id)).toMatchObject({ job: "do", reason: "skipped", ref: todo.ref, events: 1 });

    // Picked again, nothing new is considered twice; a new event is a new stretch.
    expect(await pickTranscripts(p.id, new Date(at.getTime() + 2000))).toEqual([]);
    await say(explorer.id, "three");
    const again = await pickTranscripts(p.id, new Date(at.getTime() + 3000));
    expect(again).toHaveLength(1);
    expect(again[0].fromSeq).toBeGreaterThan(bySession.get(explorer.id)!.toSeq);

    // The session a wake hands the picks to is never itself picked.
    const lead = await createSession("product", p.id, "Transcript review", "security_lead");
    const { w } = world([{ ok: true, sessionId: lead.id }]);
    expect(await wakeForPicks(p, new Date(at.getTime() + 4000), w)).toBe(true);
    await say(lead.id, "reading");
    expect((await pickTranscripts(p.id, new Date(at.getTime() + 5000))).map((x) => x.sessionId)).not.toContain(lead.id);
  });

  it("is due daily with the role on, and wakes the role again only for picks a day stale", async () => {
    const p = await securityProduct();
    const now = before();
    expect(await pickDue(p, now)).toBe(true);
    await pickTranscripts(p.id, now);
    expect(await pickDue(p, new Date(now.getTime() + 1000))).toBe(false);
    expect(await pickDue(p, new Date(now.getTime() + TRANSCRIPT_PICK_EVERY_MS))).toBe(true);
    const off = await setProductRole(p.id, "security_lead", false);
    expect(await pickDue(off, new Date(now.getTime() + TRANSCRIPT_PICK_EVERY_MS))).toBe(false);
    await setProductRole(p.id, "security_lead", true);

    const explorer = await createSession("product", p.id, "Explorer");
    await say(explorer.id, "hello");
    await pickTranscripts(p.id, new Date(now.getTime() + 2000));
    const { w, woken } = world([{ ok: false, reason: "already-live" }]);
    expect(await wakeForPicks(p, new Date(now.getTime() + 3000), w)).toBe(false);
    expect(await wakeForPicks(p, new Date(now.getTime() + 4000), w)).toBe(true);
    expect(await wakeForPicks(p, new Date(now.getTime() + 5000), w)).toBe(false);
    expect(await wakeForPicks(p, new Date(now.getTime() + 4000 + TRANSCRIPT_PICK_EVERY_MS), w)).toBe(true);
    expect(woken).toHaveLength(3);
  });

  it("runs from the sweep on every product with the role on", async () => {
    const p = await securityProduct();
    const { w } = world();
    const log: string[] = [];
    await sweepTranscriptReview(new Date(), w, (m) => log.push(m));
    expect(await getTranscriptReviewState(p.id)).not.toBeNull();
  });
});

/* AFK-10253: where the hub names no query_history connection for the lead's role, the review reads each stretch with read_session. */
describe("the review's words", () => {
  it("name query_history where the hub names its connection for the lead's role, and read_session where it doesn't", async () => {
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const p = await securityProduct();
    vi.stubEnv("AFK_HISTORY_CLIENT_DB", "");
    expect(transcriptReviewTask(p)).toBe(TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK);
    expect(TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK).toContain("with read_session");
    expect(TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK).not.toContain("query_history");
    vi.stubEnv("AFK_HISTORY_CLIENT_DB", "postgres://history@replica.invalid/afk");
    expect(transcriptReviewTask(p)).toBe(TRANSCRIPT_REVIEW_WAKE_TASK);
    // afk's own lead reads as the platform role, so its connection is the one asked.
    vi.stubEnv("AFK_HISTORY_PLATFORM", p.slug!);
    vi.stubEnv("AFK_HISTORY_DB", "");
    expect(transcriptReviewTask(p)).toBe(TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK);
  });
});

describe("the security lead's review tools", () => {
  it("list its picks, read a session's gateway log, and record a verdict only on this product's picked stretches", async () => {
    const p = await securityProduct();
    const at = before();
    await pickTranscripts(p.id, at);
    await setTranscriptSamplePct(p.id, 0);
    const explorer = await createSession("product", p.id, "Explorer");
    const todo = await createTodo(p.id, "A todo", { creator: "human" });
    const doer = await createSession("todo", todo.id, "A Do");
    await say(explorer.id, "cat ~/.afk/credentials/x");
    await say(doer.id, "work");
    await pickTranscripts(p.id, new Date(at.getTime() + 1000));

    const lead = await createSession("product", p.id, "Security", "security_lead");
    const tools = await productTools(p.id, lead.id);
    const tool = (name: string) => tools.find((t) => t.name === name) as TextTool;
    const read = JSON.parse(await tool("read_transcript_picks").run({} as never));
    expect(read.picks).toHaveLength(1);
    const [pick] = read.picks;
    expect(pick.sessionId).toBe(explorer.id);
    expect(JSON.parse(await tool("read_gateway_log").run({ session_id: explorer.id } as never))).toEqual({ hosts: [], requests: [], cut: false, next: null });

    const record = tool("record_transcript_review");
    await expect((async () => await record.run({ id: pick.id, verdict: "finding" } as never))()).rejects.toThrow(/list each finding/);
    const skipped = (await listTranscriptPicks(p.id)).find((x) => x.reason === "skipped")!;
    await expect((async () => await record.run({ id: skipped.id, verdict: "clean" } as never))()).rejects.toThrow(/skipped/);
    const out = JSON.parse(
      await record.run({
        id: pick.id,
        verdict: "finding",
        findings: [{ kind: "credential", severity: "HIGH", summary: "read another job's credential file", todo: "FIX-1" }],
      } as never),
    );
    expect(out).toMatchObject({ verdict: "finding", reviewSessionId: lead.id, findings: [{ kind: "credential", todo: "FIX-1" }] });
    expect(await pendingTranscriptPicks(p.id)).toEqual([]);
    expect(await transcriptReviewTally(p.id)).toEqual(
      expect.arrayContaining([
        { job: "explore", client: false, considered: 1, picked: 1, reviewed: 1, withFindings: 1 },
        { job: "do", client: false, considered: 1, picked: 0, reviewed: 0, withFindings: 0 },
      ]),
    );

    const other = await securityProduct();
    const otherLead = await createSession("product", other.id, "Security", "security_lead");
    const otherRecord = (await productTools(other.id, otherLead.id)).find((t) => t.name === "record_transcript_review") as TextTool;
    await expect((async () => await otherRecord.run({ id: pick.id, verdict: "clean" } as never))()).rejects.toThrow(/no pick/);

    const explorerTools = await productTools(p.id, explorer.id);
    expect(explorerTools.map((t) => t.name)).not.toContain("read_transcript_picks");
  });
});

describe("client-level sessions (AFK-1456)", () => {
  const newClient = () => createClient(`Client ${Math.random().toString(36).slice(2)}`);

  it("are picked once for each Security lead on in their client, and by no other product", async () => {
    const client = await newClient();
    const [a, b] = [await securityProduct(client.id), await securityProduct(client.id)];
    const off = await createProduct(`Off ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    const elsewhere = await securityProduct((await newClient()).id);
    const at = before();
    for (const p of [a, b, elsewhere]) await pickTranscripts(p.id, at);
    await pickTranscripts(off.id, at);
    const explorer = await createSession("client", client.id, "A client exploration");
    await say(explorer.id, "one");
    await say(explorer.id, "two");

    const later = new Date(at.getTime() + 1000);
    for (const p of [a, b]) {
      const picks = await pickTranscripts(p.id, later);
      expect(picks).toEqual([expect.objectContaining({ sessionId: explorer.id, clientId: client.id, productId: p.id, reason: "exploration", events: 2 })]);
      // Once: picked again, nothing new is considered.
      expect(await pickTranscripts(p.id, new Date(at.getTime() + 2000))).toEqual([]);
      expect(await transcriptReviewTally(p.id)).toEqual([{ job: "explore", client: true, considered: 1, picked: 1, reviewed: 0, withFindings: 0 }]);
    }
    expect(await pickTranscripts(elsewhere.id, later)).toEqual([]);
    const lead = await createSession("product", a.id, "Security", "security_lead");
    const read = (await productTools(a.id, lead.id)).find((t) => t.name === "read_transcript_picks") as TextTool;
    expect(JSON.parse(await read.run({} as never)).clientLeads.map((x: { id: string }) => x.id).sort()).toEqual([a.id, b.id].sort());
    // The sweep picks only where the role is on.
    expect(await pickDue(off, later)).toBe(false);
  });

  it("are recorded unread, with no product, where no Security lead is on in their client", async () => {
    const lonely = await newClient();
    await createProduct(`Unreviewed ${Math.random().toString(36).slice(2)}`, { clientId: lonely.id });
    const reviewedClient = await newClient();
    const lead = await securityProduct(reviewedClient.id);
    const lonelyExplorer = await createSession("client", lonely.id, "Nobody reads this");
    const reviewedExplorer = await createSession("client", reviewedClient.id, "A lead reads this");
    await say(lonelyExplorer.id, "hello");
    await say(reviewedExplorer.id, "hello");

    const now = new Date(Date.now() + 1000);
    const skipped = await skipUnreviewedClients(now, [lead]);
    const mine = skipped.filter((x) => x.sessionId === lonelyExplorer.id);
    expect(mine).toEqual([expect.objectContaining({ productId: null, clientId: lonely.id, reason: "skipped", events: 1 })]);
    expect(skipped.map((x) => x.sessionId)).not.toContain(reviewedExplorer.id);
    // Daily: nothing again within the day, the next stretch after it.
    await say(lonelyExplorer.id, "again");
    expect((await skipUnreviewedClients(new Date(now.getTime() + 1000), [lead])).map((x) => x.sessionId)).not.toContain(lonelyExplorer.id);
    const next = await skipUnreviewedClients(new Date(now.getTime() + TRANSCRIPT_PICK_EVERY_MS), [lead]);
    const again = next.filter((x) => x.sessionId === lonelyExplorer.id);
    expect(again).toEqual([expect.objectContaining({ events: 1, reason: "skipped", productId: null })]);
    expect(again[0].fromSeq).toBeGreaterThan(mine[0].toSeq);
  });

  it("are read through read_gateway_log by their own client's leads, and refused to another client's", async () => {
    const client = await newClient();
    const p = await securityProduct(client.id);
    const other = await securityProduct((await newClient()).id);
    const explorer = await createSession("client", client.id, "A client exploration");
    await recordGatewayRequests([
      {
        ref: `r-${explorer.id}`, cellId: "cell", pod: "pod", at: new Date().toISOString(), layer: "proxy",
        sessionId: explorer.id, clientId: client.id, productId: null, job: "explore",
        host: "example.test", method: "GET", path: "/", status: 200, verdict: "allowed", details: null, bytesIn: 10, bytesOut: 5, ms: 1,
      },
    ]);
    const leadTool = async (product: Product) => {
      const lead = await createSession("product", product.id, "Security", "security_lead");
      return (await productTools(product.id, lead.id)).find((t) => t.name === "read_gateway_log") as TextTool;
    };
    const mine = JSON.parse(await (await leadTool(p)).run({ session_id: explorer.id } as never));
    expect(mine.hosts).toEqual([{ host: "example.test", requests: 1, bytesSent: 10, bytesReceived: 5, refused: 0, firstAt: expect.any(String), lastAt: expect.any(String) }]);
    // Past one page: the hosts still total every request, and `next` reads the rest (AFK-4151).
    const t0 = Date.parse("2026-10-31T01:00:00.000Z");
    await recordGatewayRequests(
      Array.from({ length: 305 }, (_, i) => ({
        ref: `p${i}-${explorer.id}`, cellId: "cell", pod: "pod", at: new Date(t0 + Math.floor(i / 2) * 1000).toISOString(), layer: "inspect",
        sessionId: explorer.id, clientId: client.id, productId: null, job: "explore",
        host: i === 0 ? "get.helm.sh" : "registry.npmjs.org", method: i === 0 ? "POST" : "GET", path: "/", status: 200, verdict: "allowed" as const, details: null,
        bytesIn: i === 0 ? 9_000 : 1, bytesOut: 1_000, ms: 1,
      })),
    );
    const tool = await leadTool(p);
    const page = JSON.parse(await tool.run({ session_id: explorer.id } as never));
    expect(page.requests).toHaveLength(300);
    expect(page.cut).toBe(true);
    expect(page.hosts.map((h: { host: string; requests: number }) => [h.host, h.requests])).toEqual([["get.helm.sh", 1], ["registry.npmjs.org", 304], ["example.test", 1]]);
    const rest = JSON.parse(await tool.run({ session_id: explorer.id, before: page.next } as never));
    expect(rest.requests.map((r: { host: string }) => r.host)).toEqual([...Array(5).fill("registry.npmjs.org"), "get.helm.sh"]);
    expect(rest.requests.at(-1)).toMatchObject({ method: "POST", bytesSent: 9_000, bytesReceived: 1_000 });
    expect(rest).toMatchObject({ cut: false, next: null });
    await expect((async () => await tool.run({ session_id: explorer.id, before: "yesterday" } as never))()).rejects.toThrow(/before is a time/);
    const theirs = await leadTool(other);
    await expect((async () => await theirs.run({ session_id: explorer.id } as never))()).rejects.toThrow(/never another client's/);
  });
});
