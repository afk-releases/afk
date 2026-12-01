import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { passPlanDraft } from "@/lib/plan-verify-testing";
import { explorationDocsTools, todoDocsTools } from "./docs";
import type { HarnessTool } from "../harness-tool";
import { createDesignShare, getDesign, getDesignFile, getDesignShare, designsDrawnBy, getDesignStill, listDesignStills, listDesignsFor, listLiveDesignShares, putDesignStills, revokeDesignShare } from "@/lib/store/bound/designs";
import { createEpic } from "@/lib/store/bound/epics";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";

/**
 * A session's hands on afk's designs (AFK-845): a folder published, read
 * back, moved and deleted, and the store underneath — versions, files by
 * content hash, and share rows that stop at once when revoked.
 */

let n = 0;
const root = mkdtempSync(path.join(tmpdir(), "afk-designs-"));

function tool(tools: HarnessTool[], name: string): HarnessTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name} in this surface`);
  return found;
}

async function run(tools: HarnessTool[], name: string, args: Record<string, unknown>) {
  const out = await tool(tools, name).run(args as never);
  // read_design leads with its JSON, then the stills as pictures.
  const text = Array.isArray(out) && out[0]?.type === "text" ? out[0].text : out;
  return typeof text === "string" && text.startsWith("{") ? JSON.parse(text) : text;
}

function folder(files: Record<string, string>): string {
  const dir = path.join(root, `d${++n}`);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const manifest = (boards = [{ file: "a.html", title: "A", frame: "desk", w: 1280, h: 800 }], notes: unknown[] = []) =>
  JSON.stringify({ title: "Planner", boards, notes });

async function surface() {
  const product = await createProduct(`Designs ${++n}`);
  const todo = await createTodo(product.id, "Draw it", BY_HUMAN);
  return { tools: await todoDocsTools(product.id, todo.id), product, todo };
}

describe("publish_design", () => {
  it("stores a folder as a design on the session's todo, and a second publish as its next version", async () => {
    const { tools, todo } = await surface();
    const dir = folder({
      "design.json": manifest(
        [
          { file: "a.html", title: "Desk", frame: "desk", w: 1280, h: 800 },
          { file: "b.html", title: "Phone", frame: "phone", w: 390, h: 844 },
        ],
        [{ text: "general" }, { board: "b.html", text: "on b" }],
      ),
      "a.html": `<link rel="stylesheet" href="design.css"><p>a</p>`,
      "b.html": `<p>b</p>`,
      "design.css": "p{color:red}",
    });
    // Where the server knows its own origin, as it does on the M5, the links
    // a person is handed still never carry it (AFK-926): loopback opens
    // nowhere but the Mac.
    vi.stubEnv("AFK_URL", "http://127.0.0.1:2350");
    const first = await run(tools, "publish_design", { dir, note: "first" });
    vi.unstubAllEnvs();
    expect(first).toMatchObject({ version: 1, title: "Planner", owner: { todoId: todo.id }, boards: 2, files: 4, lint: [] });
    expect(first.url).toBe(`/designs/${first.design}?v=1`);
    expect(first.link).toBe(`design:${first.design}`);
    expect(first.pinned).toBe(`design:${first.design}@1`);
    expect(JSON.stringify(first)).not.toContain("127.0.0.1");
    expect((await listDesignsFor({ todoId: todo.ref })).map((d) => d.id)).toEqual([first.design]);

    writeFileSync(path.join(dir, "b.html"), "<p>b, again</p>");
    const second = await run(tools, "publish_design", { dir, design: first.design, note: "b redrawn" });
    expect(second.version).toBe(2);
    // Content-addressed: the unchanged board is the same file in both versions.
    const a1 = await getDesignFile(first.design, 1, "a.html");
    const a2 = await getDesignFile(first.design, 2, "a.html");
    expect(a1!.hash).toBe(a2!.hash);
    expect((await getDesignFile(first.design, 2, "b.html"))!.bytes.toString()).toBe("<p>b, again</p>");
    expect((await getDesignFile(first.design, 1, "b.html"))!.bytes.toString()).toBe("<p>b</p>");

    const read = await run(tools, "read_design", { design: first.design });
    expect(read).toMatchObject({ version: 2, latest: 2, note: "b redrawn", manifest: { title: "Planner" } });
    expect(read.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(await run(tools, "read_design", { design: `design:${first.design}@1`, board: "b.html" })).toBe("<p>b</p>");
  });

  it("refuses a folder without a manifest, a board the folder lacks, and a file of a type a design cannot hold", async () => {
    const { tools } = await surface();
    await expect(run(tools, "publish_design", { dir: folder({ "a.html": "x" }), note: "x" })).rejects.toThrow(/no design\.json/);
    await expect(
      run(tools, "publish_design", { dir: folder({ "design.json": manifest() }), note: "x" }),
    ).rejects.toThrow(/folder has no such file/);
    await expect(
      run(tools, "publish_design", { dir: folder({ "design.json": manifest(), "a.html": "x", "notes.txt": "x" }), note: "x" }),
    ).rejects.toThrow(/notes\.txt/);
    await expect(run(tools, "publish_design", { dir: "relative/path", note: "x" })).rejects.toThrow(/absolute/);
  });

  it("reports what the sandbox will refuse, and publishes anyway", async () => {
    const { tools } = await surface();
    const out = await run(tools, "publish_design", {
      dir: folder({
        "design.json": manifest(),
        "a.html": `<script src="https://unpkg.com/x.js"></script><iframe></iframe><script>fetch('/x');localStorage.a=1</script>{{name}}<img src="missing.png">`,
      }),
      note: "lint",
    });
    expect(out.version).toBe(1);
    const lint = out.lint.join("\n");
    expect(lint).toMatch(/unpkg\.com/);
    expect(lint).toMatch(/<iframe>/);
    expect(lint).toMatch(/fetch/);
    expect(lint).toMatch(/storage/);
    expect(lint).toMatch(/\{\{holes\}\}: name/);
    expect(lint).toMatch(/missing\.png/);
  });
  it("imports a Claude Design canvas folder, and says what it could not bring over", async () => {
    const { tools } = await surface();
    const board = (body: string) =>
      `<html><head><script src="./support.js"></script></head><body><x-dc><helmet><style>body{margin:0}</style></helmet>${body}</x-dc><script type="text/x-dc" data-dc-script data-props='{"who":{"default":"Ada"}}'>class Component extends DCLogic {}</script></body></html>`;
    const out = await run(tools, "publish_design", {
      dir: folder({
        "project/canvas.json": JSON.stringify({
          title: "Imported",
          boards: { "Main.dc.html": { w: 1280, h: 800, title: "Desk" }, "Phone.dc.html": { w: 390, h: 844 } },
          order: ["Main.dc.html", "Phone.dc.html"],
          notes: { a: { x: 0, y: 0, text: "a sticky" } },
        }),
        "project/Main.dc.html": board(`<p>{{who}}</p><img src="/_blob/f00d">`),
        "project/Phone.dc.html": board(`<p>{{missing}}</p>`),
        "_blob/f00d.png": "png",
      }),
      note: "imported from claude.ai",
    });
    expect(out).toMatchObject({ title: "Imported", boards: 2, files: 4, imported: { boards: 2, notes: 1 } });
    expect(out.imported.unresolved).toEqual([expect.stringMatching(/Phone\.html: \{\{missing\}\} has no default/)]);
    expect((await getDesignFile(out.design, 1, "Main.html"))!.bytes.toString()).toContain(`<p>Ada</p><img src="assets/f00d.png">`);
    expect((await getDesignFile(out.design, 1, "assets/f00d.png"))!.bytes.toString()).toBe("png");
    const read = await run(tools, "read_design", { design: out.design });
    expect(read.manifest.notes).toEqual([{ text: "a sticky" }]);
    expect(read.manifest.boards.map((b: { frame: string }) => b.frame)).toEqual(["desk", "phone"]);
  });
});

describe("stills (AFK-846)", () => {
  const png = (w: number, h: number) =>
    sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer();

  it("publishes without stills where nothing can render them, and says why", async () => {
    const { tools } = await surface();
    const out = await run(tools, "publish_design", { dir: folder({ "design.json": manifest(), "a.html": "x" }), note: "x" });
    expect(out.stills).toEqual([]);
    expect(out.noStills.join("\n")).toMatch(/design origin is not listening/);
    expect(out.lint).toEqual([]);
    expect(out.link).toBe(`design:${out.design}`);
  });

  it("never reports an in-app <a href> as a missing file, only what the browser fetches", async () => {
    const { tools } = await surface();
    const out = await run(tools, "publish_design", {
      dir: folder({
        "design.json": manifest(),
        "a.html": `<a href="/p/afk/inbox">Inbox</a><a href="todos.html">Todos</a><img srcset="x1.png 1x, x2.png 2x"><link rel="stylesheet" href="gone.css"><style>@import "more.css"; b{background:url(bg.webp)}</style>`,
      }),
      note: "links",
    });
    const lint = out.lint.join("\n");
    expect(lint).not.toMatch(/inbox|todos\.html/);
    for (const name of ["x1.png", "x2.png", "gone.css", "more.css", "bg.webp"]) expect(lint).toContain(name);
  });

  it("keeps a version's stills, and read_design hands them to a session as pictures", async () => {
    const { tools } = await surface();
    const out = await run(tools, "publish_design", {
      dir: folder({
        "design.json": manifest([
          { file: "a.html", title: "Desk", frame: "desk", w: 1280, h: 800 },
          { file: "b.html", title: "Phone", frame: "phone", w: 390, h: 844 },
        ]),
        "a.html": "a",
        "b.html": "b",
      }),
      note: "x",
    });
    await putDesignStills(out.design, 1, [
      { board: "a.html", mediaType: "image/png", bytes: await png(2560, 1600) },
      { board: "b.html", mediaType: "image/png", bytes: await png(780, 1688) },
    ]);
    expect(await listDesignStills(out.design, 1)).toEqual(["a.html", "b.html"]);
    expect((await getDesignStill(out.design, 1, "a.html"))!.bytes.length).toBeGreaterThan(0);

    const read = (await tool(tools, "read_design").run({ design: `design:${out.design}@1#b.html` } as never)) as {
      type: string;
      text?: string;
      data?: string;
    }[];
    const meta = JSON.parse(read[0].text!);
    expect(meta.stills.shown).toEqual(["b.html", "a.html"]);
    const images = read.filter((c) => c.type === "image");
    expect(images).toHaveLength(2);
    // Handed over inside what the model can be shown, not at 2×.
    const size = await sharp(Buffer.from(images[1].data!, "base64")).metadata();
    expect(Math.max(size.width!, size.height!)).toBeLessThanOrEqual(1568);

    const one = (await tool(tools, "read_design").run({ design: out.design, board: "a.html" } as never)) as {
      type: string;
      text?: string;
    }[];
    expect(one[0]).toEqual({ type: "text", text: "a" });
    expect(one[1].type).toBe("image");
  });
});

describe("designs in search_docs (AFK-846)", () => {
  it("finds a design by a word in its notes, under the owner it searches", async () => {
    const { tools, todo } = await surface();
    const out = await run(tools, "publish_design", {
      dir: folder({
        "design.json": manifest(undefined, [{ text: "The switcher opens over Backlog with a quokka badge" }]),
        "a.html": "x",
      }),
      note: "x",
    });
    const hits = JSON.parse((await tool(tools, "search_docs").run({ query: "quokka" } as never)) as string);
    expect(hits).toEqual([
      expect.objectContaining({ kind: "design", id: out.design, link: `design:${out.design}`, todoId: todo.id, todoRef: todo.ref }),
    ]);
    expect(hits[0].snippet).toContain("«quokka»");
    expect(await tool(tools, "search_docs").run({ query: "quokka badger" } as never)).toBe("no matches");
    // A word inside another is not the word.
    expect(await tool(tools, "search_docs").run({ query: "quok" } as never)).toBe("no matches");
  });
});

describe("the designs a session drew", () => {
  it("holds its drafts and those it published that moved to the work", async () => {
    const { tools, product, todo } = await surface();
    const session = await createSession("product", product.id, "Explore");
    const draft = await run(tools, "publish_design", {
      dir: folder({ "design.json": manifest(), "a.html": "x" }),
      note: "draft",
      session_id: session.id,
    });
    await run(tools, "move_design", { design: draft.design, todo_id: todo.ref });
    expect((await designsDrawnBy(session.id)).map((d) => d.id)).toEqual([]);
    const { publishDesign } = await import("@/lib/store/bound/designs");
    const { design } = await publishDesign({
      owner: { todoId: todo.id },
      manifest: { title: "Mine", boards: [{ file: "a.html", title: "A", frame: "desk", w: 10, h: 10 }], notes: [] },
      files: [],
      note: "x",
      sessionId: session.id,
    });
    expect((await designsDrawnBy(session.id)).map((d) => d.id)).toEqual([design.id]);
  });
});

describe("move_design and delete_design", () => {
  it("moves a draft to the todo the work is filed on, refuses to delete it there, and refuses an epic", async () => {
    const { tools, product, todo } = await surface();
    const session = await createSession("product", product.id, "Explore");
    const out = await run(tools, "publish_design", {
      dir: folder({ "design.json": manifest(), "a.html": "x" }),
      note: "draft",
      session_id: session.id,
    });
    expect(out.owner).toEqual({ sessionId: session.id, draft: true });
    const epic = await createEpic({ productId: product.id, title: "The work" });
    await expect(run(tools, "move_design", { design: out.design, epic_id: epic.ref })).rejects.toThrow(
      "epic_id is refused",
    );
    const moved = await run(tools, "move_design", { design: out.design, todo_id: todo.ref });
    expect(moved.to).toEqual({ todoId: todo.id });
    await expect(run(tools, "delete_design", { design: out.design })).rejects.toThrow(/never deleted/);
    await run(tools, "move_design", { design: out.design, session_id: session.id });
    expect(await run(tools, "delete_design", { design: out.design })).toMatchObject({ deleted: out.design });
    expect(await getDesign(out.design)).toBeNull();
  });

  /* AFK-1315: an exploration's make_plan makes its draft design its plan,
     where it is, and a plan is never deleted. */
  it("makes an exploration's draft design its plan, which is never deleted", async () => {
    const { tools, product } = await surface();
    const session = await createSession("product", product.id, "Explore");
    const out = await run(tools, "publish_design", {
      dir: folder({ "design.json": manifest(), "a.html": "x" }),
      note: "draft",
      session_id: session.id,
    });
    const own = explorationDocsTools({ productId: product.id }, session.id);
    await passPlanDraft(product.id, session.id, { designId: out.design });
    const planned = await run(own, "make_plan", { design_id: `design:${out.design}` });
    expect(planned).toMatchObject({ design: out.design, sessionId: session.id, plan: true });
    expect(await getDesign(out.design)).toMatchObject({ sessionId: session.id, plan: true });
    await expect(run(tools, "delete_design", { design: out.design })).rejects.toThrow(/is a plan/);
  });
});

describe("design shares", () => {
  it("lists a share while it is live, and not once revoked or expired", async () => {
    const { tools } = await surface();
    const out = await run(tools, "publish_design", { dir: folder({ "design.json": manifest(), "a.html": "x" }), note: "x" });
    const live = await createDesignShare(out.design, 1, new Date(Date.now() + 86_400_000).toISOString());
    await createDesignShare(out.design, 1, new Date(Date.now() - 1000).toISOString());
    expect(live.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect((await listLiveDesignShares(out.design)).map((s) => s.id)).toEqual([live.id]);
    expect(await getDesignShare({ token: live.token })).toMatchObject({ id: live.id, revokedAt: null });
    expect(await revokeDesignShare(live.id)).toBe(true);
    expect(await revokeDesignShare(live.id)).toBe(false);
    expect(await listLiveDesignShares(out.design)).toEqual([]);
    expect((await getDesignShare({ id: live.id }))!.revokedAt).not.toBeNull();
  });
});
