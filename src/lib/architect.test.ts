import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { PlatformText } from "./wakes";

/**
 * The architect (AFK-2427): its weekly check diffs the accepted views
 * against the shape reading at main and wakes the role only on drift; its
 * kick-off draws a baseline; and until one is accepted it is refused what it
 * gates.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-architect-"));
});

const db = { ...(await import("./store/bound/architect")), ...(await import("./store/bound/docs")), ...(await import("./store/bound/needs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { checkDue, kickOffArchitect, mainWhenFiled, redrawInForm, runArchitectCheck } = await import("./architect");
const { sweepArchitect } = await import("./architect-sweep");
const { architectTools } = await import("./tools/architect");
const { roleDocsTools } = await import("./tools/docs");
const { fileFirstDraft, redraftFirstOnTrust, settlePendingAmendment } = await import("./amendments");
const { ARCHITECTURE_REFERENCE_TITLE, ARCHITECTURE_TITLE } = await import("./domain/sessions");
const { architectureReference } = await import("./architecture-accepted");
const { roleReference } = await import("./role-reference");
const { BY_HUMAN } = await import("./domain/todos");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * Commits these files onto main in a bare repo with one `git fast-import`,
 * dated `at` (now by default), rather than an add, a commit and a rev-parse
 * in a checkout and a fetch into its mirror, since each spawn can stall
 * several-fold on a loaded check pod (AFK-5207). Answers the commit's sha.
 */
const commit = (bare: string, message: string, files: Record<string, string>, at = new Date()) => {
  const marks = path.join(bare, "fixture-marks");
  const from = existsSync(marks) ? "from refs/heads/main^0\n" : "";
  const blobs = Object.entries(files).map(([p, text]) => `M 100644 inline ${p}\ndata ${Buffer.byteLength(text)}\n${text}\n`);
  const when = `${Math.floor(at.getTime() / 1000)} +0000`;
  const stream = `commit refs/heads/main\nmark :1\ncommitter session <s@afk.invalid> ${when}\ndata ${Buffer.byteLength(message)}\n${message}\n${from}${blobs.join("")}\n`;
  execFileSync("git", ["fast-import", "--quiet", "--date-format=raw", `--export-marks=${marks}`], { cwd: bare, input: stream });
  return readFileSync(marks, "utf8").trim().split(" ")[1];
};

const VIEWS = [
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Container(web, "Server", "Node", "the app")',
  "```",
  "| Alias | Name | What it is | Edge | Evidence |",
  "|---|---|---|---|---|",
  "| web | Server | The app | — | `image:app/Dockerfile` |",
].join("\n");

/** A product with the architect on, one repo on afk's remote holding one Dockerfile, and a world that records wakes. */
async function aProduct(opts: { accepted?: boolean } = {}) {
  const p = await db.createProduct(`architect ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(repo.localPath, { recursive: true });
  const product = (await db.getProduct(p.id))!;
  // Main is written straight into the mirror on afk's remote, which is what the check reads; the checkout holds no git.
  const bare = bareRepoPath(product.slug, "app");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { cwd: tmpdir() });
  commit(bare, "First", { Dockerfile: "FROM node:22\n" });
  await prepareBare(bare, repo.localPath);
  await db.setProductRole(p.id, "architect", true);
  // A draft either way, the baseline's create card having been accepted or not.
  const doc = await db.createDoc({ productId: p.id, roleJob: "architect" }, ARCHITECTURE_TITLE, VIEWS);
  if (opts.accepted) await db.setDocAccepted(doc.id, true);
  const wakes: { key: string; label: string; task: string }[] = [];
  const world = {
    tell: async (_id: string, key: string, label: string, task: PlatformText) => {
      wakes.push({ key, label, task: String(task) });
      return "woke" as const;
    },
  };
  return { product: (await db.getProduct(p.id))!, repo, wakes, world };
}

describe("the weekly check", () => {
  it("stamps a check that finds the views true and wakes nobody", async () => {
    const { product, wakes, world } = await aProduct({ accepted: true });
    const result = await runArchitectCheck(product.id, new Date(), {}, world);
    expect(result).toMatchObject({ ran: true, told: false, drift: { gone: [], undrawn: [] } });
    expect(wakes).toEqual([]);
    const state = (await db.getArchitectState(product.id))!;
    expect(state.checkedAt).not.toBeNull();
    expect(state.drift).toBeNull();
    expect(checkDue(state, new Date())).toBe(false);
    expect(checkDue(state, new Date(Date.now() + 7 * 86_400_000))).toBe(true);
  });

  it("counts no line whose label breaks the rule on line labels as drift (AFK-7268)", async () => {
    const { product, wakes, world } = await aProduct({ accepted: true });
    const doc = (await db.signedDocFor(product.id, "architect"))!;
    const wordy = VIEWS.replace('  Container(web, "Server", "Node", "the app")', '  Container(web, "Server", "Node", "the app")\n  Rel(web, web, "retries every failed job 3 times over a window of 2h: AFK-12")');
    await db.updateDoc(doc.id, { content: wordy });
    await db.setDocAccepted(doc.id, true);
    const result = await runArchitectCheck(product.id, new Date(), {}, world);
    expect(result).toMatchObject({ ran: true, told: false, drift: { gone: [], undrawn: [] } });
    expect(wakes).toEqual([]);
    expect((await db.getArchitectState(product.id))!.drift).toBeNull();
  });

  it("finds an image added on main since the baseline and wakes the architect once for it", async () => {
    const { product, wakes, world } = await aProduct({ accepted: true });
    commit(bareRepoPath(product.slug, "app"), "Add api", { "api/Dockerfile": "FROM node:22\n" });
    const result = await runArchitectCheck(product.id, new Date(), { byHand: true }, world);
    expect(result).toMatchObject({ ran: true, told: true, how: "woke", drift: { gone: [], undrawn: ["image:app/api/Dockerfile"] } });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ key: "architect_drift", label: "Check now" });
    expect(wakes[0].task).toContain("`image:app/api/Dockerfile`");
    expect(wakes[0].task).toContain("file_trust");
    const again = await runArchitectCheck(product.id, new Date(), {}, world);
    expect(again).toMatchObject({ ran: true, told: false, why: "the architect was already told of this drift" });
    expect(wakes).toHaveLength(1);
  });

  it("counts a key the Architecture reference cites, in the weekly check and check_views alike (AFK-7225)", async () => {
    const { product, wakes, world } = await aProduct({ accepted: true });
    commit(bareRepoPath(product.slug, "app"), "Add api", { "api/Dockerfile": "FROM node:22\n", "docs/Dockerfile": "FROM nginx\n" });
    const session = await db.createSession("product", product.id, "Architect", "architect");
    const docs = roleDocsTools({ productId: product.id, roleJob: "architect" }, session.id);
    const create = docs.find((t) => t.name === "create_doc")!;
    await create.run({ title: ARCHITECTURE_REFERENCE_TITLE, content: "| Alias | Evidence |\n|---|---|\n| web | `image:app/api/Dockerfile` |\n\n## Counted, not drawn\n\n- `image:app/docs/Dockerfile`: a docs preview, not part of the shape" } as never);
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ ran: true, told: false, drift: { gone: [], undrawn: [] } });
    expect(wakes).toEqual([]);
    const checkViews = architectTools(product.id, session.id).find((t) => t.name === "check_views")!;
    expect(JSON.parse((await checkViews.run({} as never)) as string)).toMatchObject({ gone: [], undrawn: [] });
    // AFK-7407: the briefing names the doc_id the check counts, from one decider.
    const counted = (await architectureReference(product.id))!.id;
    expect(await roleReference(product.id, "architect")).toEqual({ title: ARCHITECTURE_REFERENCE_TITLE, id: counted });
    expect(await roleReference(product.id, "security_lead")).toBeNull();
  });

  it("is held back by an Architecture change waiting in the Inbox, and not by one whose trust todo was closed", async () => {
    const { product, wakes, world } = await aProduct({ accepted: true });
    const session = await db.createSession("product", product.id, "Architect", "architect");
    const fileTrust = architectTools(product.id, session.id).find((t) => t.name === "file_trust")!;
    const filed = JSON.parse((await fileTrust.run({ title: "Rename the server", body: "why", old_string: '"Server", "Node"', new_string: '"App server", "Node"' } as never)) as string);
    commit(bareRepoPath(product.slug, "app"), "Add api", { "api/Dockerfile": "FROM node:22\n" });
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ told: false, why: "an Architecture change already waits in the Inbox" });
    // The architect closed it, its drift gone: it waits on nobody, though its amendment is still unanswered.
    await db.setTodoState(BY_PLATFORM, (await db.getTodo(filed.ref))!.id, "closed", "wont_do");
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ told: true });
    expect(wakes).toHaveLength(1);
  });

  it("expects a key cited as planned while its todo is open, matches it once built, and finds it gone once the todo closes without it (AFK-2431)", async () => {
    const { product, wakes, world } = await aProduct({ accepted: true });
    const build = await db.createTodo(product.id, "Build the api", BY_HUMAN);
    const doc = (await db.signedDocFor(product.id, "architect"))!;
    const planned = `${VIEWS}\n| api | API | The api | \`planned: image:app/api/Dockerfile by ${build.ref}\` |`;
    await db.updateDoc(doc.id, { content: planned });
    await db.setDocAccepted(doc.id, true);
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ ran: true, told: false, drift: { gone: [], undrawn: [] } });
    const tools = architectTools(product.id, (await db.createSession("product", product.id, "Architect", "architect")).id);
    const checkViews = tools.find((t) => t.name === "check_views")!;
    expect(JSON.parse((await checkViews.run({} as never)) as string)).toMatchObject({ gone: [], undrawn: [], waiting: { "image:app/api/Dockerfile": build.ref } });
    // Closed with the key absent: the build went somewhere else, so the cite is gone.
    await db.setTodoState(BY_PLATFORM, build.id, "closed", "done");
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ told: true, drift: { gone: ["image:app/api/Dockerfile"], undrawn: [] } });
    expect(wakes).toHaveLength(1);
    // Built: the planned cite matches with no second card.
    commit(bareRepoPath(product.slug, "app"), "Add api", { "api/Dockerfile": "FROM node:22\n" });
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ told: false, drift: { gone: [], undrawn: [] } });
  });

  it("expects a key planned by a trust todo while a todo that needs it is open (AFK-2431)", async () => {
    const { product, world } = await aProduct({ accepted: true });
    const trust = await db.createTodo(product.id, "Draw the api", BY_HUMAN);
    const build = await db.createTodo(product.id, "Build the api", BY_HUMAN);
    await db.addTodoNeed(BY_PLATFORM, build.id, trust.id);
    const doc = (await db.signedDocFor(product.id, "architect"))!;
    await db.updateDoc(doc.id, { content: `${VIEWS}\n| api | API | The api | \`planned: image:app/api/Dockerfile by ${trust.ref}\` |` });
    await db.setDocAccepted(doc.id, true);
    // Accepted, so the trust todo closes; its build is still open.
    await db.setTodoState(BY_PLATFORM, trust.id, "closed", "done");
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ told: false, drift: { gone: [], undrawn: [] } });
    await db.setTodoState(BY_PLATFORM, build.id, "closed", "wont_do");
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ told: true, drift: { gone: ["image:app/api/Dockerfile"] } });
  });

  it("leaves the check due where nothing will say the drift", async () => {
    const { product, world } = await aProduct({ accepted: true });
    commit(bareRepoPath(product.slug, "app"), "Add api", { "api/Dockerfile": "FROM node:22\n" });
    const dropped = { tell: async () => "dropped" as const };
    expect(await runArchitectCheck(product.id, new Date(), {}, dropped)).toMatchObject({ told: false, why: "the architect couldn't be told" });
    expect(await db.getArchitectState(product.id)).toBeNull();
    expect((await runArchitectCheck(product.id, new Date(), {}, world)).ran).toBe(true);
  });

  it("doesn't run before a baseline is accepted, nor while the role is off, and the sweep passes such a product by", async () => {
    const { product, wakes, world } = await aProduct({ accepted: false });
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ ran: false, why: expect.stringMatching(/nothing accepted/) });
    // Kicked off already, as a switch-on does, so the sweep neither checks it nor kicks it off again (AFK-3331).
    await db.stampArchitectWake(product.id, "kickoff", new Date().toISOString());
    expect(await sweepArchitect(new Date(), world)).not.toContain(product.id);
    await db.setProductRole(product.id, "architect", false);
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ ran: false, why: "the architect is off on this product" });
    expect(wakes).toEqual([]);
  });

  it("tells the architect once to mark its edges where the accepted tables have no Edge column (AFK-3331)", async () => {
    const { product, wakes, world } = await aProduct({ accepted: true });
    const doc = (await db.signedDocFor(product.id, "architect"))!;
    await db.updateDoc(doc.id, { content: VIEWS.replace("| Edge ", "").replace("|---|---|---|---|---|", "|---|---|---|---|").replace("| — ", "") });
    await db.setDocAccepted(doc.id, true);
    const result = await runArchitectCheck(product.id, new Date(), {}, world);
    expect(result).toMatchObject({ ran: true, told: true, drift: { gone: [], undrawn: [], unmarked: true } });
    expect(wakes[0].task).toContain("No edges are marked");
    expect(wakes[0].task).toContain("tests:");
    expect(await runArchitectCheck(product.id, new Date(), {}, world)).toMatchObject({ told: false, why: "the architect was already told of this drift" });
    const checkViews = architectTools(product.id, (await db.createSession("product", product.id, "Architect", "architect")).id).find((t) => t.name === "check_views")!;
    expect(JSON.parse((await checkViews.run({} as never)) as string)).toMatchObject({ unmarked: true, edges: 0 });
  });

  it("check_views counts the marked edges and names what an edge lacks (AFK-3331)", async () => {
    const { product } = await aProduct({ accepted: true });
    const checkViews = architectTools(product.id, (await db.createSession("product", product.id, "Architect", "architect")).id).find((t) => t.name === "check_views")!;
    const draft = VIEWS.replace("| web | Server | The app | — |", "| web | Server | The app | time; seam: Store |");
    const read = JSON.parse((await checkViews.run({ content: draft } as never)) as string);
    expect(read).toMatchObject({ edges: 1, incompleteEdges: { web: ["tests"] } });
    expect(read.unmarked).toBeUndefined();
  });

  it("sweeps a product whose check is due", async () => {
    const { product, world } = await aProduct({ accepted: true });
    expect(await sweepArchitect(new Date(), world)).toContain(product.id);
    expect(await sweepArchitect(new Date(), world)).not.toContain(product.id);
  });
});

describe("the sweep's kick-off (AFK-3331)", () => {
  it("kicks off an architect never kicked off once its role's enabled_at has passed, and only once", async () => {
    const { product, world } = await aProduct({ accepted: false });
    const told: string[] = [];
    const watching = { tell: async (id: string, key: string, label: string, task: PlatformText) => (id === product.id && told.push(key), world.tell(id, key, label, task)) };
    // Dated ahead, as the migration dates each product's.
    await db.setProductRole(product.id, "architect", false);
    await db.setProductRole(product.id, "architect", true);
    const enabled = Date.parse((await db.roleEnabledAt(product.id, "architect"))!);
    await sweepArchitect(new Date(enabled - 60_000), watching);
    expect(told).toEqual([]);
    await sweepArchitect(new Date(enabled + 60_000), watching);
    expect(told).toEqual(["architect_kickoff"]);
    expect((await db.getArchitectState(product.id))!.kickedOffAt).not.toBeNull();
    await sweepArchitect(new Date(enabled + 120_000), watching);
    expect(told).toEqual(["architect_kickoff"]);
  });
});

describe("the form every architect draws in (AFK-5354)", () => {
  it("is said in the briefing, the kick-off and the drift task, with no edge mark in a diagram and no number", async () => {
    const { ROLE_COPY } = await import("./role-copy");
    const { ARCHITECT_KICKOFF_TASK, architectDriftTask } = await import("./wakes");
    const brief = ROLE_COPY.architect.docShape!;
    const drift = String(architectDriftTask({ gone: ["image:app/Dockerfile"], undrawn: ["image:app/api/Dockerfile"], unmarked: true }));
    const kickoff = String(ARCHITECT_KICKOFF_TASK);
    expect(brief).toContain("Draw an element or a line only where a reader needs it to understand the shape.");
    expect(brief).toContain("as evidence on an element already drawn, or under **Counted, not drawn**");
    expect(brief).toContain("a few plain words on what it is: no edge mark, kind, seam, version pin, count, account or tenant id, hostname, or person's name or address");
    // AFK-7268's sentence naming the gate, as it wrote it.
    expect(brief).toContain("A line's label is a short phrase naming what crosses, and a write that adds or changes a long label, or one with a colon, a semicolon, a ref, a hostname, a selector or a digit, is refused: the detail goes in the element's row.");
    expect(brief).toContain("once, in the Context or Containers table that draws it, and no diagram marks it; for any other element, and throughout the Deployment table, the cell reads —.");
    expect(brief).toContain("which opens with this rule in a line and groups its keys by why, a short paragraph a group, never one a key");
    expect(brief).toContain("This form governs every Architecture change you draft, whatever wakes you: the kick-off, the weekly check, a question from a Do or an exploration, or a redirect.");
    for (const text of [brief, kickoff, drift]) {
      expect(text).not.toContain("Edge (");
      expect(text).not.toMatch(/\b(eight|8) words\b/);
    }
    expect(kickoff).toContain("once, in the Context or Containers table that draws it");
    expect(kickoff).toContain("The Deployment table's Edge cells read —, and no diagram carries an edge mark, kind or seam.");
    expect(drift).toContain("once, in the Context or Containers table that draws it. No diagram carries an edge mark, kind or seam.");
    expect(drift).toContain("in every row of the Deployment table");
    expect(drift).toContain("unless it adds an element or a line a reader needs; a gone key comes out of whichever document cites it");
    expect(drift).toContain("nothing else is redrawn");
    expect(drift).toContain("draft one amendment with file_trust for all of it");
  });
});

describe("the redraw in the form (AFK-5354)", () => {
  /** A form that changed an hour from now, so a draft filed now predates it. */
  const later = () => new Date(Date.now() + 3_600_000).toISOString();

  it("tells an architect once to redraw its unanswered first draft filed before the form changed, whether or not it redrew", async () => {
    const { product, wakes, world } = await aProduct({ accepted: false });
    const { trust } = await fileFirstDraft({ productId: product.id, document: "architect", sessionId: null, content: VIEWS });
    const form = later();
    // The sweep runs after the form changed.
    const after = new Date(Date.parse(form) + 60_000);
    expect(await redrawInForm(product.id, after, world, form)).toBe("woke");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ key: "architect_redraw" });
    expect(wakes[0].task).toContain(trust.ref);
    expect(wakes[0].task).toContain("draft_amendment");
    expect((await db.getArchitectState(product.id))!.redrawToldAt).not.toBeNull();
    // The next tick, the draft left as it was: told once already.
    expect(await redrawInForm(product.id, after, world, form)).toBeNull();
    // The draft redrawn: the new one is told nothing either.
    await redraftFirstOnTrust(product.id, trust, null, VIEWS.replace("the app", "the web app"), "architect");
    expect(await redrawInForm(product.id, after, world, form)).toBeNull();
    expect(wakes).toHaveLength(1);
  });

  it("tells nothing of a first draft filed after the form changed", async () => {
    const { product, wakes, world } = await aProduct({ accepted: false });
    await fileFirstDraft({ productId: product.id, document: "architect", sessionId: null, content: VIEWS });
    expect(await redrawInForm(product.id, new Date(), world, "2026-01-01T00:00:00.000Z")).toBeNull();
    expect(wakes).toEqual([]);
  });

  it("leaves a first draft a person has answered alone", async () => {
    const { product, wakes, world } = await aProduct({ accepted: false });
    const { amendment } = await fileFirstDraft({ productId: product.id, document: "architect", sessionId: null, content: VIEWS });
    await settlePendingAmendment(amendment.id, "rejected", "draw the cell too", null);
    expect(await redrawInForm(product.id, new Date(Date.now() + 7_200_000), world, later())).toBeNull();
    expect(wakes).toEqual([]);
  });

  it("tells an architect once a version to take the edge marks out of its accepted diagrams, and nothing where none are", async () => {
    const { product, wakes, world } = await aProduct({ accepted: true });
    // An Edge column and its cells mark no diagram.
    expect(await redrawInForm(product.id, new Date(), world)).toBeNull();
    const doc = (await db.signedDocFor(product.id, "architect"))!;
    const marked = VIEWS.replace('"the app")', '"Edge (time): the app")');
    await db.updateDoc(doc.id, { content: marked });
    await db.setDocAccepted(doc.id, true);
    expect(await redrawInForm(product.id, new Date(), world)).toBe("woke");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ key: "architect_redraw" });
    expect(wakes[0].task).toContain("file_trust");
    expect(await redrawInForm(product.id, new Date(), world)).toBeNull();
    // A later Accept, the marks still there: told again, once.
    await new Promise((r) => setTimeout(r, 10));
    await db.setDocAccepted(doc.id, false);
    await db.setDocAccepted(doc.id, true);
    expect(await redrawInForm(product.id, new Date(), world)).toBe("woke");
    expect(await redrawInForm(product.id, new Date(), world)).toBeNull();
    expect(wakes).toHaveLength(2);
  });

  it("is said by the sweep", async () => {
    const { product, wakes, world } = await aProduct({ accepted: true });
    const doc = (await db.signedDocFor(product.id, "architect"))!;
    await db.updateDoc(doc.id, { content: VIEWS.replace("```\n|", '  Rel(web, web, "Edge (flakiness): retries")\n```\n|') });
    await db.setDocAccepted(doc.id, true);
    await sweepArchitect(new Date(), world);
    await sweepArchitect(new Date(), world);
    expect(wakes.filter((w) => w.key === "architect_redraw")).toHaveLength(1);
  });
});

describe("main when a first drawing was filed (AFK-3549)", () => {
  it("reads each repo's main as it stood then, and keeps it by the draft", async () => {
    const { product } = await aProduct();
    const bare = bareRepoPath(product.slug, "app");
    const first = git(bare, "rev-parse", "main");
    // A commit main takes later, dated after the filing.
    commit(bare, "Later", { Dockerfile: "FROM node:24\n" }, new Date("2099-01-01T00:00:00Z"));
    const at = new Date().toISOString();
    expect(await mainWhenFiled(product, "draft-1", at)).toEqual([{ repo: "app", commit: first.slice(0, 7) }]);
    // Before anything was on main, git has no answer, and the repo is left out.
    expect(await mainWhenFiled(product, "draft-2", "2000-01-01T00:00:00Z")).toEqual([]);
  });
});

describe("the kick-off", () => {
  it("wakes the architect to draw a baseline while none is accepted, and not once one is", async () => {
    const none = await aProduct({ accepted: false });
    expect(await kickOffArchitect(none.product.id, new Date(), none.world)).toBe("woke");
    expect(none.wakes[0]).toMatchObject({ key: "architect_kickoff", label: "Drawing the product as it stands" });
    expect(none.wakes[0].task).toContain("read_shape");
    expect((await db.getArchitectState(none.product.id))!.kickedOffAt).not.toBeNull();
    const signed = await aProduct({ accepted: true });
    expect(await kickOffArchitect(signed.product.id, new Date(), signed.world)).toBeNull();
    expect(signed.wakes).toEqual([]);
  });

  /* AFK-2659: on a product afk doesn't manage, the kick-off names the one act before the Accept. */
  it("tells an unmanaged product's architect to file a broken relationship before its drawing is accepted", async () => {
    const { ARCHITECT_KICKOFF_TASK, ARCHITECT_KICKOFF_UNMANAGED_TASK } = await import("./wakes");
    const made = await db.createProduct(`unmanaged architect ${Math.random().toString(36).slice(2)}`, { managed: false });
    const wakes: string[] = [];
    const world = { tell: async (_id: string, _key: string, _label: string, task: PlatformText) => (wakes.push(String(task)), "woke" as const) };
    expect(await kickOffArchitect(made.id, new Date(), world)).toBe("woke");
    expect(wakes).toEqual([String(ARCHITECT_KICKOFF_UNMANAGED_TASK)]);
    expect(wakes[0]).toContain(String(ARCHITECT_KICKOFF_TASK));
    expect(wakes[0]).toContain("file the break in the team's tracker with add_todo as soon as you find it");
  });

  /* AFK-3547: switched on again while its first drawing waits, or after a decline that waits on a person, it draws nothing new. */
  it("isn't sent while a first drawing waits on an open trust todo", async () => {
    const { product, wakes, world } = await aProduct({ accepted: false });
    const { amendment } = await fileFirstDraft({ productId: product.id, document: "architect", sessionId: null, content: VIEWS });
    expect(await kickOffArchitect(product.id, new Date(), world)).toBeNull();
    await settlePendingAmendment(amendment.id, "rejected", "draw the cell too", null);
    expect(await kickOffArchitect(product.id, new Date(), world)).toBeNull();
    expect(wakes).toEqual([]);
  });
});

describe("what the architect is refused until its baseline is accepted", () => {
  it("refuses file_trust and edits to the product's tree, and lets both through once accepted", async () => {
    const { product } = await aProduct({ accepted: false });
    const session = await db.createSession("product", product.id, "Architect", "architect");
    const tree = await db.createDoc({ productId: product.id }, "How the pieces fit", "It runs one server.");
    const docs = roleDocsTools({ productId: product.id, roleJob: "architect" }, session.id);
    const edit = docs.find((t) => t.name === "edit_doc")!;
    const create = docs.find((t) => t.name === "create_doc")!;
    const fileTrust = architectTools(product.id, session.id).find((t) => t.name === "file_trust")!;
    await expect(edit.run({ doc_id: tree.id, old_string: "one server", new_string: "two servers" } as never)).rejects.toThrow(/not accepted yet/);
    await expect(create.run({ title: "Notes", content: "x", product_id: product.id } as never)).rejects.toThrow(/not accepted yet/);
    await expect(fileTrust.run({ title: "x", body: "y", old_string: "Server", new_string: "Server 2" } as never)).rejects.toThrow(/not accepted/);

    const architecture = (await db.signedDocFor(product.id, "architect"))!;
    await db.setDocAccepted(architecture.id, true);
    await edit.run({ doc_id: tree.id, old_string: "one server", new_string: "two servers" } as never);
    expect((await db.getDoc(tree.id))!.content).toBe("It runs two servers.");
    const filed = JSON.parse((await fileTrust.run({ title: "Rename the server", body: "why", old_string: '"Server", "Node"', new_string: '"App server", "Node"' } as never)) as string);
    expect(filed.ref).toBeTruthy();
  });

  it("finds the signed document by its role, never a tree document of the same title", async () => {
    const { product } = await aProduct({ accepted: false });
    await db.createDoc({ productId: product.id }, ARCHITECTURE_TITLE, "The product's own narrative.");
    const signed = (await db.signedDocFor(product.id, "architect"))!;
    expect((await db.getDoc(signed.id))!.content).toBe(VIEWS);
  });

  it("check_views reads a draft before it is written", async () => {
    const { product } = await aProduct({ accepted: false });
    const session = await db.createSession("product", product.id, "Architect", "architect");
    const check = architectTools(product.id, session.id).find((t) => t.name === "check_views")!;
    const out = JSON.parse((await check.run({ content: "C4Container\n" } as never)) as string);
    expect(out.undrawn).toEqual(["image:app/Dockerfile"]);
    expect(out.views).toEqual({ context: null, containers: null, deployment: null });
    const whole = JSON.parse((await check.run({} as never)) as string);
    expect(whole).toMatchObject({ undrawn: [], gone: [], views: { containers: { elements: 1, relationships: 0 } } });
  });
});
