import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { byEyeTodos, DESIGN_SHELL, ensureByEyeTodos, INBOX_QUESTION, LONG_ROWS, SCREEN_MINUTES } from "./hub-seed-by-eye";
import { SEED_STAMP_KEY } from "./hub-seed-keep";
import { BY_HUMAN } from "./domain/todos";
import { findScript } from "../../runner/scripted-cli.mts";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";

describe("the by-eye todos a hub's fixture board keeps (AFK-4868)", () => {
  it("writes each body as a script the scripted CLI reads, naming its own ref", () => {
    const todos = byEyeTodos("Europe/London");
    expect(todos.map((t) => t.item)).toEqual([1, 2, 3, 4, 5]);
    const [screen, long, design, inbox, due] = todos.map((t) => findScript(t.body("FIX-9"))!);
    // One turn, held open by a shell step, so its browser stays up while a person takes control.
    expect(screen).toEqual([
      [
        expect.objectContaining({ tool: "browser_navigate", server: "playwright" }),
        expect.objectContaining({ say: expect.any(String) }),
        { shell: `sleep ${SCREEN_MINUTES * 60}` },
        expect.objectContaining({ say: expect.any(String) }),
        { tool: "close_todo", input: { todo_id: "FIX-9", outcome: "done" } },
      ],
      [{ again: {} }],
    ]);
    // Long in rows, a paragraph each, never one long message.
    expect(long[0].filter((s) => "say" in s)).toHaveLength(LONG_ROWS + 1);
    expect(long[0].at(-1)).toEqual({ tool: "close_todo", input: { todo_id: "FIX-9", outcome: "done" } });
    // Published by the Do, so its cell draws the stills read_design hands back.
    expect(design[0].slice(0, 3)).toEqual([
      { shell: DESIGN_SHELL },
      { tool: "publish_design", input: { dir: "{{step:0:stdout}}", note: expect.any(String), todo_id: "FIX-9" } },
      { tool: "read_design", input: { design: "{{step:1:design}}" } },
    ]);
    // Says it has started first, takes back an earlier try's Question, then asks twice, the second storing the card, then parks until the person answers.
    expect(inbox[0][1]).toEqual({ tool: "withdraw_questions", input: { questions: [INBOX_QUESTION], reason: expect.any(String) } });
    expect(inbox[0][2]).toEqual({ shell: "sleep 60" });
    expect(inbox[0][3]).toMatchObject({ tool: "ask_questions", input: { questions: [{ header: "Device check", question: INBOX_QUESTION, for_user: true }] } });
    expect(inbox[0][4]).toEqual(inbox[0][3]);
    expect(inbox[0][5]).toMatchObject({ tool: "wait_for", input: { sitting: true } });
    // Closed only by the answer's revival, which quotes the Question; any other runs the first turn again (AFK-12414).
    expect(inbox[1][0]).toEqual({ again: { unless: INBOX_QUESTION } });
    expect(inbox[1].at(-1)).toEqual({ tool: "close_todo", input: { todo_id: "FIX-9", outcome: "done" } });
    // Every other item's revival sets its state up again.
    for (const other of [screen, long, design, due]) expect(other.at(-1)).toEqual([{ again: {} }]);
    // Tomorrow on the board's calendar, worked out as the Do runs.
    expect(due[0][0]).toEqual({ shell: 'printf %s "$(TZ=Europe/London date -d tomorrow +%F)"' });
    expect(due[0][1]).toMatchObject({ tool: "add_todo", input: { surfaces_on: "{{step:0:stdout}}" } });
  });

  it("ends each set-up on a message of its own saying it has started or is ready, and what to do next (AFK-11897)", () => {
    const said = byEyeTodos("Europe/London").map((t) => findScript(t.body("FIX-9"))!.flat().flatMap((s) => ("say" in s ? [String(s.say)] : [])));
    const [screen, long, design, inbox, due] = said;
    expect(screen[0]).toMatch(/^Ready: take control of my screen now/);
    expect(long.at(-1)).toBe(`Ready: scroll up through these ${LONG_ROWS} rows now.`);
    expect(design.at(-1)).toBe("Ready: scroll up to the design's pictures, in the result above.");
    expect(inbox[0]).toBe("Started: lock your phone now. A Question arrives in your Inbox in about a minute.");
    expect(due.at(-1)).toMatch(/^Ready: a todo surfacing tomorrow is filed\./);
    for (const t of byEyeTodos("Europe/London")) expect(t.title).toMatch(/^Device check: /);
  });

  it("writes item 3's design folder with a shell, as publish_design reads it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "by-eye-"));
    try {
      const made = execFileSync("/bin/sh", ["-c", DESIGN_SHELL], { cwd: dir, encoding: "utf8" });
      expect(readdirSync(made).sort()).toEqual(["design.json", "desk.html", "phone.html"]);
      const manifest = JSON.parse(readFileSync(path.join(made, "design.json"), "utf8"));
      expect(manifest.boards.map((b: { file: string }) => b.file)).toEqual(["desk.html", "phone.html"]);
      expect(readFileSync(path.join(made, "phone.html"), "utf8")).toMatch(/^<!doctype html>[^]*<\/html>\n$/);
      rmSync(path.dirname(made), { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps them stopped on Fixture, reopening a closed one under its own ref, only where the fixture stamp is", async () => {
    const store = openStore(TEST_DB);
    const fixture = (await store.listProducts("active")).find((p) => p.slug === "fixture") ?? (await store.createProduct("Fixture"));
    const had = await store.getSetting(SEED_STAMP_KEY);
    if (had) await store.deleteSetting(SEED_STAMP_KEY);
    expect(await ensureByEyeTodos(store, "Europe/London")).toMatch(/no fixture seed's stamp/);
    await store.setSetting(SEED_STAMP_KEY, "test");
    try {
      expect(await ensureByEyeTodos(store, "Europe/London")).toMatch(/made, stopped/);
      const titles = byEyeTodos("Europe/London").map((t) => t.title);
      const kept = async () => (await store.listTodosForProduct(fixture.id)).filter((t) => titles.includes(t.title));
      const first = await kept();
      expect(first).toHaveLength(5);
      for (const t of first) {
        expect(t.state).toBe("open");
        expect(t.stoppedAt).not.toBeNull();
        expect((await store.getTodo(t.id))!.body).toContain(t.ref);
      }
      // A Do closed one: the next boot reopens it, stopped, under the same ref.
      await store.setTodoState(null, first[0].id, "closed", "done");
      expect(await ensureByEyeTodos(store, "Europe/London")).toMatch(new RegExp(`${first[0].ref} reopened, stopped`));
      const again = await kept();
      expect(again.map((t) => t.ref).sort()).toEqual(first.map((t) => t.ref).sort());
      expect(again.every((t) => t.state === "open" && t.stoppedAt)).toBe(true);
      // A Do on one is left alone.
      await store.setTodoOnActivity(null, first[1].id, true);
      expect(await ensureByEyeTodos(store, "Europe/London")).toMatch(new RegExp(`${first[1].ref} left as it is`));
    } finally {
      if (had) await store.setSetting(SEED_STAMP_KEY, had);
      else await store.deleteSetting(SEED_STAMP_KEY);
    }
  });
  it("renames each todo a board made before AFK-11897 in place, keeping its ref and making none (AFK-11897)", async () => {
    const store = openStore(TEST_DB);
    const fixture = (await store.listProducts("active")).find((p) => p.slug === "fixture") ?? (await store.createProduct("Fixture"));
    const had = await store.getSetting(SEED_STAMP_KEY);
    await store.setSetting(SEED_STAMP_KEY, "test");
    try {
      const items = byEyeTodos("Europe/London");
      // The board as it stood: each todo under its old title, whatever the boot before kept.
      const before = await store.listTodosForProduct(fixture.id);
      const old = new Map<string, string>();
      for (const item of items) {
        const t = before.find((x) => x.title === item.title || x.title === item.formerly) ?? (await store.createTodo(fixture.id, item.formerly, BY_HUMAN));
        await store.updateTodo(null, t.id, { title: item.formerly });
        old.set(item.formerly, t.ref);
      }
      const count = (await store.listTodosForProduct(fixture.id)).length;
      expect(await ensureByEyeTodos(store, "Europe/London")).toMatch(/renamed|reopened/);
      const after = await store.listTodosForProduct(fixture.id);
      expect(after).toHaveLength(count);
      for (const item of items) {
        const t = after.find((x) => x.ref === old.get(item.formerly))!;
        expect(t.title).toBe(item.title);
        expect(after.some((x) => x.title === item.formerly)).toBe(false);
      }
    } finally {
      if (had) await store.setSetting(SEED_STAMP_KEY, had);
      else await store.deleteSetting(SEED_STAMP_KEY);
    }
  });
});
