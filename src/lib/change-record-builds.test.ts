import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { CHANGE_RECORD_FORMAT, recordJoin, type Carrying, type RecordDelivery, type RecordReading } from "./change-record";
import { recordChunks, writeGzipped } from "./change-record-builds";
import { makeRules, redactValue } from "./redaction";
import type { CheckRun, Landing, Verification } from "./domain/chrome-status";
import type { AuditDecision } from "./domain/delivery-chains";
import type { Todo } from "./domain/todos";

/**
 * The record of changes at afk's October size (AFK-5444): 2,036 changes,
 * 221 deliveries, 14,017 check runs and 1,414 Verify rounds, each change
 * carried by about three deliveries, as the hub's store held them on 6 Nov
 * 2026. Built on main, its join, redaction and serialisation held the
 * leader's thread 7.3 s in one turn. Joined, redacted and written a change at
 * a time, no stretch of it holds the thread for the 500 ms at which the
 * stall log writes a line.
 */

const dir = mkdtempSync(path.join(os.tmpdir(), "afk-record-builds-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CHANGES = 2036;
const DELIVERIES = 221;
const CHECKS = 14_017;
const ROUNDS = 1414;

const at = (i: number) => new Date(Date.UTC(2026, 9, 1) + i * 1_300_000).toISOString();
const sha = (i: number) => i.toString(16).padStart(40, "a");
/** Prose about the size of an afk todo's body: 8 MB across October's 2,036 changes. */
const prose = (i: number, bytes: number) => `Change ${i}: ${"the record of a change, as its todo says it, with a path src/lib/x.ts and a ref AFK-1. ".repeat(Math.ceil(bytes / 90))}`.slice(0, bytes);

function october(): RecordReading {
  const window = { month: "2026-10", since: "2026-10-01T00:00:00.000Z", until: "2026-11-01T00:00:00.000Z" };
  const landings: Landing[] = Array.from({ length: CHANGES }, (_, i) => ({
    id: `landing-${i}`,
    productId: "afk",
    repoName: i % 14 === 0 ? "afk-deploy" : "afk",
    sessionId: `do-${i}`,
    ref: `AFK-${1000 + i}`,
    branch: "b",
    headSha: sha(i),
    landedSha: sha(i),
    verificationId: i < ROUNDS ? `v-${i}` : null,
    createdAt: at(i),
    endedAt: at(i),
    state: "landed",
  })) as unknown as Landing[];
  const todos = new Map<string, Todo>(
    landings.map((l, i) => [l.ref, { id: `todo-${i}`, ref: l.ref, title: `The change ${i}`, state: "closed", outcome: "done", creator: "agent", createdAt: at(i), closedAt: at(i), body: prose(i, 4000) } as unknown as Todo]),
  );
  // Three targets carry every change: the install of afk, the hub and a cell's fence, each delivering a stretch of changes.
  const carrying: Carrying[] = Array.from({ length: DELIVERIES }, (_, d) => {
    const per = Math.ceil((CHANGES * 3) / DELIVERIES);
    const from = ((d * per) % CHANGES) - (d % 3);
    const shas = new Set(Array.from({ length: per }, (_, k) => sha(Math.max(0, Math.min(CHANGES - 1, from + k)))));
    const delivery: RecordDelivery = {
      target: ["install-now", "hub", "devsquad-cell-fence"][d % 3],
      by: d % 3 === 0 ? "install" : d % 3 === 1 ? "repo" : "pin",
      id: `delivery-${d}`,
      version: sha(CHANGES + d),
      deliveredAt: at(d * 9),
      job: "ops_manager",
      sessionId: `ops-${d}`,
      what: prose(d, 200),
      judgement: "deliver: hub by ops_manager",
      confirmedAt: at(d * 9),
      acceptedAt: null,
      acceptedBy: null,
      madeOnItem: null,
      accepted: false,
      evidence: [{ label: "range review: a release Verify passed 30 commits", met: true, override: null }],
      releaseVerify: { id: `rv-${d}`, state: "passed", sessionId: `rv-${d}`, ranges: [{ repo: "afk", from: sha(d), to: sha(d + 1), commits: 30 }], findings: [], fixTodos: [], note: prose(d, 1500), endedAt: at(d * 9) },
    };
    return { target: delivery.target, delivery, carried: new Map([["afk", shas], ["afk-deploy", shas]]) };
  });
  const checks = Array.from({ length: CHECKS }, (_, i) => ({ id: `c-${i}`, landingId: `landing-${i % CHANGES}`, name: `suite-${i % 7}`, state: "passed", sha: `sha-${i % CHANGES}`, startedAt: at(i % CHANGES), endedAt: at(i % CHANGES) })) as unknown as CheckRun[];
  const rounds = Array.from({ length: ROUNDS }, (_, i) => ({
    id: `v-${i}`, todoId: `todo-${i}`, repoName: landings[i].repoName, branch: "b", round: 1, state: "passed", headSha: sha(i), sessionId: `verify-${i}`,
    proof: prose(i, 2000), findings: [], disputes: [], rulings: [], note: null, endedAt: at(i),
  })) as unknown as Verification[];
  const decisions = landings.flatMap((l, i) => [0, 1].map((k) => ({ id: `d-${i}-${k}`, at: at(i), person: null, personName: "Laurence", asRole: "Admin", asSource: "the hub's chart", kind: "answer", verdict: null, what: `Answered a question on ${l.ref}`, on: l.ref, policyDocId: "ops", policyAcceptedAt: at(0) }))) as unknown as AuditDecision[];
  const { join, delivered } = recordJoin({ window, known: new Set(landings.map((l) => l.id)), carrying, todos, decisions, checks, rounds, stamps: [{ docId: "ops", acceptedAt: at(0) }], titles: new Map([["ops", "Ops policy"]]) });
  return {
    head: { format: CHANGE_RECORD_FORMAT, product: { id: "afk", name: "afk" }, ...window, takenAt: at(0), takenBy: { name: "Admin", as: "Admin", source: "the hub's chart" }, acceptances: [] },
    landings,
    delivered: delivered(landings),
    unread: [],
    join,
  };
}

/** A board's rules: its patterns, and the exact secrets of 60 credential files. */
const rules = makeRules(Array.from({ length: 60 }, (_, i) => [`s3cret${i}`.padEnd(32, `${i}x`), `credential ${i}`]));

/** Run `work` while a 5 ms timer beats, and give back the longest gap between beats: the longest the thread was held. */
async function longestHold(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let longest = 0;
  const beat = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 5);
  try {
    await work();
  } finally {
    clearInterval(beat);
  }
  return Math.max(longest, performance.now() - last);
}

describe("the record of changes at afk's October size (AFK-5444)", () => {
  it("is written a change at a time, as JSON and as a page, never holding the thread for 500 ms", { timeout: 300_000 }, async () => {
    for (const format of ["json", "html"] as const) {
      const file = path.join(dir, `october.${format}.gz`);
      let bytes = 0;
      const hold = await longestHold(async () => {
        bytes = await writeGzipped(recordChunks(october(), format, rules), file);
      });
      const compressed = statSync(file).size;
      process.stdout.write(`[AFK-5444] October as ${format}: ${bytes} bytes, ${compressed} gzipped, longest hold ${hold.toFixed(0)} ms\n`);
      expect(hold).toBeLessThan(500);
      expect(bytes).toBeGreaterThan(CHANGES * 4000);
    }
  });

  it("writes the JSON that JSON.stringify writes of the whole redacted record, and redacts each change", async () => {
    const small = october();
    small.landings = small.landings.slice(0, 40);
    const secret = "s3cret7".padEnd(32, "7x");
    const join = small.join;
    small.join = (l) => {
      const c = join(l);
      return { ...c, todo: c.todo && { ...c.todo, body: `${c.todo.body} key ${secret}` } };
    };
    small.unread = ["afk-deploy's commits up to abc1234 couldn't be read for hub"];
    const whole = redactValue({ ...small.head, changes: small.landings.map(small.join), unread: small.unread }, rules).value;
    const file = path.join(dir, "small.json.gz");
    await writeGzipped(recordChunks(small, "json", rules), file);
    const text = gunzipSync(readFileSync(file)).toString("utf8");
    expect(text).toBe(JSON.stringify(whole, null, 2));
    expect(text).not.toContain(secret);
    small.landings = [];
    const empty = path.join(dir, "empty.json.gz");
    await writeGzipped(recordChunks(small, "json", rules), empty);
    expect(gunzipSync(readFileSync(empty)).toString("utf8")).toBe(JSON.stringify(redactValue({ ...small.head, changes: [], unread: small.unread }, rules).value, null, 2));
  });
});
