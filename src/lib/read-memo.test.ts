// AFK-729, ADR 0062. A nudge names nothing, so every tab refetches every
// endpoint it shows; the read memo answers one whose tables have not been
// written since with no SQL at all, and a 304 where the tab holds it.

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as activity } from "@/app/api/activity/route";
import { GET as inbox } from "@/app/api/inbox/route";
import { GET as productPage } from "@/app/api/products/[id]/route";
import { GET as plan } from "@/app/api/products/[id]/plan/route";
import { GET as references } from "@/app/api/todos/[id]/references/route";
import { GET as overview } from "@/app/api/overview/route";
import { GET as guardrails } from "@/app/api/products/[id]/guardrails/route";
import { GET as vulnerabilities } from "@/app/api/products/[id]/vulnerabilities/route";
import { deferQuestion } from "./store/bound/deferred-questions";
import { createDoc } from "./store/bound/docs";
import { createGuardrailHold, judgeGuardrailHold } from "./store/bound/guardrail-holds";
import { checkRunOutput, createLanding, finishCheckRun, startCheckRun, updateLanding } from "./store/bound/landings";
import { addTodoNeed } from "./store/bound/needs";
import { createProduct, createProductRepo, setTodoOnActivity } from "./store/bound/products";
import { savePushDevice } from "./store/bound/push";
import { setMilestone } from "./store/bound/roadmap";
import { appendSessionEvent, getSession, lastSaidBySession, setRunnerSeq } from "./store/bound/sessions";
import { createTodo, updateTodo } from "./store/bound/todo-writes";
import { recordVulnerabilityScan } from "./store/bound/vulnerabilities";
import { BY_HUMAN, type Todo, BY_PLATFORM } from "./domain/todos";
import { INBOX_KEEP_MS } from "./inbox";
import { nudge } from "./live";
import { ORDERS_KEEP_MS } from "./order-read";
import { MEMO_KEEP_MS, forgetReads, remember, sayFresh, standUntil } from "./read-memo";
import { log } from "./log";
import { withRequestNote } from "./request-note";
import { countStatements } from "./store/connection";
import { addUnits, boardProduct, type BoardProduct } from "./statement-budget";

/** A route Next calls with its request, however few arguments its handler names. */
const withRequest = (get: () => Promise<Response>) => get as (r: Request) => Promise<Response>;

const req = (url: string, etag?: string | null) =>
  new Request(`http://x${url}`, etag ? { headers: { "If-None-Match": etag } } : undefined);

let board: BoardProduct;
let onActivity: Todo;
let milestone: Todo;

interface Route {
  name: string;
  url: () => string;
  get: (r: Request) => Promise<Response>;
  /** A write this route shows, and the text that says it did. */
  related: (n: number) => Promise<string>;
}

const ROUTES: Route[] = [
  {
    name: "the product page",
    url: () => `/api/products/${board.id}`,
    get: (r) => productPage(r, { params: Promise.resolve({ id: board.id }) }),
    related: async (n) => {
      await createTodo(board.id, `Counted ${n}`, BY_HUMAN);
      return "";
    },
  },
  {
    name: "Activity",
    url: () => "/api/activity",
    get: (r) => withRequest(activity)(r),
    // A person's press (AFK-12538): Activity settles, as the Inbox does, on a write of the line's.
    related: async (n) => {
      await withRequestNote({ source: "person", route: "POST /api/test", statements: 0, bytes: null }, () =>
        updateTodo(BY_PLATFORM, onActivity.id, { title: `Active renamed ${n}` }),
      );
      return `Active renamed ${n}`;
    },
  },
  {
    name: "the Inbox",
    url: () => "/api/inbox",
    get: (r) => withRequest(inbox)(r),
    // A person's press (AFK-9105): the Inbox settles for a few seconds on a write of the line's.
    related: async (n) => {
      await withRequestNote({ source: "person", route: "POST /api/test", statements: 0, bytes: null }, () =>
        deferQuestion({
          productId: board.id,
          todoId: board.hub.id,
          sessionId: board.hubSession,
          question: `Asked again ${n}?`,
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      );
      return `Asked again ${n}?`;
    },
  },
  /*
   * A milestone's page read (AFK-2752, AFK-2905): renaming the milestone
   * is a write it shows.
   */
  {
    name: "a milestone's page read",
    url: () => `/api/products/${board.id}/plan?milestones`,
    get: (r) => plan(r, { params: Promise.resolve({ id: board.id }) }),
    related: async (n) => {
      await updateTodo(BY_PLATFORM, milestone.id, { title: `Milestone renamed ${n}` });
      return `Milestone renamed ${n}`;
    },
  },
  /*
   * A todo pane's references (AFK-784): every todo and document is searched
   * for the ref, so a write that names it is the related one.
   */
  {
    name: "a todo pane's references, named by a todo",
    url: () => `/api/todos/${board.hub.ref}/references`,
    get: (r) => references(r, { params: Promise.resolve({ id: board.hub.ref }) }),
    related: async (n) => {
      await createTodo(board.id, `Mentions the hub ${n}`, BY_HUMAN, `Follows on from ${board.hub.ref}.`);
      return `Mentions the hub ${n}`;
    },
  },
  {
    name: "a todo pane's references, named by a document",
    url: () => `/api/todos/${board.hub.ref}/references`,
    get: (r) => references(r, { params: Promise.resolve({ id: board.hub.ref }) }),
    related: async (n) => {
      await createDoc({ productId: board.id }, `Cites the hub ${n}`, `See ${board.hub.ref}.`);
      return `Cites the hub ${n}`;
    },
  },
  /*
   * The Security lead's guardrail and vulnerability cards (AFK-3567): a
   * newly settled hold, and a newly opened CRITICAL, are writes each shows.
   */
  {
    name: "the Security lead's guardrail card",
    url: () => `/api/products/${board.id}/guardrails`,
    get: (r) => guardrails(r, { params: Promise.resolve({ id: board.id }) }),
    related: async (n) => {
      const todo = await createTodo(board.id, `Guarded ${n}`, BY_HUMAN);
      const hold = await createGuardrailHold({
        productId: board.id,
        repoName: "app",
        ref: todo.ref,
        todoId: todo.id,
        sessionId: null,
        branch: "guarded",
        landingId: null,
        what: "A guarded change",
        digest: `related-${n}`,
        guarded: [".afk/guardrails.yaml"],
        others: [],
        diff: "a diff",
      });
      await judgeGuardrailHold(hold.id, "approve", "Fine", "The fence");
      return `Guarded ${n}`;
    },
  },
  {
    name: "the Security lead's vulnerability card",
    url: () => `/api/products/${board.id}/vulnerabilities`,
    get: (r) => vulnerabilities(r, { params: Promise.resolve({ id: board.id }) }),
    related: async (n) => {
      await recordVulnerabilityScan(board.id, "repo:related", { readings: [{ advisory: `CVE-related-${n}`, package: "left-pad", installedVersion: "1.0.0", severity: "CRITICAL" }] });
      return `CVE-related-${n}`;
    },
  },
];

beforeAll(async () => {
  board = await boardProduct("Memo board");
  await addUnits(board, 2);
  onActivity = await createTodo(board.id, "Active, renamed later", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, onActivity.id, true);
  milestone = await createTodo(board.id, "A milestone, renamed later", BY_HUMAN);
  await addTodoNeed(BY_PLATFORM, milestone.id, board.last.id);
  await setMilestone(BY_PLATFORM, milestone.id, true);
});

beforeEach(() => {
  forgetReads();
  vi.restoreAllMocks();
});

/**
 * The clock moved on to just after a bucket's end, still running with real
 * time (AFK-3055). The Inbox and the orders stand only to the end of their
 * time bucket, so a read settled just before one ends is read again, whole,
 * by the next request, which a test that counts its statements would read as
 * the memo missing.
 */
function atBucketStart(): void {
  const bucket = Math.max(INBOX_KEEP_MS, ORDERS_KEEP_MS);
  expect([bucket % INBOX_KEEP_MS, bucket % ORDERS_KEEP_MS]).toEqual([0, 0]);
  const real = Date.now.bind(Date);
  const shift = bucket - (real() % bucket) + 1;
  vi.spyOn(Date, "now").mockImplementation(() => real() + shift);
}

/** The route's answer as a tab holds it once it has settled. */
async function settled(route: Route): Promise<string> {
  // The first read can start work that moves in-memory state (a repo
  // index's first build says so by hand), so ask until an ask is answered
  // from the memo.
  let etag: string | null = null;
  for (let i = 0; i < 5; i++) {
    const res = await route.get(req(route.url(), etag));
    if (res.status === 304) return etag!;
    expect(res.status).toBe(200);
    etag = res.headers.get("ETag");
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`${route.name} never settled`);
}

describe("an unchanged read", () => {
  beforeEach(atBucketStart);

  it.each(ROUTES.map((r) => [r.name, r] as const))(
    "answers %s with a 304 and no statement after a nudge from an unrelated write",
    async (_name, route) => {
      const etag = await settled(route);
      await savePushDevice(`https://push.example/${route.name}`, "key", "auth", "A phone");
      const { value: res, count } = await countStatements(() => route.get(req(route.url(), etag)), { warm: true });
      expect(res.status).toBe(304);
      expect(res.headers.get("ETag")).toBe(etag);
      expect(await res.text()).toBe("");
      expect(count).toBe(0);
    },
  );

  it.each(ROUTES.map((r) => [r.name, r] as const))("still shows %s a related write", async (_name, route) => {
    const etag = await settled(route);
    const said = await route.related(Date.now());
    const res = await route.get(req(route.url(), etag));
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).not.toBe(etag);
    expect(await res.text()).toContain(said);
  });

  it("serves a tab without the ETag the remembered body, with no statement", async () => {
    const route = ROUTES[0];
    const etag = await settled(route);
    const { value: res, count } = await countStatements(() => route.get(req(route.url())), { warm: true });
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe(etag);
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(count).toBe(0);
  });

  it("is recomputed after a hand nudge, which stands for state in no table", async () => {
    const route = ROUTES[0];
    const etag = await settled(route);
    nudge();
    const { value: res, count } = await countStatements(() => route.get(req(route.url(), etag)), { warm: true });
    expect(res.status).toBe(304);
    expect(count).toBeGreaterThan(0);
  });

  it("is recomputed once it has stood the memo's limit", async () => {
    const route = ROUTES[0];
    const etag = await settled(route);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + MEMO_KEEP_MS);
    const { count } = await countStatements(() => route.get(req(route.url(), etag)), { warm: true });
    expect(count).toBeGreaterThan(0);
  });

  it("is computed once for tabs that ask at once", async () => {
    const route = ROUTES[0];
    await settled(route);
    await route.related(1_000);
    const one = await countStatements(() => route.get(req(route.url())), { warm: true });
    await route.related(2_000);
    const three = await countStatements(
      () => Promise.all([route.get(req(route.url())), route.get(req(route.url())), route.get(req(route.url()))]),
      { warm: true },
    );
    expect(three.count).toBe(one.count);
  });
});

describe("what a remembered read stands on", () => {
  it("is left standing by the SDK's own events, and recomputed by any other event (AFK-729)", async () => {
    let runs = 0;
    const read = () =>
      remember("last words", async () => {
        runs++;
        return await lastSaidBySession([board.hubSession]);
      });
    await read();
    await appendSessionEvent(board.hubSession, "sdk", { type: "stream_event", event: { type: "content_block_delta" } });
    await read();
    expect(runs).toBe(1);
    await appendSessionEvent(board.hubSession, "status", { status: "idle" });
    await read();
    expect(runs).toBe(2);
  });

  it("is left standing by a running check's tail, on Overview, which reads check_runs (AFK-2288)", async () => {
    const page: Route = { name: "Overview", url: () => "/api/overview", get: (r) => overview(r), related: async () => "" };
    // A landing that failed its check, whose runs Overview reads, and one still running.
    const product = await createProduct("Memo checks");
    const repo = (await createProductRepo(product.id, "memo-app")).name;
    const base = { productId: product.id, repoName: repo, sessionId: null, ref: "MEMO-1" };
    const failed = await createLanding({ ...base, branch: "red", headSha: "1" });
    await finishCheckRun((await startCheckRun({ productId: product.id, repoName: repo, landingId: failed.id, name: "suite", trigger: "land", sha: "1" })).id, "failed", "red");
    await updateLanding(failed.id, { state: "failed" });
    const running = await createLanding({ ...base, branch: "running", headSha: "2" });
    await updateLanding(running.id, { state: "running", step: "checking" });
    const run = await startCheckRun({ productId: product.id, repoName: repo, landingId: running.id, name: "suite", trigger: "land", sha: "2" });

    atBucketStart();
    const etag = await settled(page);
    await checkRunOutput(run.id, "so far");
    await checkRunOutput(run.id, "so far, and more");
    const { value: res, count } = await countStatements(() => page.get(req(page.url(), etag)), { warm: true });
    expect(res.status).toBe(304);
    expect(count).toBe(0);
    // A run's end is a write to check_runs, which it reads again.
    await finishCheckRun(run.id, "passed", "so far, and more, and done");
    const again = await countStatements(() => page.get(req(page.url(), etag)), { warm: true });
    expect(again.count).toBeGreaterThan(0);
  });

  it("is left standing by the runner's bookkeeping", async () => {
    let runs = 0;
    const read = () =>
      remember("a session", async () => {
        runs++;
        return await getSession(board.hubSession);
      });
    await read();
    await setRunnerSeq(board.hubSession, 7);
    await read();
    expect(runs).toBe(1);
  });
});

describe("remember", () => {
  it("stands an answer used inside another no longer than the inner one's bucket", async () => {
    const inner = () => remember("inner", async () => "inner", { bucketMs: 10_000 });
    let outerRuns = 0;
    const outer = () =>
      remember("outer", async () => {
        outerRuns++;
        return await inner();
      });
    const now = Math.floor(Date.now() / 10_000) * 10_000 + 1;
    vi.spyOn(Date, "now").mockReturnValue(now);
    await outer();
    await outer();
    expect(outerRuns).toBe(1);
    vi.spyOn(Date, "now").mockReturnValue(now + 10_000);
    await outer();
    expect(outerRuns).toBe(2);
  });

  it("stands an answer no later than the time it names, and not at all where that time has passed (AFK-11787)", async () => {
    let runs = 0;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const naming = (at: number) =>
      remember(`naming ${at}`, async () => {
        runs++;
        standUntil(at);
        return at;
      });
    await naming(now + 1_000);
    await naming(now + 1_000);
    expect(runs).toBe(1);
    vi.spyOn(Date, "now").mockReturnValue(now + 1_000);
    await naming(now + 1_000);
    expect(runs).toBe(2);
    await naming(now - 1);
    await naming(now - 1);
    expect(runs).toBe(4);
  });

  it("does not remember what a key's keep refuses", async () => {
    let runs = 0;
    const read = () => remember("refused", async () => ++runs, { keep: () => false });
    await read();
    await read();
    expect(runs).toBe(2);
  });

  // AFK-3914. A look at the Inbox in a quiet hour need not wait for a whole
  // fresh read because ten seconds went by: only a write makes it wait.
  describe("with lastRead", () => {
    const bucket = 10_000;
    let now: number;
    let runs: number;
    let gate: Promise<void>;
    let open: () => void;
    const read = (key: string) =>
      remember(
        key,
        async () => {
          const n = ++runs;
          await gate;
          return n;
        },
        { bucketMs: bucket, lastRead: true },
      );

    beforeEach(() => {
      now = Math.floor(Date.now() / bucket) * bucket + 1;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      runs = 0;
      gate = Promise.resolve();
    });

    function holdNextRun() {
      gate = new Promise((r) => (open = r));
    }

    it("answers the last read once only its time has run out, while one read runs behind it", async () => {
      expect(await read("late 1")).toBe(1);
      now += bucket;
      holdNextRun();
      // Neither waits for the read behind them, which is under way and held.
      expect(await read("late 1")).toBe(1);
      expect(await read("late 1")).toBe(1);
      expect(runs).toBe(2);
      open();
      await vi.waitFor(async () => expect(await read("late 1")).toBe(2));
      expect(runs).toBe(2);
    });

    it("waits for a fresh read where something it read has moved", async () => {
      expect(await read("late 2")).toBe(1);
      now += bucket;
      nudge();
      expect(await read("late 2")).toBe(2);
    });

    it("waits for a fresh read once the last stood the memo's limit", async () => {
      expect(await read("late 3")).toBe(1);
      now += MEMO_KEEP_MS;
      expect(await read("late 3")).toBe(2);
    });

    it("leaves an answer that used a last read standing no longer than that read", async () => {
      let outerRuns = 0;
      const outer = () =>
        remember("late outer", async () => {
          outerRuns++;
          return await read("late 4");
        });
      await outer();
      now += bucket;
      holdNextRun();
      expect(await outer()).toBe(1);
      expect(await outer()).toBe(1);
      // The outer answer kept nothing of its own while the read behind ran.
      expect(outerRuns).toBe(3);
      open();
      await vi.waitFor(async () => expect(await outer()).toBe(2));
      const settledRuns = outerRuns;
      await outer();
      expect(outerRuns).toBe(settledRuns);
    });
  });

  it("logs what its fresh computations were for, the most computed first, and counts again", async () => {
    const said = vi.spyOn(log, "info").mockImplementation(() => {});
    sayFresh();
    said.mockClear();
    const read = () => remember("fresh causes", async () => "x");
    await read();
    nudge();
    await read();
    nudge();
    await read();
    sayFresh();
    expect(said).toHaveBeenCalledWith("read-memo", "fresh causes computed 3 times: a hand nudge 2, first 1");
    said.mockClear();
    sayFresh();
    expect(said).not.toHaveBeenCalled();
  });
});
