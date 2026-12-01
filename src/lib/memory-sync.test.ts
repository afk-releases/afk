import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HookCallbackMatcher, Options } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryExchange } from "./runner-protocol";
import { MemorySync, memoryDirOf, withMemorySync, memoryTroubleMessage, type MemoryTrouble, StoreAway, MEMORY_RETRY_MS, MEMORY_TELL_AFTER_MS, MEMORY_BASELINE, MEMORY_INDEX, MEMORY_OVERLAP_MS, MEMORY_PULL_MS, MEMORY_INDEX_LINES, MEMORY_LONG_CHARS, type Exchange } from "./memory-sync";

/** A store as a server from before AFK-726 answers: every file, and an index generated from them. */
function fakeStore() {
  const files = new Map<string, string>();
  const exchange: Exchange = async (req) => {
    for (const f of req.put) files.set(f.name, f.content);
    for (const n of req.delete) files.delete(n);
    const list = [...files].map(([name, content]) => ({ name, content }));
    return { files: [...list, { name: MEMORY_INDEX, content: [...files.keys()].sort().join("\n") }] };
  };
  return { files, exchange };
}

/**
 * A store as the server keeps it since AFK-726: each file with when it last
 * changed, and a delta reply to a request that names `since`. Times come
 * off a clock the test moves, as a commit's would.
 */
function deltaStore() {
  const files = new Map<string, { content: string; at: string }>();
  let clock = Date.parse("2026-10-11T12:00:00.000Z");
  const tick = () => new Date((clock += 1000)).toISOString();
  const requests: MemoryExchange[] = [];
  const set = (name: string, content: string) => files.set(name, { content, at: tick() });
  const exchange: Exchange = async (req) => {
    requests.push(req);
    for (const f of req.put) if (files.get(f.name)?.content !== f.content) set(f.name, f.content);
    for (const n of req.delete) files.delete(n);
    const rows = [...files].sort(([a], [b]) => a.localeCompare(b));
    const since = req.since ?? null;
    return {
      files: rows.filter(([, f]) => since === null || f.at > since).map(([name, f]) => ({ name, content: f.content })),
      names: rows.map(([name]) => name),
      version: rows.reduce<string | null>((v, [, f]) => (v === null || f.at > v ? f.at : v), null),
    };
  };
  return { files, set, exchange, requests };
}

const md = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`;

const dirs: string[] = [];
function folder(): string {
  const d = mkdtempSync(path.join(tmpdir(), "afk-memory-sync-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("MemorySync, with a server from before AFK-726", () => {
  it("fills an empty folder from the store, index included", async () => {
    const store = fakeStore();
    store.files.set("a.md", "A");
    const dir = folder();
    await new MemorySync(dir, store.exchange).sync();
    expect(readFileSync(path.join(dir, "a.md"), "utf8")).toBe("A");
    expect(readFileSync(path.join(dir, MEMORY_INDEX), "utf8")).toBe("a.md");
  });

  it("pushes a new file, and never pushes MEMORY.md", async () => {
    const store = fakeStore();
    const dir = folder();
    const sync = new MemorySync(dir, store.exchange);
    await sync.sync();
    writeFileSync(path.join(dir, "b.md"), "B");
    writeFileSync(path.join(dir, MEMORY_INDEX), "hand-written");
    writeFileSync(path.join(dir, "notes.txt"), "not memory");
    await sync.sync();
    expect([...store.files.keys()]).toEqual(["b.md"]);
    // A session's own edit to the index is overwritten.
    expect(readFileSync(path.join(dir, MEMORY_INDEX), "utf8")).toBe("b.md");
  });

  it("carries one session's new file and its deletion to another's folder", async () => {
    const store = fakeStore();
    const one = folder();
    const two = folder();
    const a = new MemorySync(one, store.exchange);
    const b = new MemorySync(two, store.exchange);
    await a.sync();
    await b.sync();
    writeFileSync(path.join(one, "x.md"), "X");
    await a.sync();
    await b.sync({ force: true });
    expect(readFileSync(path.join(two, "x.md"), "utf8")).toBe("X");
    unlinkSync(path.join(one, "x.md"));
    await a.sync();
    await b.sync({ force: true });
    expect(existsSync(path.join(two, "x.md"))).toBe(false);
    expect(store.files.has("x.md")).toBe(false);
  });

  it("keeps a change it could not push, and pushes it at the next sync", async () => {
    const store = fakeStore();
    const dir = folder();
    let away = false;
    const sync = new MemorySync(dir, (req) => (away ? Promise.reject(new Error("away")) : store.exchange(req)));
    await sync.sync();
    writeFileSync(path.join(dir, "c.md"), "C");
    away = true;
    await expect(sync.sync()).rejects.toThrow("away");
    away = false;
    await sync.sync();
    expect(store.files.get("c.md")).toBe("C");
  });

  it("does not take a file another session wrote before it reached the store for a deletion", async () => {
    const store = fakeStore();
    const dir = folder(); // shared, as one Mac's sessions share a product's folder
    const a = new MemorySync(dir, store.exchange);
    const b = new MemorySync(dir, store.exchange);
    await a.sync();
    await b.sync();
    writeFileSync(path.join(dir, "y.md"), "Y"); // a wrote it; its hook has not run yet
    await b.sync();
    expect(readdirSync(dir)).toContain("y.md");
    expect(store.files.get("y.md")).toBe("Y");
  });
});

describe("MemorySync", () => {
  it("makes no exchange with nothing to sync while its last pull is fresh", async () => {
    const store = deltaStore();
    let now = 0;
    let calls = 0;
    const sync = new MemorySync(folder(), (req) => (calls++, store.exchange(req)), () => now);
    await sync.sync({ force: true });
    expect(calls).toBe(1);
    now += MEMORY_PULL_MS - 1;
    await sync.sync();
    await sync.sync();
    expect(calls).toBe(1);
    // Forced, as at a turn's end, it exchanges anyway.
    await sync.sync({ force: true });
    expect(calls).toBe(2);
    // And once the last pull is a minute old, so a peer's write is seen.
    now += MEMORY_PULL_MS;
    await sync.sync();
    expect(calls).toBe(3);
  });

  it("exchanges at once when a file changed, however fresh the last pull", async () => {
    const store = deltaStore();
    const dir = folder();
    const sync = new MemorySync(dir, store.exchange, () => 0);
    await sync.sync({ force: true });
    writeFileSync(path.join(dir, "a.md"), "A");
    await sync.sync();
    expect(store.files.get("a.md")?.content).toBe("A");
    unlinkSync(path.join(dir, "a.md"));
    await sync.sync();
    expect(store.files.has("a.md")).toBe(false);
  });

  it("asks for everything first, then for what changed since the version it saw, less the overlap", async () => {
    const store = deltaStore();
    store.set("a.md", "A");
    const sync = new MemorySync(folder(), store.exchange);
    await sync.sync({ force: true });
    await sync.sync({ force: true });
    expect(store.requests[0].since).toBeNull();
    const version = store.files.get("a.md")!.at;
    expect(store.requests[1].since).toBe(new Date(Date.parse(version) - MEMORY_OVERLAP_MS).toISOString());
  });

  it("fills a folder from a delta and builds MEMORY.md itself, from each file's frontmatter", async () => {
    const store = deltaStore();
    store.set("b.md", md("bee", "Second"));
    store.set("a.md", "no frontmatter");
    const dir = folder();
    await new MemorySync(dir, store.exchange).sync({ force: true });
    expect(readFileSync(path.join(dir, "b.md"), "utf8")).toBe(md("bee", "Second"));
    expect(readFileSync(path.join(dir, MEMORY_INDEX), "utf8")).toBe("- [a](a.md)\n- [bee](b.md) — Second\n");
  });

  it("keeps the files a delta leaves out, writes what changed, and drops what is gone", async () => {
    const store = deltaStore();
    store.set("keep.md", md("keep", "Kept"));
    store.set("gone.md", md("gone", "Gone"));
    const dir = folder();
    const sync = new MemorySync(dir, store.exchange);
    await sync.sync({ force: true });
    // A peer changes one file and deletes another, well past the overlap.
    for (let i = 0; i < 20; i++) store.set("new.md", md("new", `Peer's ${i}`));
    store.files.delete("gone.md");
    await sync.sync({ force: true });
    const last = store.requests.at(-1)!;
    expect(last.put).toEqual([]);
    expect(readFileSync(path.join(dir, "keep.md"), "utf8")).toBe(md("keep", "Kept"));
    expect(readFileSync(path.join(dir, "new.md"), "utf8")).toBe(md("new", "Peer's 19"));
    expect(existsSync(path.join(dir, "gone.md"))).toBe(false);
    expect(readFileSync(path.join(dir, MEMORY_INDEX), "utf8")).toBe("- [keep](keep.md) — Kept\n- [new](new.md) — Peer's 19\n");
    // A session's own edit to the index is put back, and never pushed.
    writeFileSync(path.join(dir, MEMORY_INDEX), "hand-written");
    await sync.sync({ force: true });
    expect(readFileSync(path.join(dir, MEMORY_INDEX), "utf8")).toMatch(/^- \[keep\]/);
    expect(store.files.has(MEMORY_INDEX)).toBe(false);
  });

  it("asks for everything again when a delta names a file it never held", async () => {
    const store = deltaStore();
    store.set("a.md", "A");
    const dir = folder();
    const sync = new MemorySync(dir, store.exchange);
    await sync.sync({ force: true });
    // A write that committed further behind than the overlap: listed, not sent.
    store.files.set("late.md", { content: "L", at: "2000-01-01T00:00:00.000Z" });
    await sync.sync({ force: true });
    expect(existsSync(path.join(dir, "late.md"))).toBe(false);
    await sync.sync({ force: true });
    expect(store.requests.at(-1)!.since).toBeNull();
    expect(readFileSync(path.join(dir, "late.md"), "utf8")).toBe("L");
  });
});

describe("MemorySync, starting on a folder it did not fill (AFK-1886)", () => {
  const read = (dir: string, name: string) => readFileSync(path.join(dir, name), "utf8");

  it("takes a peer's newer copy over its own older one after a resume, in the store and the folder", async () => {
    const store = deltaStore();
    store.set("lesson.md", "Monday");
    const dir = folder(); // a pod's own disk, kept across a suspend
    const before = new MemorySync(dir, store.exchange);
    await before.sync({ force: true }); // the end-of-run sync, as AFK-776 makes it
    // Parked; a peer elsewhere rewrites the file.
    const peer = folder();
    const other = new MemorySync(peer, store.exchange);
    await other.sync({ force: true });
    writeFileSync(path.join(peer, "lesson.md"), "Thursday");
    await other.sync();
    // Resumed: a fresh runner on the same folder.
    await new MemorySync(dir, store.exchange).sync({ force: true });
    expect(store.files.get("lesson.md")?.content).toBe("Thursday");
    expect(read(dir, "lesson.md")).toBe("Thursday");
    expect(store.requests.at(-1)!.put).toEqual([]);
  });

  it("still pushes what the folder changed since its last exchange, the last sync's included", async () => {
    const store = deltaStore();
    store.set("a.md", "A1");
    store.set("b.md", "B1");
    const dir = folder();
    const before = new MemorySync(dir, store.exchange);
    await before.sync({ force: true });
    writeFileSync(path.join(dir, "a.md"), "A2"); // written before the run ended
    await before.sync({ force: true }); // and carried by its last sync
    expect(store.files.get("a.md")?.content).toBe("A2");
    // Then changed in the folder with no exchange after, and a peer's write lands meanwhile.
    writeFileSync(path.join(dir, "a.md"), "A3");
    writeFileSync(path.join(dir, "new.md"), "N");
    unlinkSync(path.join(dir, "b.md"));
    store.set("c.md", "C");
    await new MemorySync(dir, store.exchange).sync({ force: true });
    expect(store.files.get("a.md")?.content).toBe("A3");
    expect(store.files.get("new.md")?.content).toBe("N");
    expect(store.files.has("b.md")).toBe(false);
    expect(read(dir, "c.md")).toBe("C");
  });

  it("holds on a folder shared with a live peer, as on a Mac", async () => {
    const store = deltaStore();
    store.set("old.md", "v1");
    const dir = folder();
    const live = new MemorySync(dir, store.exchange);
    await live.sync({ force: true });
    // A session on another machine moves old.md on; the live peer has not pulled it yet.
    store.set("old.md", "v2");
    // The live peer writes a file its hook has not yet sent.
    writeFileSync(path.join(dir, "mine.md"), "unsent");
    const fresh = new MemorySync(dir, store.exchange);
    await fresh.sync({ force: true });
    expect(store.files.get("old.md")?.content).toBe("v2");
    expect(read(dir, "old.md")).toBe("v2");
    expect(store.files.get("mine.md")?.content).toBe("unsent");
    // And the live peer, at its next exchange, pushes nothing stale back.
    await live.sync({ force: true });
    expect(store.files.get("old.md")?.content).toBe("v2");
  });

  it("takes a folder with no baseline as unchanged: the store wins, and a file only it holds is kept and pushed", async () => {
    const store = deltaStore();
    store.set("lesson.md", "newer");
    const dir = folder();
    writeFileSync(path.join(dir, "lesson.md"), "older"); // a folder from before the baseline
    writeFileSync(path.join(dir, "only-here.md"), "O");
    const sync = new MemorySync(dir, store.exchange);
    await sync.sync({ force: true });
    expect(store.files.get("lesson.md")?.content).toBe("newer");
    expect(read(dir, "lesson.md")).toBe("newer");
    expect(read(dir, "only-here.md")).toBe("O");
    await sync.sync();
    expect(store.files.get("only-here.md")?.content).toBe("O");
    expect(existsSync(path.join(dir, MEMORY_BASELINE))).toBe(true);
  });

  it("takes an unreadable baseline as none, and never syncs the baseline itself", async () => {
    const store = deltaStore();
    store.set("a.md", "store");
    const dir = folder();
    writeFileSync(path.join(dir, "a.md"), "folder");
    writeFileSync(path.join(dir, MEMORY_BASELINE), "{torn");
    await new MemorySync(dir, store.exchange).sync({ force: true });
    expect(read(dir, "a.md")).toBe("store");
    expect([...store.files.keys()]).toEqual(["a.md"]);
    expect(JSON.parse(read(dir, MEMORY_BASELINE)).files["a.md"]).toEqual(expect.any(String));
  });
});

describe("withMemorySync", () => {
  it("leaves options naming no folder as they were", async () => {
    const options = { settings: { enableArtifact: false } };
    const { options: out, sync } = await withMemorySync(options, fakeStore().exchange, () => {});
    expect(out).toBe(options);
    expect(sync).toBeNull();
  });

  it("fills the folder before returning, and adds a PostToolUse hook after the session's own", async () => {
    const store = fakeStore();
    store.files.set("m.md", "M");
    const dir = folder();
    const own: HookCallbackMatcher = { matcher: "^X$", hooks: [] };
    const { options } = await withMemorySync(
      { settings: { autoMemoryDirectory: dir }, hooks: { PostToolUse: [own] } },
      store.exchange,
      () => {},
    );
    expect(readFileSync(path.join(dir, "m.md"), "utf8")).toBe("M");
    expect(options.hooks!.PostToolUse![0]).toBe(own);
    const hook = options.hooks!.PostToolUse![1];
    expect(hook.matcher).toMatch(/Write/);
    writeFileSync(path.join(dir, "n.md"), "N");
    await hook.hooks[0]({} as never, undefined, { signal: new AbortController().signal });
    expect(store.files.get("n.md")).toBe("N");
  });

  it("doesn't sync for an afk-tool call, whatever its heredoc writes, and does for any other Bash call (AFK-7505)", async () => {
    const store = fakeStore();
    const dir = folder();
    const { options } = await withMemorySync({ settings: { autoMemoryDirectory: dir }, hooks: {} as Options["hooks"] }, store.exchange, () => {});
    const hook = options.hooks!.PostToolUse![0].hooks[0];
    const bash = (command: string) =>
      hook({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command } } as never, undefined, { signal: new AbortController().signal });
    writeFileSync(path.join(dir, "n.md"), "N");
    await bash(`afk-tool create_doc <<'JSON'\n{"content":"echo N > n.md"}\necho N > n.md\nJSON`);
    expect(store.files.has("n.md")).toBe(false);
    await bash("echo N > n.md");
    expect(store.files.get("n.md")).toBe("N");
  });

  /* AFK-1968: the session that writes a long memory, or fills the index, is
     told so in the hook's answer, and only that session, only then. */
  it("tells the session that pushed a long memory, or filled the index, in the hook's answer", async () => {
    const store = deltaStore();
    const dir = folder();
    const { options } = await withMemorySync({ settings: { autoMemoryDirectory: dir }, hooks: { PostToolUse: [] as HookCallbackMatcher[] } }, store.exchange, () => {});
    const hook = options.hooks!.PostToolUse![0];
    const answer = () => hook.hooks[0]({} as never, undefined, { signal: new AbortController().signal }) as Promise<Record<string, unknown>>;

    writeFileSync(path.join(dir, "short.md"), md("short", "A fact"));
    expect(await answer()).toEqual({ continue: true });

    writeFileSync(path.join(dir, "long.md"), md("long", "Lessons") + "x".repeat(MEMORY_LONG_CHARS));
    const told = await answer();
    expect(told).toMatchObject({ continue: true, hookSpecificOutput: { hookEventName: "PostToolUse" } });
    const context = (told.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toMatch(/long\.md \([\d,]+ characters\)/);
    expect(context).toMatch(/one-line pointer/);
    // Told once: a call that pushes nothing tells nothing.
    expect(await answer()).toEqual({ continue: true });

    for (let i = 0; i < MEMORY_INDEX_LINES; i++) store.set(`note-${i}.md`, md(`note-${i}`, "A dated note"));
    writeFileSync(path.join(dir, "one-more.md"), md("one-more", "Another fact"));
    const full = ((await answer()).hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(full).toMatch(/MEMORY\.md has room for \d+ of \d+ memories/);
    expect(full).not.toMatch(/one-line pointer/);
    expect(readFileSync(path.join(dir, MEMORY_INDEX), "utf8")).toMatch(/older memories not listed here/);
  });

  it("logs a failed fill and still starts", async () => {
    const logged: unknown[] = [];
    const { sync } = await withMemorySync(
      { settings: { autoMemoryDirectory: folder() } },
      () => Promise.reject(new Error("no server")),
      (...a) => logged.push(...a),
    );
    expect(sync).not.toBeNull();
    expect(String(logged[0])).toMatch(/could not fill/);
    sync!.stop();
  });

  it("reads the folder off settings given as an object only", () => {
    expect(memoryDirOf({ settings: "/a/settings.json" })).toBeNull();
    expect(memoryDirOf({ settings: { autoMemoryDirectory: "/m" } as never })).toBe("/m");
  });
});

/* AFK-3937: on 30 Oct 2026 every exchange of AFK-3908's runner failed for two
   hours, told to nobody but the pod's own stderr. A spell of failures is told
   now, to the session in the hook's answer and to `onTrouble` for its record,
   once when it starts and once when an exchange works again. */
describe("withMemorySync, when exchanges fail (AFK-3937)", () => {
  /** A delta store whose exchanges can be refused, or held, from the test. */
  function troubledStore() {
    const store = deltaStore();
    let refuse: string | null = null;
    let hold: Promise<void> | null = null;
    let calls = 0;
    const exchange: Exchange = async (req) => {
      calls++;
      if (hold) await hold;
      if (refuse) throw new Error(refuse);
      return store.exchange(req);
    };
    return {
      ...store,
      exchange,
      refuse: (why: string | null) => (refuse = why),
      holdNext: () => {
        let release!: () => void;
        hold = new Promise<void>((r) => (release = r));
        return () => {
          hold = null;
          release();
        };
      },
      calls: () => calls,
    };
  }

  async function started(store: ReturnType<typeof troubledStore>, dir = folder()) {
    const troubles: MemoryTrouble[] = [];
    const { options, sync } = await withMemorySync({ settings: { autoMemoryDirectory: dir }, hooks: {} as Options["hooks"] }, store.exchange, () => {}, (t) => troubles.push(t));
    const call = options.hooks!.PostToolUse![0].hooks[0];
    const prompt = options.hooks!.UserPromptSubmit![0].hooks[0];
    const signal = new AbortController().signal;
    const context = async (hook: typeof call) => {
      const answer = (await hook({} as never, undefined, { signal })) as { hookSpecificOutput?: { additionalContext: string } };
      return answer.hookSpecificOutput?.additionalContext ?? null;
    };
    return { dir, sync: sync!, troubles, afterCall: () => context(call), atPrompt: () => context(prompt) };
  }

  it("tells a refused exchange once, to the session and its record, and its recovery with the count", async () => {
    const store = troubledStore();
    const s = await started(store);
    store.refuse("the server refused /api/runner/s/memory: 400 expected a memory exchange");

    writeFileSync(path.join(s.dir, "a.md"), md("a", "First"));
    const told = await s.afterCall();
    expect(told).toMatch(/could not reach the store \(the server refused \/api\/runner\/s\/memory: 400 expected a memory exchange\)/);
    expect(told).toContain(s.dir);
    expect(s.troubles).toMatchObject([{ state: "failing", failures: 1, error: expect.stringContaining("400 expected a memory exchange") }]);

    // Every later failure of the spell is counted and told to nobody.
    writeFileSync(path.join(s.dir, "a.md"), md("a", "Second"));
    expect(await s.afterCall()).toBeNull();
    await s.sync.sync({ force: true }).catch(() => {});
    expect(await s.atPrompt()).toBeNull();
    expect(s.troubles).toHaveLength(1);
    expect(store.files.has("a.md")).toBe(false);

    store.refuse(null);
    writeFileSync(path.join(s.dir, "a.md"), md("a", "Third"));
    await s.sync.sync();
    expect(store.files.get("a.md")?.content).toBe(md("a", "Third"));
    expect(s.troubles).toHaveLength(2);
    expect(s.troubles[1]).toMatchObject({ state: "recovered", failures: 3 });
    // The recovery reaches the session at its next prompt where no call came first, once.
    expect(await s.atPrompt()).toMatch(/reaches the store again, after 3 exchanges failed from/);
    expect(await s.afterCall()).toBeNull();
  });

  it("tells a folder it cannot read the same way, and its recovery", async () => {
    const store = troubledStore();
    const s = await started(store);
    // A file where the folder was: the sync can neither read nor make it.
    rmSync(s.dir, { recursive: true });
    writeFileSync(s.dir, "not a folder");
    const told = await s.afterCall();
    expect(told).toMatch(/could not reach the store \(.*(EEXIST|ENOTDIR).*\)/);
    expect(s.troubles).toMatchObject([{ state: "failing", failures: 1 }]);
    expect(store.calls()).toBe(1); // the fill; the failed sync never asked the store

    unlinkSync(s.dir);
    mkdirSync(s.dir);
    writeFileSync(path.join(s.dir, "b.md"), md("b", "Back"));
    await s.sync.sync();
    expect(store.files.get("b.md")?.content).toBe(md("b", "Back"));
    expect(s.troubles.map((t) => t.state)).toEqual(["failing", "recovered"]);
    expect(await s.afterCall()).toMatch(/reaches the store again, after an exchange failed/);
  });

  it("holds only the call that met the failure: later calls wait on none, and queue one exchange between them", async () => {
    const store = troubledStore();
    const s = await started(store);
    store.refuse("the server did not answer /api/runner/s/memory within 30 s");
    writeFileSync(path.join(s.dir, "c.md"), md("c", "One"));
    expect(await s.afterCall()).toMatch(/within 30 s/);

    const release = store.holdNext();
    const before = store.calls();
    // Each answers at once, while the exchange it started is held.
    for (const text of ["Two", "Three", "Four"]) {
      writeFileSync(path.join(s.dir, "c.md"), md("c", text));
      expect(await s.afterCall()).toBeNull();
    }
    store.refuse(null);
    release();
    await s.sync.sync();
    // The held exchange, and one more for the calls queued behind it.
    expect(store.calls() - before).toBeLessThanOrEqual(3);
    expect(store.files.get("c.md")?.content).toBe(md("c", "Four"));
  });

  it("puts afk's own subtype on the record's message, which the SDK never sends", () => {
    const trouble: MemoryTrouble = { state: "failing", dir: "/m", since: "2026-10-30T21:07:59.000Z", error: "400", failures: 1 };
    expect(memoryTroubleMessage(trouble)).toEqual({ type: "system", subtype: "afk_memory_sync", ...trouble });
  });
});

/* AFK-8564: on 19 Nov 2026 a hub install upgraded Dev Squad's cell agent,
   which forwards every exchange in the cell, and it was away 98 s. Two
   sessions' exchanges gave up inside the gap; the failing line reached
   their records only once the agent was back, and an idle exploration's
   stayed until its next call, five minutes on. */
describe("MemorySync, while the server is away (AFK-8564)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A delta store behind a channel that waits a server out as
   * `ServerChannel.until` does: an exchange made while it is away answers as
   * soon as it is back, or gives up at 30 s as a `StoreAway`.
   */
  function awayStore() {
    const store = deltaStore();
    let backAt = 0;
    let tries = 0;
    const exchange: Exchange = async (req) => {
      tries++;
      const wait = backAt - Date.now();
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, Math.min(wait, 30_000)));
        if (wait > 30_000) throw new StoreAway("the server did not answer /api/runner/s/memory within 30 s");
      }
      return store.exchange(req);
    };
    return { ...store, exchange, awayFor: (ms: number) => (backAt = Date.now() + ms), tries: () => tries };
  }

  async function started(store: ReturnType<typeof awayStore>) {
    const dir = folder();
    const troubles: MemoryTrouble[] = [];
    const { options, sync } = await withMemorySync({ settings: { autoMemoryDirectory: dir }, hooks: {} as Options["hooks"] }, store.exchange, () => {}, (t) => troubles.push(t));
    const prompt = options.hooks!.UserPromptSubmit![0].hooks[0];
    const atPrompt = async () => {
      const answer = (await prompt({} as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput?: { additionalContext: string } };
      return answer.hookSpecificOutput?.additionalContext ?? null;
    };
    return { dir, sync: sync!, troubles, atPrompt };
  }

  it("tells nobody of a 98 s gap, and ends the spell within one try of the store answering, with no call made", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const store = awayStore();
    const s = await started(store);
    writeFileSync(path.join(s.dir, "a.md"), md("a", "Written in the gap"));
    store.awayFor(98_000);
    // The turn's end, which the runner doesn't wait on; then the session sits idle.
    void s.sync.sync({ force: true }).catch(() => {});
    await vi.advanceTimersByTimeAsync(31_000);
    expect(s.sync.trouble).toMatchObject({ state: "failing", failures: 1 });
    const triesBefore = store.tries();
    await vi.advanceTimersByTimeAsync(98_000 - 31_000);
    // The try under way when it came back answered then: nothing told, and no try after it.
    expect(s.sync.trouble).toBeNull();
    expect(store.files.get("a.md")?.content).toBe(md("a", "Written in the gap"));
    expect(store.tries() - triesBefore).toBe(2);
    await vi.advanceTimersByTimeAsync(10 * MEMORY_RETRY_MS);
    expect(store.tries() - triesBefore).toBe(2);
    expect(s.troubles).toEqual([]);
    expect(await s.atPrompt()).toBeNull();
  });

  it("tells a spell past the bound once, then its end once, with no call between them", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const store = awayStore();
    const s = await started(store);
    writeFileSync(path.join(s.dir, "b.md"), md("b", "Written while away"));
    const away = MEMORY_TELL_AFTER_MS + 180_000;
    store.awayFor(away);
    void s.sync.sync({ force: true }).catch(() => {});
    // The spell starts at the first give-up, 30 s in; the bound runs from there.
    await vi.advanceTimersByTimeAsync(30_000 + MEMORY_TELL_AFTER_MS - 1_000);
    expect(s.troubles).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.troubles).toMatchObject([{ state: "failing", error: expect.stringContaining("within 30 s") }]);
    // Still away: told once.
    await vi.advanceTimersByTimeAsync(away - 30_000 - MEMORY_TELL_AFTER_MS - 59_000 - 1_000);
    expect(s.troubles).toHaveLength(1);
    // Within a minute of its return, by its own tries.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.troubles.map((t) => t.state)).toEqual(["failing", "recovered"]);
    expect(s.troubles[1].failures).toBeGreaterThan(1);
    expect(store.files.get("b.md")?.content).toBe(md("b", "Written while away"));
    // The session hears it at its next prompt: the spell's end, since it never took the start.
    expect(await s.atPrompt()).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * MEMORY_RETRY_MS);
    expect(s.troubles).toHaveLength(2);
  });

  it("tells the session of a spell past the bound in its context, once, and of its end", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const store = awayStore();
    const s = await started(store);
    store.awayFor(MEMORY_TELL_AFTER_MS + 120_000);
    void s.sync.sync({ force: true }).catch(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await s.atPrompt()).toBeNull();
    await vi.advanceTimersByTimeAsync(MEMORY_TELL_AFTER_MS);
    expect(await s.atPrompt()).toMatch(/could not reach the store \(the server did not answer .* within 30 s\)/);
    expect(await s.atPrompt()).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await s.atPrompt()).toMatch(/reaches the store again/);
    expect(s.troubles.map((t) => t.state)).toEqual(["failing", "recovered"]);
  });

  it("tells a refusal at once, inside the bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const store = awayStore();
    let refuse = true;
    const troubles: MemoryTrouble[] = [];
    const sync = new MemorySync(folder(), (req) => (refuse ? Promise.reject(new Error("the server refused /api/runner/s/memory: 403")) : store.exchange(req)));
    sync.onTrouble = (t) => troubles.push(t);
    await sync.sync({ force: true }).catch(() => {});
    expect(troubles).toMatchObject([{ state: "failing", error: expect.stringContaining("403") }]);
    refuse = false;
    await vi.advanceTimersByTimeAsync(MEMORY_RETRY_MS);
    expect(troubles.map((t) => t.state)).toEqual(["failing", "recovered"]);
  });

  it("makes an exchange at every sync while a spell lasts, so a skipped one ends none", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let away = false;
    let tries = 0;
    const store = deltaStore();
    const sync = new MemorySync(folder(), (req) => (tries++, away ? Promise.reject(new StoreAway("away")) : store.exchange(req)));
    await sync.sync({ force: true });
    away = true;
    await sync.sync({ force: true }).catch(() => {});
    // Nothing to push and the last pull fresh: still an exchange, which fails.
    await sync.sync().catch(() => {});
    expect(tries).toBe(3);
    expect(sync.trouble).toMatchObject({ failures: 2 });
    sync.stop();
  });
});
