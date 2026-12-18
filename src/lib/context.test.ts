import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { assembleProductContext, DOC_LIST_LIMIT, epicsSince } from "./context";
import { createClient } from "./store/bound/clients";
import { createDoc } from "./store/bound/docs";
import { createEpic, epicsForBriefing, setTodoEpic } from "./store/bound/epics";
import { addTodoNeed } from "./store/bound/needs";
import { createProduct, createProductRepo, getProduct, recordUxPass, setProductRepoArchived, setTodoIced, updateProductRepo } from "./store/bound/products";
import { createTodo, fileHold, setTodoState } from "./store/bound/todo-writes";
import { createTeam, teamOfProduct } from "./store/bound/teams";
import { putDeliveryTarget } from "./store/bound/deliveries";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";

/** A stat of a checkout's docs/store a test holds, as a cold volume would; every other call is the real one. */
const slow = vi.hoisted(() => ({ hold: null as null | { entered: () => void; release: Promise<void> } }));
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const stat = (async (...args: Parameters<typeof real.stat>) => {
    const hold = slow.hold;
    if (hold && String(args[0]).endsWith(path.join("docs", "store"))) {
      hold.entered();
      await hold.release;
    }
    return real.stat(...args);
  }) as typeof real.stat;
  return { ...real, default: { ...real, stat }, stat };
});

/**
 * AFK-147's reason for existing: one product's six retired repos sat in every
 * session's briefing reading NO CHECKOUT, as places a session could still be
 * sent. Archived, a repo is simply not there.
 */
describe("an archived repo", () => {
  it("is not in the briefing", async () => {
    const product = await createProduct(`Q${Math.round(performance.now() * 1000)}`);
    await createProductRepo(product.id, "api");
    await createProductRepo(product.id, "retired");
    await setProductRepoArchived(product.id, "retired", true);
    const briefing = await assembleProductContext(product.id);
    expect(briefing).toContain("## Repo `api`");
    expect(briefing).not.toContain("retired");
  });
});

/**
 * AFK-1427: on a hub a session works in its cell, whose checkout is its pod's
 * own, so a repo there starts on the lander; "direct to main" left a Do's
 * work in its pod. On a Mac a new repo still lands direct.
 */
describe("a new repo's landing", () => {
  it("is through the lander on a hub, and direct on a Mac", async () => {
    const product = await createProduct(`L${Math.round(performance.now() * 1000)}`);
    const before = process.env.AFK_HUB;
    try {
      process.env.AFK_HUB = "1";
      expect((await createProductRepo(product.id, "onhub")).lander).toBe(true);
      delete process.env.AFK_HUB;
      expect((await createProductRepo(product.id, "onmac")).lander).toBe(false);
    } finally {
      if (before === undefined) delete process.env.AFK_HUB;
      else process.env.AFK_HUB = before;
    }
    const briefing = await assembleProductContext(product.id);
    expect(briefing).toMatch(/## Repo `onhub`[\s\S]*Landing: through `land`/);
  });
});

/**
 * The UX pass's stamp (AFK-747): a demo pass walks what changed since it, as
 * the codebase pass walks each repo's commits since its own.
 */
describe("the UX pass line", () => {
  const line = async (productId: string) =>
    (await assembleProductContext(productId)).split("\n").find((l) => l.startsWith("UX pass:"));

  it("says never run, then when the last pass was stamped", async () => {
    const product = await createProduct(`U${Math.round(performance.now() * 1000)}`);
    expect(await line(product.id)).toBe("UX pass: never run");
    const stamped = (await recordUxPass(product.id))!;
    expect(await line(product.id)).toBe(`UX pass: last at ${stamped.lastUxPassAt}`);
  });
});

/**
 * The briefing's per-repo landing line — where a session actually learns
 * which route it takes, as opposed to `preambles.ts`, which teaches it what
 * the routes *are*. Both have to be right for a session to land correctly,
 * and they are written in different files by different rules: the preamble is
 * doctrine and unconditional, this is a fact about one repo.
 */
describe("a repo's landing line", () => {
  async function lineFor(patch: Parameters<typeof updateProductRepo>[2]): Promise<string> {
    const product = await createProduct(`P${Math.round(performance.now() * 1000)}`);
    await createProductRepo(product.id, "api", { remoteUrl: "git@x:a/b.git" });
    await updateProductRepo(product.id, "api", patch);
    const line = (await assembleProductContext(product.id))
      .split("\n")
      .find((l) => l.startsWith("Landing:"));
    return line ?? "";
  }

  it("says the default route says nothing about holding", async () => {
    const line = await lineFor({});
    expect(line).toContain("direct to main");
    expect(line).not.toContain("HELD");
  });

  /* Everything up to the merge is unchanged, so the line has to name the two
     steps that still happen — otherwise "do not push" reads as "do not
     land", and a session stops at the commit. */
  it("holds the push while keeping the merge and the run restart", async () => {
    const line = await lineFor({ autoPush: false });
    expect(line).toContain("merge --ff-only");
    expect(line).toContain("PUSH HELD");
    expect(line).toContain("restart the run");
    expect(line).toContain("do not push");
  });
});

/**
 * AFK-10308: a Verify ask on afk's own repo on a hub reads the document lines
 * the todo's sessions added, so that repo's landing line says so, and no
 * other repo's does: a Do of another product, or off a hub, would be told of
 * a refusal it never meets.
 */
describe("the landing line on afk's own repo on a hub", () => {
  async function linesOn(hub: boolean, slug: (s: string) => string): Promise<Record<string, string>> {
    const name = `P${Math.round(performance.now() * 1000)}`;
    const product = await createProduct(name);
    for (const repo of ["afk", "api"]) {
      await createProductRepo(product.id, repo, { remoteUrl: `git@x:a/${repo}.git` });
      await updateProductRepo(product.id, repo, { lander: true });
    }
    const was = { hub: process.env.AFK_HUB, platform: process.env.AFK_HISTORY_PLATFORM };
    if (hub) process.env.AFK_HUB = "1";
    else delete process.env.AFK_HUB;
    process.env.AFK_HISTORY_PLATFORM = slug((await getProduct(product.id))!.slug!);
    try {
      const lines = (await assembleProductContext(product.id)).split("\n");
      const landing = (repo: string) => lines[lines.indexOf(`## Repo \`${repo}\``) + 1 + lines.slice(lines.indexOf(`## Repo \`${repo}\``) + 1).findIndex((l) => l.startsWith("Landing:"))];
      return { afk: landing("afk"), api: landing("api") };
    } finally {
      for (const [k, v] of [["AFK_HUB", was.hub], ["AFK_HISTORY_PLATFORM", was.platform]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it("names the gate on afk's repo of the platform product on a hub, and nowhere else", async () => {
    const onHub = await linesOn(true, (s) => s);
    expect(onHub.afk).toContain("Documents ahead of the hub: on this repo `wait_for`'s `verify` also reads");
    expect(onHub.afk).toContain('holds from the landing, and is tied "at a commit carrying <your ref>" instead.');
    expect(onHub.api).not.toContain("Documents ahead of the hub");
    expect((await linesOn(false, (s) => s)).afk).not.toContain("Documents ahead of the hub");
    expect((await linesOn(true, () => "another-product")).afk).not.toContain("Documents ahead of the hub");
  });
});

/**
 * AFK-166: `export_docs`' description says to run it after changing an
 * exported document, but a session holds that only once it has loaded the
 * tool. A repo carrying the copy says so in the briefing instead, and one
 * that doesn't says nothing. Since AFK-1463 the line says the lander
 * re-exports it, so there is no export_docs to run.
 */
describe("a repo's docs line", () => {
  it("says the lander keeps docs/store/ in step only where the checkout carries it", async () => {
    const product = await createProduct(`D${Math.round(performance.now() * 1000)}`);
    await createProductRepo(product.id, "api");
    await createProductRepo(product.id, "web");
    const repos = (await getProduct(product.id))!.repos;
    const api = repos.find((r) => r.name === "api")!;
    const web = repos.find((r) => r.name === "web")!;
    mkdirSync(path.join(api.localPath, "docs", "store"), { recursive: true });
    mkdirSync(web.localPath, { recursive: true });
    try {
      const blocks = (await assembleProductContext(product.id)).split("\n## Repo ");
      const apiBlock = blocks.find((b) => b.startsWith("`api`"))!;
      const webBlock = blocks.find((b) => b.startsWith("`web`"))!;
      expect(apiBlock).toMatch(/^Docs: docs\/store\/ .*the lander re-exports/m);
      expect(webBlock).not.toContain("Docs:");
    } finally {
      rmSync(api.localPath, { recursive: true, force: true });
      rmSync(web.localPath, { recursive: true, force: true });
    }
  });

  it("looks for docs/store/ off the thread, so a slow volume leaves timers running (AFK-14248)", async () => {
    const product = await createProduct(`S${Math.round(performance.now() * 1000)}`);
    await createProductRepo(product.id, "api");
    const api = (await getProduct(product.id))!.repos[0];
    mkdirSync(path.join(api.localPath, "docs", "store"), { recursive: true });
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (slow.hold = { entered: resolve, release: new Promise<void>((r) => (release = r)) }));
    try {
      let settled = false;
      const assembling = assembleProductContext(product.id).then((c) => ((settled = true), c));
      await Promise.race([entered, assembling]);
      expect(settled).toBe(false);
      expect(await new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled), 0))).toBe(true);
      slow.hold = null;
      release();
      expect(await assembling).toMatch(/^Docs: docs\/store\/ /m);
    } finally {
      slow.hold = null;
      rmSync(api.localPath, { recursive: true, force: true });
    }
  });
});

/**
 * The briefing's ref-scope clause. A session can infer the prefix from the
 * first ref it reads; it can never infer the *source*, and the source is what
 * says whether a client's rotation would move this product's refs. AFK-22 was
 * filed because a session guessed, confidently, and guessed wrong.
 */
/**
 * AFK-170. The count says how many open todos can be started, and only once
 * some cannot: a todo with an unmet need is open and ranked, but it is not next.
 */
describe("the briefing's startable count", () => {
  const countFor = async (productId: string) =>
    (await assembleProductContext(productId))
      .split("\n")
      .find((l) => l.startsWith("Todos:")) ?? "";

  it("says nothing about startability while every open todo can be started", async () => {
    const product = await createProduct(`R${Math.round(performance.now() * 1000)}`);
    await createTodo(product.id, "Free", BY_HUMAN);
    expect(await countFor(product.id)).toMatch(/^Todos: 1 open, 0 closed\. /);
  });

  it("counts the startable apart from those needing another todo done first, until it is done", async () => {
    const product = await createProduct(`R${Math.round(performance.now() * 1000)}`);
    const first = await createTodo(product.id, "First", BY_HUMAN);
    const second = await createTodo(product.id, "Second", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, second.id, first.ref);
    expect(await countFor(product.id)).toMatch(
      /^Todos: 2 open \(1 startable, 1 needing another todo done first\), 0 closed\. /,
    );
    await setTodoState(BY_PLATFORM, first.id, "closed", "done");
    expect(await countFor(product.id)).toMatch(/^Todos: 1 open, 1 closed\. /);
  });

  /* AFK-201. An iced todo is open, but not startable. */
  it("counts the iced apart from the startable", async () => {
    const product = await createProduct(`R${Math.round(performance.now() * 1000)}`);
    const first = await createTodo(product.id, "First", BY_HUMAN);
    const second = await createTodo(product.id, "Second", BY_HUMAN);
    await createTodo(product.id, "Third", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, second.id, first.ref);
    await setTodoIced(BY_PLATFORM, first.id, true);
    expect(await countFor(product.id)).toMatch(
      /^Todos: 3 open \(1 startable, 1 needing another todo done first, 1 iced\), 0 closed\. /,
    );
  });
});

/**
 * AFK-8821: a Verify's context leaves out what moves as the board does, so
 * every Verify of a product is briefed alike and reads the briefing from the
 * prompt cache the product's last one wrote.
 */
describe("a context without its counts", () => {
  it("reads the same while todos, documents and a sibling's documents come and go", async () => {
    const client = await createClient(`Steady${Math.round(performance.now() * 1000)}`);
    const product = await createProduct(`Steady${Math.round(performance.now() * 1000)}`, { clientId: client.id, todoPrefix: "STD" });
    const sibling = await createProduct(`Beside${Math.round(performance.now() * 1000)}`, { clientId: client.id });
    for (let i = 0; i < DOC_LIST_LIMIT + 1; i++) await createDoc({ productId: product.id }, `Doc ${String(i).padStart(2, "0")}`, "");
    await createTodo(product.id, "Open", BY_HUMAN);
    const before = await assembleProductContext(product.id, { counts: false });
    await createTodo(product.id, "Another", BY_HUMAN);
    await createDoc({ productId: product.id }, "zz Last in the tree", "");
    await createDoc({ productId: sibling.id }, "Theirs", "");
    expect(await assembleProductContext(product.id, { counts: false })).toBe(before);
    expect(before).toContain("Todos: `list_todos` lists them. Refs mint as STD-");
    expect(before).toContain("- …and more — `list_docs` for the whole tree.");
    expect(before).toContain(`- ${sibling.name} (product_id: ${sibling.id})`);
    // Counted, it moves.
    expect(await assembleProductContext(product.id)).toMatch(/^Todos: 2 open, 0 closed\. /m);
  });
});

describe("the briefing's ref scope", () => {
  let n = 0;

  async function clauseFor(opts: { clientPrefix?: string; ownPrefix?: string }): Promise<string> {
    const client = await createClient(`C${(n += 1)}`, opts.clientPrefix);
    const product = await createProduct(`P${n}`, {
      clientId: client.id,
      todoPrefix: opts.ownPrefix,
    });
    const line = (await assembleProductContext(product.id))
      .split("\n")
      .find((l) => l.startsWith("Todos:"));
    return line ?? "";
  }

  it("names the product's own override as an override, and what it shadows", async () => {
    const line = await clauseFor({ clientPrefix: "ACME", ownPrefix: "WID" });
    expect(line).toContain("Refs mint as WID-");
    expect(line).toContain("this product's own override");
    // The shadowed prefix by name, so "would a rotation move me" is answerable
    // without a second lookup.
    expect(line).toContain("ACME-");
    expect(line).toContain("leave this alone");
  });

  it("says so when the prefix is the client's, not the product's", async () => {
    const line = await clauseFor({ clientPrefix: "ACME" });
    expect(line).toContain("Refs mint as ACME-");
    expect(line).toContain("inherited from client");
    expect(line).toContain("not this product's own");
  });

  it("says nobody chose when neither has", async () => {
    const line = await clauseFor({});
    expect(line).toContain("Refs mint as TODO-");
    expect(line).toContain("chosen by nobody");
  });

  /* The counts still lead the line — the clause is an addition to it, not a
     replacement, and a session that stopped finding them would stop knowing a
     list exists at all. */
  it("keeps the open and closed counts in front of it", async () => {
    expect(await clauseFor({})).toMatch(/^Todos: 0 open, 0 closed\. /);
  });
});

/**
 * The siblings a product has, named in the briefing.
 *
 * AFK-28: a session cannot ask about what it does not know exists. One told
 * to read a sibling product's docs had no way to learn the sibling was
 * there — `list_products` did not say whose a product was — so it went to a
 * copy of those docs in a repo on disk, and then round the tools into sqlite
 * for the ids. Turn one is the only turn that could have caught it, and the
 * briefing is what reaches turn one.
 */
describe("the sibling products in a briefing", () => {
  async function briefingFor(): Promise<{ own: string; sibling: string; text: string }> {
    const client = await createClient(`Sibs${Math.round(performance.now() * 1000)}`);
    const own = await createProduct(`Own${Math.round(performance.now() * 1000)}`, {
      clientId: client.id,
    });
    const sibling = await createProduct(`Sib${Math.round(performance.now() * 1000)}`, {
      clientId: client.id,
    });
    await createDoc({ productId: sibling.id }, "Their architecture", "");
    return { own: own.name, sibling: sibling.name, text: await assembleProductContext(own.id) };
  }

  it("names each sibling with the id list_docs takes and how much is there", async () => {
    const { sibling, text } = await briefingFor();
    expect(text).toContain(`- ${sibling} — 1 documents (product_id:`);
  });

  /* The session's own product is the one thing it already has in full, six
     lines above. Listing it again says the two lists mean different things. */
  it("leaves the session's own product out of them", async () => {
    const { own, text } = await briefingFor();
    const block = text.slice(text.indexOf("### Sibling products"));
    expect(block).not.toContain(`- ${own} `);
  });

  it("says nothing at all when the client owns nothing else", async () => {
    const client = await createClient(`Lone${Math.round(performance.now() * 1000)}`);
    const only = await createProduct(`Only${Math.round(performance.now() * 1000)}`, {
      clientId: client.id,
    });
    expect(await assembleProductContext(only.id)).not.toContain("Sibling products");
  });
});

/**
 * The epics a filing session could join (AFK-1317): open ones and those
 * delivered within 14 days, homed here or with members here — named, because
 * new work avoided existing epics while nothing in front of it named them.
 */
describe("the briefing's epics", () => {
  async function board() {
    const product = await createProduct(`E${Math.round(performance.now() * 1000)}`);
    const elsewhere = await createProduct(`F${Math.round(performance.now() * 1000)}`);
    const epic = async (title: string, label: string | null, on = product.id) =>
      await createEpic({ productId: on, title, label, creatorSessionId: null });
    const member = async (epicId: string, closed = false, on = product.id) => {
      const todo = await createTodo(on, "member", BY_HUMAN);
      await setTodoEpic(BY_PLATFORM, todo.id, epicId);
      if (closed) await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
      return todo;
    };
    return { product, elsewhere, epic, member };
  }

  it("lists the open and the recently delivered, homed here or with a member here, and not by default", async () => {
    const { product, elsewhere, epic, member } = await board();
    const open = await epic("Open work", "Open");
    await member(open.id);
    await member(open.id, true);
    const delivered = await epic("Shipped work", null);
    await member(delivered.id, true);
    await epic("No members yet", null);
    const visiting = await epic("Homed elsewhere", null, elsewhere.id);
    await member(visiting.id);
    const theirs = await epic("Not ours", null, elsewhere.id);
    await member(theirs.id, false, elsewhere.id);

    const briefing = await assembleProductContext(product.id, { epics: true });
    const today = new Date().toISOString().slice(0, 10);
    expect(briefing).toContain("### Epics");
    expect(briefing).toContain(`- ${open.ref} [Open]: Open work\n`);
    expect(briefing).toContain(`- ${delivered.ref}: Shipped work (delivered ${today})`);
    expect(briefing).toContain(`- ${visiting.ref}: Homed elsewhere`);
    expect(briefing).not.toContain("No members yet");
    expect(briefing).not.toContain("Not ours");
    expect(await assembleProductContext(product.id)).not.toContain("### Epics");
  });

  it("drops a delivered epic once its last member closed before the cutoff", async () => {
    const { product, epic, member } = await board();
    const open = await epic("Still open", null);
    await member(open.id);
    const delivered = await epic("Long shipped", null);
    await member(delivered.id, true);
    const later = epicsSince(new Date(Date.now() + 15 * 24 * 60 * 60 * 1000));
    expect((await epicsForBriefing(product.id, later)).map((e) => e.epic.ref)).toEqual([open.ref]);
    expect((await epicsForBriefing(product.id, epicsSince())).map((e) => e.epic.ref)).toEqual([open.ref, delivered.ref]);
  });
});

/**
 * How the briefing grows with the store (AFK-115). `agent-prose.test.ts`
 * holds each preamble's prose to a word ceiling, building it with a stand-in
 * context, so nothing there sees what this file assembles — and that is how a
 * todo listing reached 12,834 characters under a ceiling it never touched.
 * A ceiling on the whole briefing would be a ceiling on the data, failing on
 * a busy board rather than on a bad edit. So this holds its growth instead:
 * one board, N of each unit added in turn and the briefing measured after
 * each. What a unit costs is then the edit's, never the board's. Todos and
 * documents cost nothing (counts, and the doc listings stop at
 * DOC_LIST_LIMIT); sibling products and epics are listed on purpose, a line
 * each, and their ceiling is on the line. A new list reaching the briefing
 * unbounded fails here as a unit that should cost nothing costing a line;
 * listing more of a unit is a deliberate act — move its number and say why.
 *
 * Repos, runs, delivery targets, chains and declared tools are listed in
 * full too, but they are a product's configuration, set one at a time by
 * hand, not rows the board accumulates.
 */
describe("the briefing's growth with the store", () => {
  // Past the doc listings' cap from the start, so a doubling measures what
  // lies beyond it.
  const N = DOC_LIST_LIMIT + 1;

  type Unit = { name: string; add: (i: number) => Promise<void>; lines: number; chars: number };

  it("costs nothing per todo or document, and one line, held to a length, per sibling or epic", async () => {
    // Every name the same length, so a line's length is the template's.
    const tag = Math.round(performance.now() * 1000).toString(36).padStart(10, "0").slice(-10);
    const name = (kind: string, i: number) => `${tag}-${kind}${String(i).padStart(3, "0")}`;
    const client = await createClient(name("client", 0));
    const product = await createProduct(name("own", 0), { clientId: client.id });
    const briefing = async () => await assembleProductContext(product.id, { epics: true });

    const units: Unit[] = [
      { name: "open todo", lines: 0, chars: 0, add: async (i) => void (await createTodo(product.id, name("todo", i), BY_HUMAN)) },
      {
        name: "closed todo",
        lines: 0,
        chars: 0,
        add: async (i) => void (await setTodoState(BY_PLATFORM, (await createTodo(product.id, name("done", i), BY_HUMAN)).id, "closed", "done")),
      },
      {
        name: "iced todo",
        lines: 0,
        chars: 0,
        add: async (i) => void (await setTodoIced(BY_PLATFORM, (await createTodo(product.id, name("iced", i), BY_HUMAN)).id, true)),
      },
      { name: "product document", lines: 0, chars: 0, add: async (i) => void (await createDoc({ productId: product.id }, name("pdoc", i), "body")) },
      { name: "client document", lines: 0, chars: 0, add: async (i) => void (await createDoc({ clientId: client.id }, name("cdoc", i), "body")) },
      // "- <name> — 0 documents (product_id: <uuid>)", the name 18 characters (measured 86).
      { name: "sibling product", lines: 1, chars: 88, add: async (i) => void (await createProduct(name("sibl", i), { clientId: client.id })) },
      // "- <ref>: <title>", the title 18 characters and the ref as long as the
      // board's counter makes it (measured 31); its member is an open todo.
      {
        name: "epic",
        lines: 1,
        chars: 33,
        add: async (i) => {
          const epic = await createEpic({ productId: product.id, title: name("epic", i), label: null, creatorSessionId: null });
          await setTodoEpic(BY_PLATFORM, (await createTodo(product.id, name("memb", i), BY_HUMAN)).id, epic.id);
        },
      },
    ];

    let next = 0;
    const addN = async (unit: Unit) => {
      for (let i = 0; i < N; i++) await unit.add(next++);
    };
    for (const unit of units) await addN(unit);

    const measured: Record<string, { lines: number; chars: number }> = {};
    for (const unit of units) {
      const before = await briefing();
      await addN(unit);
      const after = await briefing();
      // Per unit, rounded down: a count gaining a digit is not a row.
      measured[unit.name] = {
        lines: (after.split("\n").length - before.split("\n").length) / N,
        chars: Math.floor((after.length - before.length) / N),
      };
    }
    for (const unit of units) {
      expect.soft(measured[unit.name].lines, `${unit.name}: lines per unit`).toBe(unit.lines);
      expect.soft(measured[unit.name].chars, `${unit.name}: characters per unit`).toBeLessThanOrEqual(unit.chars);
    }
  });
});

/**
 * AFK-1742: a Do was never shown the standards its work is judged against,
 * because the briefing's document list is the tree and the tree leaves every
 * role's own documents out. The Policies block names them, whoever owns them.
 */
describe("the briefing's policies", () => {
  it("names a role-owned standard by id, which the tree's listing leaves out", async () => {
    const product = await createProduct(`Pol${Math.round(performance.now() * 1000)}`);
    const security = await createDoc({ productId: product.id, roleJob: "security_lead" }, "Security standard", "No secret in a log.");
    const ux = await createDoc({ productId: product.id }, "UX standard", "Words a person can act on.");
    await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", "stg is disposable");
    const text = await assembleProductContext(product.id);
    const block = text.slice(text.indexOf("### Policies"), text.indexOf("### Product (canonical)"));
    expect(block).toContain(`- Security standard (doc_id: ${security.id}, the Security lead's)`);
    expect(block).toContain(`- UX standard (doc_id: ${ux.id})`);
    // No policy line states a size (AFK-3345).
    expect(block).not.toMatch(/characters/);
    expect(block).toContain("verified against them before it lands");
    // The Ops policy licenses acts rather than judging a change.
    expect(block).not.toContain("Ops policy");
    // The security standard is still not in the tree's own listing.
    expect(text.slice(text.indexOf("### Product (canonical)"))).not.toContain(security.id);
  });

  it("briefs a policy too long to read whole by its contents", async () => {
    const product = await createProduct(`Long${Math.round(performance.now() * 1000)}`);
    const body = ["# Verification standard", "## Migrations", "x".repeat(30_000), "### Backfills", "y", "## Tills", "z".repeat(30_000)].join("\n");
    await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", body);
    const text = await assembleProductContext(product.id);
    expect(text).toContain("too long to read whole: `read_doc` with `section`");
    expect(text).toContain("  - Migrations\n    - Backfills\n  - Tills");
    expect(text).not.toContain("xxxxx");
    expect(text).not.toMatch(/\d characters/);
  });

  it("lists a shaped policy by its scope, core and parts, and how to read it by part (AFK-3345)", async () => {
    const product = await createProduct(`Shape${Math.round(performance.now() * 1000)}`);
    const body = [
      "Applies to: `src/**`, `afk:deploy/**`",
      "",
      "## Principles",
      "Words a person can act on.",
      "## The store",
      "Applies to: `src/lib/store/**`, `migrations/**`",
      "",
      "### 2.3 Reversible",
      "Each one.",
      "## Pages",
      "Applies to: `src/app/**`",
      "Drawn first.",
    ].join("\n");
    const doc = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", body);
    const text = await assembleProductContext(product.id);
    const block = text.slice(text.indexOf("### Policies"), text.indexOf("### Product (canonical)"));
    expect(block).toContain(
      `- Verification standard (doc_id: ${doc.id}, the tech lead's). It applies to the paths its opening \`Applies to:\` line names. Read it by part: \`read_doc\` with \`section\` naming a heading reads that section, and \`read_doc\` with \`paths\` (and \`repo\`, where the product has more than one) names the parts those paths meet.`,
    );
    expect(block).toContain("  - Core: Principles\n");
    expect(block).toContain("  - Part: The store\n");
    expect(block).toContain("  - Part: Pages");
    expect(block).not.toContain("Each one.");
    expect(block).not.toMatch(/characters/);
  });

  it("says an unscoped policy applies to every change", async () => {
    const product = await createProduct(`Unscoped${Math.round(performance.now() * 1000)}`);
    const doc = await createDoc({ productId: product.id }, "UX standard", ["## Principles", "A.", "## Settings", "Applies to: `src/app/settings/**`", "B."].join("\n"));
    const block = await assembleProductContext(product.id);
    expect(block).toContain(`- UX standard (doc_id: ${doc.id}). It applies to every change. Read it by part`);
    expect(block).toContain("  - Part: Settings");
    expect(block).not.toContain("`src/app/settings/**`");
  });

  /* AFK-8819 */
  it("lists a shaped policy without its parts or their globs, for a change Verify", async () => {
    const product = await createProduct(`Quoted${Math.round(performance.now() * 1000)}`);
    const body = [
      "Applies to: `src/**`",
      "## Principles",
      "Words a person can act on.",
      "## The store",
      "Applies to: `src/lib/store/**`",
      "Each one.",
    ].join("\n");
    const doc = await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", body);
    const text = await assembleProductContext(product.id, { policiesQuoted: true });
    const block = text.slice(text.indexOf("### Policies"), text.indexOf("### Product (canonical)"));
    // Its brief quotes the parts its change touches, so it isn't sent to find them.
    expect(block).toContain(
      `- Verification standard (doc_id: ${doc.id}, the tech lead's). It applies to the paths its opening \`Applies to:\` line names. Read it by part: \`read_doc\` with \`section\` naming a heading reads that section. Its core holds`,
    );
    expect(block).toContain("  - Core: Principles");
    expect(block).not.toContain("Part:");
    expect(block).not.toContain("`src/**`");
  });

  /* AFK-13515: every job's briefing carried every part's globs, 32,000 characters of them on afk. */
  it("names no glob in the Policies block of a Do, a role, a plan Verify or a change Verify", async () => {
    const product = await createProduct(`Globs${Math.round(performance.now() * 1000)}`);
    const verification = [
      "Applies to: `src/**`, `afk-deploy:**/*.tf`",
      "## Proof every change carries",
      "### 1.2 The Do's proof",
      "> What you ran.",
      "## The store and migrations",
      "Applies to: `src/lib/store/**`, `k8s/afk-pg/**`",
      "### 2.3 Reversible",
      "## Reads a page makes on every nudge",
      "Applies to: `src/app/api/**`, `src/lib/*-read.ts`",
      "## How a nudge's read is made",
      'Applies to: part "Reads a page makes on every nudge"',
      "## Charts and infrastructure",
      "Applies to: `afk:deploy/**`, `afk-deploy:**/values*.yaml`",
    ].join("\n");
    const ux = ["Applies to: `src/components/**`, `src/app/**/page.tsx`", "# UX standard", "## Principles", "### Plain words", "## Settings", "Applies to: `src/app/**/settings/**`, `src/components/*Settings*.tsx`"].join("\n");
    await createDoc({ productId: product.id, roleJob: "tech_lead" }, "Verification standard", verification);
    await createDoc({ productId: product.id, roleJob: "ux_manager" }, "UX standard", ux);
    // As session-specs.ts and seat-briefings.ts brief each.
    const briefings = {
      do: await assembleProductContext(product.id, { epics: false }),
      role: await assembleProductContext(product.id, { epics: true }),
      planVerify: await assembleProductContext(product.id, { epics: false, counts: false, policiesQuoted: false }),
      changeVerify: await assembleProductContext(product.id, { epics: false, counts: false, policiesQuoted: true }),
    };
    const globs = [...`${verification}\n${ux}`.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    expect(globs).toHaveLength(12);
    for (const [job, text] of Object.entries(briefings)) {
      expect(text, job).toContain("### Policies");
      for (const glob of globs) expect(text, `${job}: ${glob}`).not.toContain(glob);
      if (job !== "changeVerify") expect(text, job).toContain("  - Part: How a nudge's read is made");
    }
  });

  it("says nothing where the product has none", async () => {
    const product = await createProduct(`None${Math.round(performance.now() * 1000)}`);
    expect(await assembleProductContext(product.id)).not.toContain("### Policies");
  });
});

/** A delivery target's place (AFK-5506): the briefing's target line says where it stands. */
describe("a delivery target's place", () => {
  it("is on its line in the briefing, and a target with none says nothing more", async () => {
    const product = await createProduct(`P${Math.round(performance.now() * 1000)}`);
    await createProductRepo(product.id, "infra");
    const tf = { kind: "terraform", api: "stub://tfc", organization: "acme", repo: "infra", directory: "aws", credential: "/nowhere", config: null, health: null } as const;
    await putDeliveryTarget(product.id, "prd", { ...tf, workspace: "prd", place: { installation: "Acme's live", rung: "production", group: "acme" } });
    await putDeliveryTarget(product.id, "rehearsal", { ...tf, workspace: "rehearsal", place: { installation: "A rehearsal", rung: null, group: "acme" } });
    await putDeliveryTarget(product.id, "plain", { ...tf, workspace: "plain" });
    const briefing = await assembleProductContext(product.id);
    expect(briefing).toContain("`prd` (Terraform Cloud acme/prd; Acme's live, production, in group acme)");
    expect(briefing).toContain("`rehearsal` (Terraform Cloud acme/rehearsal; A rehearsal, outside the ladder, in group acme)");
    expect(briefing).toContain("`plain` (Terraform Cloud acme/plain)");
  });
});

describe("the briefing's teams line (AFK-14299)", () => {
  it("names the teams the product's work waits on where the counts are said, and none where they aren't", async () => {
    const client = await createClient(`Teams ${Math.round(performance.now() * 1000)}`);
    const product = await createProduct(`Waits${Math.round(performance.now() * 1000)}`, { clientId: client.id });
    const team = await createTeam({ clientId: client.id, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
    const work = await createTodo(product.id, "Take refunds as store credit", BY_HUMAN);
    const request = { teamId: team.id, kind: "know" as const, need: "Whether one refund can be split", why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null };
    await fileHold({ productId: product.id, hold: "request", title: "Can one refund be split?", body: "", action: null, check: null, request, filedBy: { creator: "agent", sessionId: null }, forTodos: [work.ref] });
    expect(await assembleProductContext(product.id)).toContain("\nTeams this product's work waits on: Payments platform, 1 open request (1 not raised, oldest today), never heard from.\n");
    expect(await assembleProductContext(product.id, { counts: false })).not.toContain("Teams this product's work waits on");
  });

  it("gives a team whose only open work for the product is a linked issue a line (AFK-14442)", async () => {
    const client = await createClient(`Issues ${Math.round(performance.now() * 1000)}`);
    const product = await createProduct(`Shop${Math.round(performance.now() * 1000)}`, { clientId: client.id });
    const theirs = await createProduct(`billing-api${Math.round(performance.now() * 1000)}`, { clientId: client.id, managed: false });
    const team = (await teamOfProduct(theirs.id))!;
    const work = await createTodo(product.id, "Take refunds as store credit", BY_HUMAN);
    const issue = { key: "BIL-7", url: "https://tracker.example/browse/BIL-7", connectionId: "conn-1", tool: "jira", place: "tracker.example/BIL", restricted: false, forRef: null };
    await fileHold({ productId: theirs.id, hold: "issue", title: "Allow a refund past 30 days", body: "", action: null, check: null, issue, filedBy: BY_HUMAN, forTodos: [work.ref] });
    expect(await assembleProductContext(product.id)).toContain(`\nTeams this product's work waits on: ${team.name}, 1 open request (1 issue in their tracker, oldest today), never heard from.\n`);
  });
});
