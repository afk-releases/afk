import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { SEED_STAMP_KEY } from "./hub-seed-keep";
import { ensureFixturePlaceNext } from "./hub-seed-place-next";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";
import { PRODUCT_MANAGER_SCRIPTS } from "../../e2e/journeys-seed";
import { fromResults } from "../../runner/scripted-cli.mts";
import { HOLD_KICK_OFF_TASK, prefaced, proofSessionKickOff, sittingEndMessage, sittingPreface } from "./wakes";
import { answerSlide, createDeck, getDeck, listSlidesForDeck, reachSittingEnd } from "./store/bound/decks";
import { publishDesign } from "./store/bound/designs";
import { createProduct, setProductRole } from "./store/bound/products";
import { answerProposal, getProposal } from "./store/bound/proposals";
import { createSession } from "./store/bound/sessions";
import { addJourney, addSlideJourneys, getJourney } from "./store/bound/journeys";
import { currentPlaceNext, requestPlaceNext } from "./store/bound/place-next";
import { productTools } from "./harness-mcp";

const run = promisify(execFile);

const MANIFEST = { title: "Kick-off", boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 1280, h: 800 }], notes: [] };

describe("What to place next asked on a hub's fixture board (AFK-11171)", () => {
  it("asks for one on Fixture where its product manager is on and none is open, only where the fixture stamp is", async () => {
    const store = openStore(TEST_DB);
    const fixture = (await store.listProducts("active")).find((p) => p.slug === "fixture") ?? (await store.createProduct("Fixture"));
    const had = await store.getSetting(SEED_STAMP_KEY);
    if (had) await store.deleteSetting(SEED_STAMP_KEY);
    const now = new Date("2026-11-29T09:00:00Z");
    expect(await ensureFixturePlaceNext(store, now)).toMatch(/no fixture seed's stamp/);
    expect(await store.currentPlaceNext(fixture.id)).toBeNull();
    await store.setSetting(SEED_STAMP_KEY, "test");
    try {
      await store.setProductRole(fixture.id, "product_manager", false);
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/product manager is off/);
      expect(await store.currentPlaceNext(fixture.id)).toBeNull();

      await store.setProductRole(fixture.id, "product_manager", true);
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/asked on Fixture/);
      const asked = (await store.currentPlaceNext(fixture.id))!;
      expect(asked).toMatchObject({ state: "preparing", runOutAt: "2026-12-04T09:00:00.000Z", perDay: null });

      // The next boot keeps it, preparing or open.
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/is preparing, so it is kept/);
      await store.preparePlaceNext(asked.id, { rows: [], runOutAt: asked.runOutAt, perDay: null, sessionId: null });
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/is open, so it is kept/);
      expect((await store.currentPlaceNext(fixture.id))!.id).toBe(asked.id);

      // Once a person places from it, the next boot asks again.
      await store.settlePlaceNext(asked.id, "placed");
      expect(await ensureFixturePlaceNext(store, now)).toMatch(/asked on Fixture/);
      expect((await store.currentPlaceNext(fixture.id))!.id).not.toBe(asked.id);
    } finally {
      if (had) await store.setSetting(SEED_STAMP_KEY, had);
      else await store.deleteSetting(SEED_STAMP_KEY);
    }
  });
});

/**
 * Proof session's scripted kick-off played through the product manager's own
 * tools on `product`: each tool step called in-process, and each shell step
 * run with an afk-tool on its PATH that asks a server in this process to call
 * the tool it names (AFK-12915). That afk-tool is a shell script asking by
 * curl, which starts in a fraction of a node's time (AFK-14725): the answer
 * and a newline on stdout, or the error on stderr and a non-zero exit. A
 * publish_design, whose stills a cell's browser draws, is the store's own
 * publish. Its steps' results, in order.
 */
async function playKickOff(product: { id: string }, session: { id: string }): Promise<unknown[]> {
  return await playTurn(product, session, String(proofSessionKickOff(HOLD_KICK_OFF_TASK)));
}

/** The scripted product manager's turn for `prompt`, played as {@link playKickOff} plays the kick-off. */
async function playTurn(product: { id: string }, session: { id: string }, prompt: string): Promise<unknown[]> {
  const tools = await productTools(product.id, session.id);
  const call = async (name: string, input: unknown): Promise<string> => {
    if (name === "publish_design") {
      const { design } = await publishDesign({ owner: { sessionId: session.id }, manifest: MANIFEST, files: [], note: "v1", sessionId: session.id });
      return JSON.stringify({ design: design.id });
    }
    return (await tools.find((t) => t.name === name)!.run(input as never)) as string;
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString("utf8")));
    req.on("end", () => {
      call(req.url!.slice(1), JSON.parse(body || "{}")).then(
        (out) => res.writeHead(200).end(out),
        (e: Error) => res.writeHead(500).end(e.message),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const bin = mkdtempSync(path.join(tmpdir(), "kick-off-tool-"));
  writeFileSync(
    path.join(bin, "afk-tool"),
    `#!/bin/sh
out=$(mktemp)
code=$(curl -sS --noproxy '*' -o "$out" -w '%{http_code}' --data-binary @- "http://127.0.0.1:${(server.address() as AddressInfo).port}/$1") || { rm -f "$out"; exit 1; }
case "$code" in
2??) cat "$out"; echo; rm -f "$out" ;;
*) cat "$out" >&2; echo >&2; rm -f "$out"; exit 1 ;;
esac
`,
  );
  chmodSync(path.join(bin, "afk-tool"), 0o755);
  const turn = Object.entries(PRODUCT_MANAGER_SCRIPTS).find(([key]) => prompt.includes(key.slice("contains:".length)))![1];
  const results: unknown[] = [];
  try {
    for (const step of turn as Record<string, unknown>[]) {
      if ("shell" in step) {
        const ran = await run("/bin/sh", ["-c", step.shell as string], { cwd: bin, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
        results.push({ code: 0, ...ran });
      } else if (typeof step.tool === "string") results.push(JSON.parse(await call(step.tool, fromResults(step.input, results))));
      else results.push(null);
    }
  } finally {
    server.close();
    rmSync(bin, { recursive: true, force: true });
  }
  return results;
}

describe("Proof session's scripted kick-off, played through the product manager's tools (AFK-11171)", () => {
  const fresh = async () => {
    const product = await createProduct(`Probe ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const session = await createSession("product", product.id, "Kick-off", "product_manager");
    const deck = await createDeck(product.id, { sessionId: session.id });
    const asked = (await requestPlaceNext(product.id, null, null))!;
    return { product, session, deck, asked };
  };

  it("prepares the deck, proposes, prepares What to place next, and finishes the assembly", async () => {
    const { product, session, deck, asked } = await fresh();
    const results = await playKickOff(product, session);
    const proposal = (results[3] as { proposal: string }).proposal;
    expect(await getProposal(proposal)).toMatchObject({ state: "open", productId: product.id });
    const slides = await listSlidesForDeck(deck.id);
    expect(slides.map((s) => s.kind)).toEqual(["note", "roadmap", "proposal", "note"]);
    // A first kick-off's milestone, drawn, its journeys all new.
    expect(slides[1]).toMatchObject({ title: "Milestone 1: the fixture opens to the public", design: expect.objectContaining({ id: expect.any(String) }) });
    expect(slides[1].journeys!.map((j) => j.ref ?? null)).toEqual([null, null]);
    expect((await getDeck(deck.id))!.assembledAt).toBeTruthy();
    expect(await currentPlaceNext(product.id)).toMatchObject({ id: asked.id, state: "open", rows: [expect.objectContaining({ proposalId: proposal })] });
  });

  // AFK-12915: where Plan holds a milestone with journeys, the kick-off is a rethink, and a yes to its slide rewrites a journey.
  it("redraws the milestone on Plan as a rethink, whose yes rewrites the first journey it names and adds one", async () => {
    const { product, session, deck, asked } = await fresh();
    const tools = await productTools(product.id, session.id);
    const run1 = async (name: string, input: unknown) => JSON.parse((await tools.find((t) => t.name === name)!.run(input as never)) as string);
    const reads = await addJourney({ productId: product.id, title: "A visitor reads what is left before the fixture opens, and shares it", roles: ["Visitor"], why: "Knows when it opens." });
    const ticks = await addJourney({ productId: product.id, title: "An organiser ticks off a launch check", roles: ["Organiser"], why: "Done shows at once." });
    const milestone = await run1("add_todo", { title: "The fixture opens to the public", milestone: true, body: "The fixture opening." });
    await run1("set_acceptance", { on: milestone.ref, text: `1. The status page lists it.\nJourney: ${reads.ref}, ${ticks.ref}` });

    const results = await playKickOff(product, session);
    const slides = await listSlidesForDeck(deck.id);
    expect(slides.map((s) => s.kind)).toEqual(["note", "roadmap", "proposal", "note"]);
    // Titled from the milestone, never from its Plan row, which starts with the ref.
    expect(slides[1].title).toBe("Milestone 1: the fixture opens to the public");
    expect(slides[1].journeys).toEqual([
      { ref: reads.ref, title: "A visitor reads what is left before the fixture opens, on the status page", roles: ["Visitor"], why: "Knows when it opens.", changed: true },
      { ref: ticks.ref, title: ticks.title, roles: ["Organiser"], why: "Done shows at once." },
      { title: "An organiser shares what is left before the fixture opens", roles: ["Organiser", "Visitor"], why: expect.any(String) },
    ]);
    // What to place next names the milestone on Plan by ref, adding none.
    const proposal = (results[3] as { proposal: string }).proposal;
    expect(await currentPlaceNext(product.id)).toMatchObject({ id: asked.id, state: "open", rows: [expect.objectContaining({ proposalId: proposal })], milestones: [] });

    const yes = await addSlideJourneys(slides[1].id, { by: { id: "p-1", name: "Proof session" }, eventSeq: null });
    expect(yes.rewritten.map((j) => [j.ref, j.title])).toEqual([[reads.ref, "A visitor reads what is left before the fixture opens, on the status page"]]);
    expect(yes.added.map((j) => j.title)).toEqual(["An organiser shares what is left before the fixture opens"]);
    expect((await getJourney(ticks.ref))!.title).toBe(ticks.title);
  });

  // AFK-13293: the close places the milestone ahead of the epic it holds, and a rethink's close builds nothing from an
  // earlier kick-off's accepted proposal, whose epic the milestone holds already, with no row of its own.
  describe("its close", () => {
    const close = String(prefaced(sittingPreface(true, [], [], false, true), sittingEndMessage(4, [], true)));
    const by = { id: "p-1", name: "Proof session" };
    const order = async (product: { id: string }, session: { id: string }) => {
      const tools = await productTools(product.id, session.id);
      const rows = JSON.parse((await tools.find((t) => t.name === "read_roadmap")!.run({} as never)) as string).rows as { kind: string; epic: string | null; ref?: string; state: string }[];
      return rows.filter((r) => r.state === "placed").map((r) => r.epic ?? r.ref);
    };
    // A first kick-off whose proposal Proof session accepted on its slide, behind an epic placed before it, then closed.
    const closedOnce = async () => {
      const { product, session, deck } = await fresh();
      const tools = await productTools(product.id, session.id);
      const call = async (name: string, input: unknown) => JSON.parse((await tools.find((t) => t.name === name)!.run(input as never)) as string);
      const results = await playKickOff(product, session);
      const proposal = (results[3] as { proposal: string }).proposal;
      const slide = (await listSlidesForDeck(deck.id)).find((s) => s.kind === "proposal")!;
      await answerSlide(slide.id, "accepted", null, by);
      await answerProposal(proposal, "accepted", null, by);
      await reachSittingEnd(deck.id);
      const ahead = await call("create_epic", { title: "Already placed", label: "Ahead" });
      await call("add_todo", { title: "Build what is already placed", body: "Work placed before the kick-off closed.", epic: ahead.ref });
      await call("place_epic", { epic: ahead.ref });
      const played = await playTurn(product, session, close);
      return { product, session, proposal, ahead: ahead.ref as string, played };
    };

    it("puts the accepted proposal's epic into the milestone, placed where the epic stood", async () => {
      const { product, session, proposal, ahead, played } = await closedOnce();
      expect(played[1]).toMatchObject({ code: 0 });
      const tools = await productTools(product.id, session.id);
      const epic = (JSON.parse((await tools.find((t) => t.name === "read_proposal")!.run({ proposal } as never)) as string) as { epic: string }).epic.split(" ")[0];
      const rows = JSON.parse((await tools.find((t) => t.name === "read_roadmap")!.run({} as never)) as string).rows as { kind: string; epic: string | null; ref?: string; openTodos: number }[];
      const milestone = rows.find((r) => r.kind === "milestone")!;
      // Placed where the epic stood, the milestone holds its work, so the epic has no row of its own.
      expect(await order(product, session)).toEqual([ahead, milestone.ref]);
      expect(milestone.openTodos).toBe(2); // Its own, and the epic's one.
      expect(rows.map((r) => r.epic)).not.toContain(epic);
    });

    it("ends with exit 0 on a rethink whose board holds an earlier kick-off's accepted proposal, changing nothing of it", async () => {
      const { product, session, ahead } = await closedOnce();
      const before = await order(product, session);
      const deck = await createDeck(product.id, { sessionId: session.id });
      await playKickOff(product, session);
      expect((await listSlidesForDeck(deck.id)).map((s) => s.kind)).toEqual(["note", "roadmap", "proposal", "note"]);
      const played = await playTurn(product, session, close);
      expect(played[1]).toMatchObject({ code: 0 });
      expect(before[0]).toBe(ahead);
      expect(await order(product, session)).toEqual(before);
    });
  });
});
