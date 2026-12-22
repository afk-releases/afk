/**
 * A conversation a person opened that a restart took before its first turn
 * (AFK-5904): the boot sweep starts it again under its row with the same
 * first message, once, and where it can't, its transcript says why and offers
 * one press that does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { sessionManager } from "@/lib/session-manager";
import { createProduct } from "@/lib/store/bound/products";
import {
  addSessionAttachment,
  appendSessionEvent,
  createSession,
  getSession,
  listSessionEvents,
  reconcileDeadSessions,
  recordSessionStatus,
  setSessionCliId,
} from "@/lib/store/bound/sessions";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { Transcript } from "@/lib/transcript";
import { firstWordsOf, startAgain, startAgainRefusal, startLostConversations } from "./start-again";
import { ScriptedCli, initMessage, testSpec, until } from "./session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));

const laurence = { id: "person-laurence", name: "Laurence" };

describe("a conversation a restart took before its first turn", () => {
  let n = 0;
  let spawned: ScriptedCli[];
  /** Whether the next spawn throws, as a start the kill switch or a lost token refuses does. */
  let spawnFails: boolean;
  const realFactory = sessionManager.liveSession;

  beforeEach(() => {
    spawned = [];
    spawnFails = false;
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      return new LiveSession(id, async () => testSpec(), {
        query: async (params) => {
          if (spawnFails) throw new Error("Personal's Claude token could not be read from /x (EACCES).");
          spawned.push(cli);
          const q = cli.fn(params);
          cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  /** A session opened with `said`, and `file` where given, waiting for room in its cell when the server went. */
  async function lost(said: Record<string, unknown>, opts: { job?: "tech_lead" | "verify"; file?: string } = {}) {
    const product = await createProduct(`Lost first turns ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const row = await createSession("product", product.id, "Why is the queue slow?", opts.job);
    await recordSessionStatus(row.id, "starting");
    await appendSessionEvent(row.id, "status", { status: "starting" });
    const attachments = opts.file ? [await addSessionAttachment(row.id, { name: opts.file, mediaType: "image/png", bytes: Buffer.from("png-bytes") })] : [];
    await appendSessionEvent(row.id, "user_input", { ...said, attachments });
    await appendSessionEvent(row.id, "cell_waiting", { line: "waiting for room in Acme's cell" });
    return row;
  }

  /** What the sweep makes of rows a restart left mid-start. */
  async function restart(): Promise<string[]> {
    const { errored } = await reconcileDeadSessions([]);
    return errored;
  }

  const fold = async (id: string) => {
    const t = new Transcript();
    for (const e of await listSessionEvents(id)) t.apply(e);
    return t.items;
  };

  it("starts it again under its row, and its CLI hears the person's first message and files", async () => {
    const opened = await lost({ text: "Why is the queue slow?", person: laurence }, { file: "queue.png" });

    const errored = await restart();
    expect(errored).toContain(opened.id);
    expect(await startAgainRefusal((await getSession(opened.id))!)).toBeNull();

    const { started, offered } = await startLostConversations([opened.id]);
    expect(started).toEqual([opened.id]);
    expect(offered).toEqual([]);
    expect(await until(() => spawned.some((s) => s.prompts.some((p) => p.includes("Why is the queue slow?"))))).toBe(true);
    expect(await until(async () => (await getSession(opened.id))!.status !== "starting")).toBe(true);
    expect((await getSession(opened.id))!.status).not.toBe("error");

    const said = (await listSessionEvents(opened.id)).filter((e) => e.type === "user_input").map((e) => e.payload as { text: string; person?: unknown });
    expect(said).toHaveLength(2);
    expect(said[1]).toMatchObject({ text: "Why is the queue slow?", person: laurence, attachments: [expect.objectContaining({ name: "queue.png" })] });
    const items = await fold(opened.id);
    expect(items).toContainEqual(expect.objectContaining({ kind: "info", text: "a restart took the first turn · afk started the session again from the first message" }));
  });

  it("starts again with an Office file's text as it was read at the first send, and a PDF's bytes as they were (AFK-14763)", async () => {
    const product = await createProduct(`Lost first turns ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    const row = await createSession("product", product.id, "What do these say?");
    const deck = await addSessionAttachment(row.id, { name: "deck.pptx", mediaType: "", bytes: Buffer.from("PK"), text: "## Slide 1\n\nQueue figures" });
    const pdf = await addSessionAttachment(row.id, { name: "spec.pdf", mediaType: "application/pdf", bytes: Buffer.from("%PDF") });
    await appendSessionEvent(row.id, "user_input", { text: "What do these say?", person: laurence, attachments: [deck, pdf] });
    expect((await firstWordsOf((await getSession(row.id))!))!.attachments).toEqual([
      { name: "deck.pptx", mediaType: "", data: Buffer.from("PK").toString("base64"), text: "## Slide 1\n\nQueue figures" },
      { name: "spec.pdf", mediaType: "application/pdf", data: Buffer.from("%PDF").toString("base64") },
    ]);
  });

  it("leaves a wake's session, a Verify's, and one that reached its first turn, as the sweep left them", async () => {
    const role = await lost({ text: "Message for the tech lead", wake: true }, { job: "tech_lead" });
    const verify = await lost({ text: "Verify AFK-1's change" }, { job: "verify" });
    const resumable = await lost({ text: "Hello", person: laurence });
    await setSessionCliId(resumable.id, "cli-resumable");
    await restart();

    expect(await startLostConversations([role.id, verify.id, resumable.id])).toEqual({ started: [], offered: [] });
    expect(spawned).toEqual([]);
    for (const row of [role, verify, resumable]) expect((await getSession(row.id))!.status).toBe("error");
  });

  it("starts again an exploration no person typed to, such as a copy's driver opens", async () => {
    const opened = await lost({ text: "Why is the queue slow?" });
    await restart();
    expect(await startLostConversations([opened.id])).toEqual({ started: [opened.id], offered: [] });
    expect(await until(() => spawned.some((s) => s.prompts.some((p) => p.includes("Why is the queue slow?"))))).toBe(true);
  });

  it("offers Start again where its start fails, and a press starts it again and withdraws the offer", async () => {
    const opened = await lost({ text: "Why is the queue slow?", person: laurence });
    await restart();
    spawnFails = true;
    expect(await startLostConversations([opened.id])).toEqual({ started: [opened.id], offered: [] });
    // The spawn's failure ends its start in error: the next restart's sweep offers the press, never a second start.
    expect(await until(async () => (await getSession(opened.id))!.status === "error")).toBe(true);
    expect(await startLostConversations([opened.id])).toEqual({ started: [], offered: [opened.id] });
    let row = (await fold(opened.id)).find((i) => i.kind === "start_again");
    expect(row).toMatchObject({
      kind: "start_again",
      why: expect.stringContaining("while waiting for room in Acme's cell"),
      again: "it was started again once already, and that start was lost too",
      offered: true,
    });

    spawnFails = false;
    await startAgain(opened.id, laurence);
    expect(await until(() => spawned.some((s) => s.prompts.some((p) => p.includes("Why is the queue slow?"))))).toBe(true);
    const items = await fold(opened.id);
    row = items.find((i) => i.kind === "start_again");
    expect(row).toMatchObject({ offered: false });
    expect(items).toContainEqual(expect.objectContaining({ kind: "info", text: "started again from the first message by", by: laurence }));
  });

  it("launches one CLI where two presses come at once", async () => {
    const opened = await lost({ text: "Why is the queue slow?", person: laurence });
    await restart();
    const both = await Promise.allSettled([startAgain(opened.id, laurence), startAgain(opened.id, laurence)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toContain("it is already running");
    expect(await until(() => spawned.length > 0)).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(spawned).toHaveLength(1);
    expect((await listSessionEvents(opened.id)).filter((e) => e.type === "started_again")).toHaveLength(1);
  });

  it("holds its claim across the route's copy of the module and the boot sweep's", async () => {
    const opened = await lost({ text: "Why is the queue slow?", person: laurence });
    await restart();
    await setSessionCliId(opened.id, "cli-raced");
    vi.resetModules();
    const route = (await import("./start-again")).startAgain;
    vi.resetModules();
    const sweep = (await import("./start-again")).startAgain;
    expect(route).not.toBe(sweep);

    // The route's press claims the row before its first await; the sweep's copy sees that claim.
    const pressed = route(opened.id, laurence);
    await expect(sweep(opened.id, null)).rejects.toThrow("it is already running");
    await expect(pressed).rejects.toThrow("it reached its first turn");
    // Released once the press has settled, so the next refusal is the row's own.
    await expect(sweep(opened.id, null)).rejects.toThrow("it reached its first turn");
  });

  it("says why where the start again itself throws", async () => {
    const opened = await lost({ text: "Why is the queue slow?", person: laurence });
    await restart();
    await setSessionCliId(opened.id, "cli-raced");
    await expect(startAgain(opened.id, laurence)).rejects.toThrow("it reached its first turn, so a message resumes it");
  });
});
