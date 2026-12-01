import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient } from "./store/bound/clients";
import { listMemoryFiles, memoryFilesSince } from "./store/bound/memory";
import { createProduct } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { exchangeMemory, frontmatterOf, legacyMemoryDir, memoryDirFor, memoryIndex, memoryOwnerOf } from "./memory";
import { MEMORY_DESCRIPTION_CHARS, MEMORY_INDEX_BYTES, MEMORY_INDEX_LINES, memoryIndexOf, MemorySync } from "./memory-sync";

const file = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: project\n---\n\nBody of ${name}.\n`;

describe("memoryOwnerOf", () => {
  it("gives product and todo sessions their product's memory, and client sessions their client's", async () => {
    const product = await createProduct("Owner check");
    const todo = await createTodo(product.id, "A todo", BY_HUMAN);
    const client = await createClient("Owner client");
    expect(await memoryOwnerOf((await createSession("product", product.id, "p")).id)).toEqual({ kind: "product", id: product.id });
    expect(await memoryOwnerOf((await createSession("todo", todo.id, "t")).id)).toEqual({ kind: "product", id: product.id });
    expect(await memoryOwnerOf((await createSession("client", client.id, "c")).id)).toEqual({ kind: "client", id: client.id });
    expect(await memoryOwnerOf("no-such-session")).toBeNull();
  });

  it("names one folder per owner", () => {
    expect(memoryDirFor({ kind: "product", id: "p1" })).toMatch(/products\/p1$/);
    expect(memoryDirFor({ kind: "client", id: "c1" })).toMatch(/clients\/c1$/);
  });
});

describe("the generated MEMORY.md", () => {
  it("reads name and description, quoted or not", () => {
    expect(frontmatterOf(file("plain", "A plain one"))).toEqual({ name: "plain", description: "A plain one" });
    expect(frontmatterOf(`---\nname: q\ndescription: "Says \\"hi\\" — twice"\n---\n`)).toEqual({
      name: "q",
      description: 'Says "hi" — twice',
    });
    expect(frontmatterOf("no frontmatter")).toEqual({});
  });

  it("is a line per file, newest first as handed, falling back to the file name", () => {
    const index = memoryIndex([
      { name: "b.md", content: file("bee", "Second") },
      { name: "a.md", content: "no frontmatter at all" },
      { name: "MEMORY.md", content: "ignored" },
    ]);
    expect(index).toBe("- [bee](b.md) — Second\n- [a](a.md)\n");
  });

  /* AFK-1968: the CLI loads only MEMORY.md's first 200 lines or 25 KB, and
     says nothing of the rest, so the index keeps inside both itself. */
  describe("inside what the CLI loads", () => {
    const typed = (name: string, type: string, description = `What ${name} says`) =>
      `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: ${type}\n---\n\nBody.\n`;

    it("keeps feedback and user memories first, then references, then the newest of the rest", () => {
      const { text } = memoryIndexOf([
        { name: "new-note.md", content: typed("new-note", "project") },
        { name: "ref.md", content: typed("ref", "reference") },
        { name: "old-note.md", content: typed("old-note", "project") },
        { name: "rule.md", content: typed("rule", "feedback") },
        { name: "who.md", content: typed("who", "user") },
      ]);
      expect(text.split("\n").filter(Boolean).map((l) => /\]\((.*?)\)/.exec(l)![1])).toEqual([
        "rule.md",
        "who.md",
        "ref.md",
        "new-note.md",
        "old-note.md",
      ]);
    });

    it("cuts a long description", () => {
      const { text } = memoryIndexOf([{ name: "a.md", content: typed("a", "project", "x".repeat(500)) }]);
      expect(text).toBe(`- [a](a.md) — ${"x".repeat(MEMORY_DESCRIPTION_CHARS - 1)}…\n`);
    });

    it("stays under its byte and line limits, leaving out the oldest notes and saying where they are", () => {
      const files = [
        ...Array.from({ length: 300 }, (_, i) => ({ name: `note-${i}.md`, content: typed(`note-${i}`, "project", "d".repeat(200)) })),
        ...Array.from({ length: 45 }, (_, i) => ({ name: `rule-${i}.md`, content: typed(`rule-${i}`, "feedback", "r".repeat(200)) })),
      ];
      const index = memoryIndexOf(files, "/m/products/p1");
      expect(Buffer.byteLength(index.text, "utf8")).toBeLessThanOrEqual(MEMORY_INDEX_BYTES);
      const lines = index.text.split("\n").filter(Boolean);
      expect(lines.length).toBeLessThanOrEqual(MEMORY_INDEX_LINES);
      expect(index.listed + index.leftOut).toBe(345);
      // Every rule is kept, and the notes kept are the newest.
      for (let i = 0; i < 45; i++) expect(index.text).toContain(`(rule-${i}.md)`);
      expect(index.text).toContain("(note-0.md)");
      expect(index.text).not.toContain("(note-299.md)");
      expect(lines.at(-1)).toBe(
        `- …and ${index.leftOut} older memories not listed here. Each is a file in this folder, /m/products/p1: find one by name with \`ls\` or by what it says with \`grep\`.`,
      );
    });

    it("is the same from the server and a runner, since both hand it newest first", async () => {
      const product = await createProduct("Index order");
      const session = (await createSession("product", product.id, "p")).id;
      await exchangeMemory(session, { put: [{ name: "first.md", content: typed("first", "project") }], delete: [] });
      await new Promise((r) => setTimeout(r, 5));
      await exchangeMemory(session, { put: [{ name: "second.md", content: typed("second", "project") }], delete: [] });
      const whole = await exchangeMemory(session, { put: [], delete: [] });
      expect(whole.files.find((f) => f.name === "MEMORY.md")!.content).toMatch(/second\.md[\s\S]*first\.md/);
      const delta = await exchangeMemory(session, { put: [], delete: [], since: null });
      expect(delta.names).toEqual(["second.md", "first.md"]);
    });
  });
});

describe("legacyMemoryDir", () => {
  it("is the CLI's own key for a working directory", () => {
    expect(legacyMemoryDir("/Users/avery/.afk/products/afk", "/Users/avery")).toBe(
      "/Users/avery/.claude/projects/-Users-avery--afk-products-afk/memory",
    );
  });
});

describe("exchangeMemory", () => {
  let config: string;
  const before = process.env.CLAUDE_CONFIG_DIR;
  beforeEach(() => {
    config = mkdtempSync(path.join(tmpdir(), "afk-memory-legacy-"));
    process.env.CLAUDE_CONFIG_DIR = config;
  });
  afterEach(() => {
    rmSync(config, { recursive: true, force: true });
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  });

  it("imports a product's old folder once, MEMORY.md and stray files left behind", async () => {
    const product = await createProduct("Import check");
    const old = legacyMemoryDir(product.workspacePath);
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, "kept.md"), file("kept", "From before"));
    writeFileSync(path.join(old, "MEMORY.md"), "- old index");
    writeFileSync(path.join(old, "notes.txt"), "not memory");
    const session = (await createSession("product", product.id, "p")).id;

    const first = await exchangeMemory(session, { put: [], delete: [] });
    expect(first.files.map((f) => f.name)).toEqual(["kept.md", "MEMORY.md"]);
    expect(first.files[1].content).toBe("- [kept](kept.md) — From before\n");

    // Deleted since, it stays deleted: the import does not run again.
    await exchangeMemory(session, { put: [], delete: ["kept.md"] });
    expect((await exchangeMemory(session, { put: [], delete: [] })).files.map((f) => f.name)).toEqual(["MEMORY.md"]);
  });

  it("shares a product's files between its sessions, and keeps MEMORY.md out of the store", async () => {
    const product = await createProduct("Share check");
    const todo = await createTodo(product.id, "Do it", BY_HUMAN);
    const one = (await createSession("todo", todo.id, "one")).id;
    const two = (await createSession("product", product.id, "two")).id;
    await exchangeMemory(one, {
      put: [
        { name: "new.md", content: file("new", "Written by one") },
        { name: "MEMORY.md", content: "hand-written" },
        { name: "../escape.md", content: "no" },
      ],
      delete: [],
    });
    const seen = (await exchangeMemory(two, { put: [], delete: [] })).files;
    expect(seen.find((f) => f.name === "new.md")?.content).toContain("Written by one");
    expect((await listMemoryFiles({ kind: "product", id: product.id })).map((f) => f.name)).toEqual(["new.md"]);
  });

  it("keeps clients' memory apart from each other and from products", async () => {
    const a = (await createSession("client", (await createClient("Client A")).id, "a")).id;
    const b = (await createSession("client", (await createClient("Client B")).id, "b")).id;
    await exchangeMemory(a, { put: [{ name: "a.md", content: file("a", "A's") }], delete: [] });
    expect((await exchangeMemory(b, { put: [], delete: [] })).files.map((f) => f.name)).toEqual(["MEMORY.md"]);
  });
  it("answers a runner that names `since` with every name, the content changed since, and a version", async () => {
    const product = await createProduct("Delta check");
    const owner = { kind: "product" as const, id: product.id };
    const one = (await createSession("product", product.id, "one")).id;
    const two = (await createSession("product", product.id, "two")).id;

    // A first exchange asks from null: everything, and no MEMORY.md, which the runner builds.
    const first = await exchangeMemory(one, { put: [{ name: "a.md", content: file("a", "First") }], delete: [], since: null });
    expect(first.files).toEqual([{ name: "a.md", content: file("a", "First") }]);
    expect(first.names).toEqual(["a.md"]);
    const [a] = await memoryFilesSince(owner, null);
    expect(first.version).toBe(a.updatedAt);
    expect(a.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    // Asked from that version, a.md is named but not sent.
    const quiet = await exchangeMemory(two, { put: [], delete: [], since: first.version });
    expect(quiet).toEqual({ files: [], names: ["a.md"], version: first.version });

    // A peer's later write is sent; its deletion leaves the name out.
    await new Promise((r) => setTimeout(r, 5));
    await exchangeMemory(one, { put: [{ name: "b.md", content: file("b", "Second") }], delete: [], since: first.version });
    const seen = await exchangeMemory(two, { put: [], delete: [], since: first.version });
    expect(seen.files.map((f) => f.name)).toEqual(["b.md"]);
    // Newest first (AFK-1968), the order a runner's index keeps.
    expect(seen.names).toEqual(["b.md", "a.md"]);
    expect(seen.version! > first.version!).toBe(true);
    await exchangeMemory(one, { put: [], delete: ["a.md"], since: seen.version });
    expect((await exchangeMemory(two, { put: [], delete: [], since: seen.version })).names).toEqual(["b.md"]);

    // What is not a time asks for everything.
    expect((await exchangeMemory(two, { put: [], delete: [], since: "not a time" })).files.map((f) => f.name)).toEqual(["b.md"]);
  });

  it("keeps a peer's newer file when a session resumes on its older folder (AFK-1886)", async () => {
    const product = await createProduct("Resume check");
    const owner = { kind: "product" as const, id: product.id };
    const parked = (await createSession("product", product.id, "parked")).id;
    const peer = (await createSession("product", product.id, "peer")).id;
    const dir = mkdtempSync(path.join(tmpdir(), "afk-memory-resume-"));
    const there = mkdtempSync(path.join(tmpdir(), "afk-memory-peer-"));
    try {
      await exchangeMemory(peer, { put: [{ name: "lesson.md", content: file("lesson", "Monday") }], delete: [], since: null });
      await new MemorySync(dir, (req) => exchangeMemory(parked, req)).sync({ force: true });
      const other = new MemorySync(there, (req) => exchangeMemory(peer, req));
      await other.sync({ force: true });
      writeFileSync(path.join(there, "lesson.md"), file("lesson", "Thursday"));
      await other.sync();
      // The parked session resumes: a fresh runner on its own folder, still Monday's.
      await new MemorySync(dir, (req) => exchangeMemory(parked, req)).sync({ force: true });
      expect((await listMemoryFiles(owner)).map((f) => f.content)).toEqual([file("lesson", "Thursday")]);
      expect(readFileSync(path.join(dir, "lesson.md"), "utf8")).toBe(file("lesson", "Thursday"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(there, { recursive: true, force: true });
    }
  });

  it("answers a delta for a session with no owner with nothing", async () => {
    expect(await exchangeMemory("no-such-session", { put: [], delete: [], since: null })).toEqual({ files: [], names: [], version: null });
  });
});
