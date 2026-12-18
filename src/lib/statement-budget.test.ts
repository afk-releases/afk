import { beforeAll, describe, expect, it } from "vitest";
import { assembleProductContext } from "./context";
import { productTools } from "./harness-mcp";
import { TODO_MODES } from "./session-specs";
// The session factories (AFK-5214), wired as the server's take-over wires them, so a briefing this builds has its harness server.
import "./session-wire";
import { createDoc, getDoc, updateDoc } from "./store/bound/docs";
import { createProduct } from "./store/bound/products";
import { createTodo, setTodoState, updateTodo } from "./store/bound/todo-writes";
import { BY_HUMAN, type Todo, BY_PLATFORM } from "./domain/todos";
import { countClocked } from "./store/connection";
import type { TextTool } from "./harness-tool";
import {
  addUnits,
  boardProduct,
  expectGrowth,
  forgetHeld,
  measure,
  measuresDiffer,
  medianMeasure,
  type BoardProduct,
  type Measure,
} from "./statement-budget";

/**
 * The hot paths' statement budgets (AFK-720, part 2 of
 * [the plan](doc:c7dab61a-fdfc-4501-8d60-42aec7780044)). Each path is
 * measured on one board at N units per product and again once it holds 2N;
 * how a unit is made is `addUnit`'s. A path that grows today holds its growth
 * as a ceiling naming the todo that brings it to zero, and that todo lowers
 * the number as it lands.
 */
const N = 2;

type Path = {
  name: string;
  call: (board: BoardProduct[]) => Promise<unknown>;
  growth: number;
  by?: string;
  /** Where the path's whole count is held too, not only its growth: exactly this, at N and at 2N. */
  count?: number;
  /** What a poll would find already done, run before each measure and not counted. */
  warm?: (board: BoardProduct[]) => Promise<void>;
};

/**
 * The hub's Do's tools, built once per product before anything is measured,
 * as a session builds its surface once at spawn: a call is the tool's own
 * statements.
 */
const surfaces = new Map<string, TextTool[]>();

async function surfaceFor(p: BoardProduct) {
  surfaces.set(p.id, (await productTools(p.id, p.hubSession, p.hub.id)) as TextTool[]);
}

/** One of the hub's Do's tools, called as the session would. */
async function call(p: BoardProduct, name: string, input: Record<string, unknown>) {
  const tool = surfaces.get(p.id)!.find((t) => t.name === name)!;
  return await tool.run(input as never);
}

let writes = 0;

/** A closed todo on each product, made once and read by ref. */
const closedRef = new Map<string, string>();

/** The Do's briefing: the product's context, and the spec a spawn builds on it. */
async function briefing(p: BoardProduct) {
  await assembleProductContext(p.id);
  return await TODO_MODES.do.spec(p.hub.id, p.hubSession);
}

/*
 * The routes' reads moved to `route-budgets.test.ts` (AFK-1744), which holds
 * every GET route to a budget of statements, subprocesses, fetches and
 * payload. The tools' and the briefing's stay here.
 */
const PATHS: Path[] = [
  /*
   * The tools' reads (AFK-728): the hub's sessions filed a todo per unit and
   * the exploration filed every unit's, so what came of the questions routed
   * to them is read across a growing set of sessions; it is three statements
   * however big. The briefing counts the board by aggregate and names the
   * first documents. Its delivery targets (AFK-636) are one read per
   * product context it assembles, two in a Do's, and its declared tools
   * (AFK-991) the same, and its delivery chains (AFK-1002) the same. Its todo's designs
   * (AFK-847) are one more, and an epic's another where it is in one.
   * The caller's reach (AFK-993) is one more: its product, client, siblings
   * and grants in a single read. An exploration's own place, a session, is
   * one beyond that. The filer's plans and designs (AFK-1315) are two more —
   * its documents and its designs — on a todo's read, an exploration's and
   * the Do's briefing, where an epic's documents were read before. Its
   * policies (AFK-1742) are one read per product context, two in a Do's.
   */
  /*
   * A todo that might have dates (AFK-3406) also reads them: the one reading
   * of the orders every nudge's read shares (`sharedOrders`), which a counted
   * call works out afresh. It is every product's order and its cell's
   * schedule, flat in the board's size (`order-cold.test.ts`), and a memo hit
   * between writes otherwise: 26 statements, each one set-based over the
   * live products (their open work, placements, needs, epics, paces, pools
   * and their weekly readings over the meter guard's window, AFK-8265,
   * the guard's points as the installation sets them, AFK-8998, landings and
   * cells), none per todo or per product, and two a pool its products draw
   * on (AFK-11735): a start's spend, from its 7 days of readings and the
   * sweep's starts, as the guard reads it (`startsReader`), and a third, the
   * starts in the rate's window, where the sweep started any. Its hourly
   * caches (the projection's averages, a pool's start spend) are what a
   * poll finds warm. A todo that can't have
   * dates (closed, on Activity, a hold, iced, scheduled or waiting) reads none
   * (`mayHaveDates`): a closed todo a person filed reads in 5.
   */
  {
    name: "read_todo",
    call: ([p]) => call(p, "read_todo", { todo_id: p.hub.ref }),
    warm: async ([p]) => void (await call(p, "read_todo", { todo_id: p.hub.ref })),
    growth: 0,
    count: 41,
  },
  {
    name: "read_todo on a closed todo",
    call: ([p]) => call(p, "read_todo", { todo_id: closedRef.get(p.id)! }),
    warm: async ([p]) => {
      if (closedRef.has(p.id)) return;
      const t = await createTodo(p.id, "Closed already", BY_HUMAN);
      await setTodoState(BY_PLATFORM, t.id, "closed", "done");
      closedRef.set(p.id, t.ref);
    },
    growth: 0,
    count: 5,
  },
  {
    name: "read_todo on an exploration",
    call: ([p]) => call(p, "read_todo", { todo_id: p.originRef }),
    growth: 0,
    count: 14,
  },
  /* No auto-mode settings since AFK-1010, which took its three statements away.
     AFK-9816 added three: the client's read uses, one read in each of the two
     contexts and one in the surface's wiki grant, whose client the seat carries.
     AFK-10228 added one: the Click ops switch, which the sourcing order reads at spawn.
     AFK-14265 added three: the product's reach (`reachInputs`: its client, its siblings
     and its grants), which `editsAcross` reads for the peers paragraph.
     AFK-14299 added two: the client's open requests and the work that needs them,
     which the teams line reads, set-based, so the count stays flat as they grow.
     AFK-14442 added two: the client's teams' open linked issues, read beside its
     open requests on each of the briefing's two reads of the teams line. */
  { name: "the Do briefing", call: ([p]) => briefing(p), growth: 0, count: 46 },
];

/**
 * The write tools, each run once at each size on the hub, which every unit's
 * todo needs. Their own board, measured after the reads': what they write
 * would otherwise be on the reads' board at 2N and not at N.
 */
/*
 * Each write tool is the tool's own read of what it writes — its reach and
 * refusals — and then the write, one statement (AFK-727). `add_todo` reads
 * the product it files on and the prefix the ref is minted under. Since
 * AFK-993 every write but a filing reads the caller's reach first, one
 * statement, and a document's write also reads where its owner is. Since
 * AFK-1040 a filing also reads whose its session's work is, one statement,
 * for the todo's owner.
 */
const WRITES: Path[] = [
  { name: "add_todo", call: ([p]) => call(p, "add_todo", { title: `Filed ${++writes}` }), growth: 0, count: 4 },
  {
    name: "update_todo",
    call: ([p]) => call(p, "update_todo", { todo_id: p.hub.ref, title: `Hub ${++writes}` }),
    growth: 0,
    count: 3,
  },
  {
    name: "edit_todo",
    call: ([p]) => call(p, "edit_todo", { todo_id: p.hub.ref, old_string: "every unit", new_string: `every unit (${++writes})` }),
    growth: 0,
    count: 3,
  },
  // AFK-11139 added one: the close takes the todo off the credentials that name it.
  { name: "close_todo", call: ([p]) => call(p, "close_todo", { todo_id: p.last.ref }), growth: 0, count: 4 },
  {
    name: "update_doc",
    call: ([p]) => call(p, "update_doc", { doc_id: p.lastDoc, content: `Rewritten ${++writes}.` }),
    growth: 0,
    count: 4,
  },
  {
    name: "edit_doc",
    call: ([p]) => call(p, "edit_doc", { doc_id: p.lastDoc, old_string: "Rewritten", new_string: "Edited" }),
    growth: 0,
    count: 4,
  },
];

/** Measure every path on a board of two products at N units each, and again at 2N. */
function budgets(title: string, paths: Path[]) {
  describe(title, () => {
    const small = new Map<string, Measure>();
    const large = new Map<string, Measure>();

    beforeAll(async () => {
      const board = [await boardProduct(`${title} one`), await boardProduct(`${title} two`)];
      for (const p of board) await surfaceFor(p);
      for (const p of board) await addUnits(p, N);
      for (const path of paths) {
        await path.warm?.(board);
        small.set(path.name, await measure(() => path.call(board)));
      }
      for (const p of board) await addUnits(p, N);
      for (const path of paths) {
        await path.warm?.(board);
        large.set(path.name, await measure(() => path.call(board)));
      }
    }, 120_000);

    for (const path of paths) {
      it(`${path.name} makes as many statements at 2N as at N`, () => {
      expectGrowth(path.name, small.get(path.name)!, large.get(path.name)!, path);
      });
      if (path.count !== undefined) {
        it(`${path.name} makes ${path.count} statements`, () => {
          for (const m of [small.get(path.name)!, large.get(path.name)!]) {
            expect(m.statements, `${path.name} made ${m.count}`).toHaveLength(path.count!);
          }
        });
      }
    }
  });
}

budgets("statement budgets: the board grows", PATHS);
budgets("statement budgets: the write tools", WRITES);

/*
 * The single-row writes themselves (AFK-727): each is one guarded statement
 * and needs no transaction, so it holds the lock no time at all. Filing reads
 * the prefix the ref is minted under first.
 */
describe("statement budgets: a single-row write is one statement", () => {
  const writes: {
    name: string;
    count: number;
    /** What the caller read before the write, read outside the count. */
    read?: (doc: string) => Promise<string>;
    call: (todo: string, doc: string, product: string, read?: string) => Promise<unknown>;
  }[] = [
    { name: "updateTodo", count: 1, call: (todo) => updateTodo(BY_PLATFORM, todo, { title: `Renamed ${++writes_}` }) },
    // The close, then the one guarded statement taking the todo off the credentials that name it (AFK-11139).
    { name: "setTodoState, closing", count: 2, call: (todo) => setTodoState(BY_PLATFORM, todo, "closed") },
    { name: "setTodoState, reopening", count: 1, call: (todo) => setTodoState(BY_PLATFORM, todo, "open") },
    { name: "createTodo", count: 2, call: (_todo, _doc, product) => createTodo(product, `Filed ${++writes_}`, BY_HUMAN) },
    // Versioned against the text the caller read (AFK-1969), as every tool passes it.
    {
      name: "updateDoc",
      count: 1,
      read: async (doc) => (await getDoc(doc))!.content,
      call: (_todo, doc, _product, read) => updateDoc(doc, { content: `Rewritten ${++writes_}` }, null, { read }),
    },
  ];
  let writes_ = 0;
  for (const write of writes) {
    it(`${write.name} makes ${write.count}`, async () => {
      const product = await createProduct(`Single ${write.name}`);
      const todo = await createTodo(product.id, "One", BY_HUMAN);
      const doc = await createDoc({ productId: product.id }, "One", "Content.");
      const read = await write.read?.(doc.id);
      const { statements } = await measure(() => write.call(todo.ref, doc.id, product.id, read));
      expect(statements).toHaveLength(write.count);
    });
  }
});

/*
 * Statements the clock sets (AFK-9248): Metrics reads a part an hour of
 * today, so two measures an hour's turn apart make different counts on the
 * same board. A part tells the count so, and the growth leaves those out,
 * while a statement for each row inside a part still grows.
 */
describe("statement budgets: statements the clock sets", () => {
  let doc = "";
  beforeAll(async () => {
    doc = (await createDoc({ productId: (await createProduct("Clocked")).id }, "One", "Content.")).id;
  });
  /** `parts` parts the clock cuts, each one statement and one more for each of its `rows`. */
  const look = (parts: number, rows = 0) =>
    measure(async () => {
      for (let i = 0; i < parts; i++) {
        countClocked();
        await getDoc(doc);
        for (let r = 0; r < rows; r++) await getDoc(doc);
      }
    });

  it("passes two measures that differ only by the parts the clock cut", async () => {
    const [before, after] = [await look(3), await look(4)];
    expect([before.count, before.clocked, after.count, after.clocked]).toEqual([3, 3, 4, 4]);
    expectGrowth("A look an hour on", before, after, { growth: 0 });
  });

  it("fails a statement for each row inside a part, saying how many of each count the clock set", async () => {
    const [small, large] = [await look(3, 1), await look(3, 2)];
    expect(() => expectGrowth("A look over more rows", small, large, { growth: 0 })).toThrow(
      /makes 6 statements \(3 set by the clock\) at N and 9 statements \(3 set by the clock\) at 2N: it grows by 3/,
    );
  });
});

/*
 * What a failure names (AFK-10053): a measure one statement short at 2N, its
 * todos served from a cache a refresh beside it refilled, names the
 * statement the measure at N made and it lacks, as one more names what grew.
 */
describe("statement budgets: what a measure that differs names", () => {
  const of = (statements: string[], more: Partial<Measure> = {}): Measure => ({ count: statements.length, statements, chain: [], spawned: [], fetched: [], bytes: null, ...more });
  const plan = ["SELECT * FROM products", "SELECT * FROM todos WHERE product_id = $1", "SELECT * FROM epics"];

  it("names the statement only the smaller measure made, signed", () => {
    const short = plan.filter((t) => !t.includes("todos"));
    expect(() => expectGrowth("A Plan at a tried pace", of(plan), of(short), { growth: 0 })).toThrow(/grows by -1[\s\S]*\n {2}-1 {2}SELECT \* FROM todos WHERE product_id = \$1/);
  });

  it("names a statement that grew, signed", () => {
    expect(() => expectGrowth("A Plan at a tried pace", of(plan), of([...plan, plan[1]]), { growth: 0 })).toThrow(/grows by 1[\s\S]*\n {2}\+1 {2}SELECT \* FROM todos/);
  });

  it("takes the median of three measures figure by figure, outvoting a stray either way", () => {
    const stray = of([...plan, "SELECT * FROM delivery_targets"], { chain: ["a", "b", "c"] });
    const short = of(plan.slice(1), { spawned: ["git"] });
    expect(measuresDiffer(of(plan), stray)).toBe(true);
    expect(measuresDiffer(of(plan), of([...plan]))).toBe(false);
    const m = medianMeasure([stray, of(plan, { chain: ["a"] }), short]);
    expect([m.count, m.statements, m.chain, m.spawned]).toEqual([3, plan, ["a"], []]);
  });

  it("reads the statements less the clock's, so a turn of the hour is no difference", () => {
    expect(measuresDiffer(of(plan, { clocked: 1 }), of([...plan, "SELECT * FROM hours"], { clocked: 2 }))).toBe(false);
  });
});

describe("statement budgets: what a rehearsal forgets", () => {
  /* A hold read again asks `tailscale`, so the tailnet's name is kept, its stand renewed, not forgotten (AFK-10149). */
  it("keeps the tailnet's name held fresh, and forgets the user it read", () => {
    const g = globalThis as unknown as { __afkUser?: unknown; __afkUserName?: { login: string; name: string | null; at: number } };
    const was = { user: g.__afkUser, name: g.__afkUserName };
    try {
      g.__afkUser = { login: "fixture@acme.test", at: 0 };
      g.__afkUserName = { login: "fixture@acme.test", name: null, at: Date.now() - 10 * 60_000 };
      const before = Date.now();
      forgetHeld();
      expect(g.__afkUser).toBeUndefined();
      expect(g.__afkUserName).toEqual({ login: "fixture@acme.test", name: null, at: expect.any(Number) });
      expect(g.__afkUserName!.at).toBeGreaterThanOrEqual(before);
      delete g.__afkUserName;
      forgetHeld();
      expect(g.__afkUserName).toBeUndefined();
    } finally {
      g.__afkUser = was.user;
      g.__afkUserName = was.name;
    }
  });
});
