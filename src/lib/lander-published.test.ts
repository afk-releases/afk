/**
 * What a landing publishes beyond main (AFK-648): a public repo's guards on
 * what it adds and on its messages, docs/store and an installation's
 * documents kept in step with the store, the stamp on afk-cell's chart, and
 * integration's deploy and the docs export after the push.
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as storeAlertPoll from "./store/bound/alert-poll";
import * as storeClients from "./store/bound/clients";
import * as storeDocs from "./store/bound/docs";
import * as storeLandings from "./store/bound/landings";
import * as storePeople from "./store/bound/people";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeSettings from "./store/bound/settings";
import * as storeTodoWrites from "./store/bound/todo-writes";
import { bareRepoPath, prepareBare } from "./git-remote";
import { holdLanding, LAND_HOLD_MS, requestLanding } from "./lander";
import { calledByCommand, commandHold, viaCommand } from "./call-via";
import { answerCommand, toolSet } from "./mcp-rpc";
import { landTools } from "./tools/land";
import { withCheckout } from "./checkout-lock";
import { PUBLICATION_READING_FOUND } from "./public-guard";
import { DOCS_EXPORT_GRACE_MS } from "./docs-export-alert";
import { fakePlace, checksAt, OWN_CHECKS, landingReport, git, commit, world, cellChecks, push, verifyRound, land, viaApp } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
const { sandbox } = await vi.hoisted(async () => await import("./lander-stand-ins"));


// Each case runs real git, dozens of processes, so a starved host takes it
// past the suite's 15 s (AFK-2468). In a cell pod at 2 CPUs beside eight busy
// loops, one run at 15 s timed out five cases at 15.07 to 15.16 s; two runs at
// 60 s passed whole, with 5 and 14 cases past 15 s, the slowest at 34 and 51 s.
vi.setConfig({ testTimeout: 60_000 });

// The stand-ins, lander-stand-ins.ts says what each is for. Every
// lander-*.test.ts file opens with the same seven, so each of its cases runs
// over the stand-ins it always had. vitest takes a vi.mock in any module, so a
// shared module imported first could hold them, as cells/sessions.fixture.ts
// holds its file's (AFK-9566).
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

describe("a change to what afk-cell ships (AFK-2563)", () => {
  const CHART = "deploy/cell/chart/Chart.yaml";
  const REAL = readFileSync(path.join(process.cwd(), CHART), "utf8");

  it("lands from two branches with neither touching a version line, and each landing's chart is stamped a newer version", async () => {
    const { compareVersions, stampedVersion } = await import("./cells/chart-version");
    const w = await world({ [CHART]: REAL, "cell-agent/templates.mts": "a\nb\nc\n", "cell-agent/agent.mts": "x\n" });
    const at = async () => (await stampedVersion(w.repo.localPath, "HEAD")).version;
    const before = await at();
    const base = git(w.repo.localPath, "rev-parse", "HEAD");
    const other = path.join(sandbox.home, `work2-${w.product.slug}`);
    execFileSync("git", ["clone", "-q", w.bare, other], { cwd: tmpdir() });
    commit(w.work, "cell-agent/templates.mts", "a\nb\nmine\n", "Change what the cell runs");
    push(w.bare, w.work, "AFK-70", "chart");
    commit(other, "cell-agent/agent.mts", "theirs\n", "Change the agent too");
    push(w.bare, other, "AFK-71", "chart");

    expect((await land(w.product.id, "AFK-70", "chart")).state).toBe("landed");
    const first = await at();
    expect((await land(w.product.id, "AFK-71", "chart")).state).toBe("landed");
    const second = await at();
    expect(git(w.repo.localPath, "diff", "--name-only", base, "HEAD").split("\n").sort()).toEqual(["cell-agent/agent.mts", "cell-agent/templates.mts"]);
    expect(compareVersions(first, before)).toBeGreaterThan(0);
    expect(compareVersions(second, first)).toBeGreaterThan(0);
  });
});

describe("docs/store kept in step with the store (AFK-1463)", () => {
  /** A world whose main carries a stale docs/store/, and a document in its store. */
  async function docsWorld(opts: { public?: boolean; body?: string; during?: NonNullable<Parameters<typeof fakePlace>[0]>["during"] } = {}) {
    const place = fakePlace({ during: opts.during });
    const w = await world(
      {
        ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n",
        "docs/store/README.md": "<!-- Generated by scripts/export-docs.mjs. Do not edit. -->\nstale\n",
      },
      place,
    );
    if (opts.public) await storeProducts.updateProductRepo(w.product.id, "app", { public: true });
    await storeDocs.createDoc({ productId: w.product.id }, "0001 Use the store", opts.body ?? "The store is canonical.", "adr");
    const product = (await storeProducts.getProduct(w.product.id))!;
    return { ...w, product, repo: product.repos[0], place };
  }

  it("lands the store's export as afk's own landing, under docs/store/ only, with no checks, and is then in step", async () => {
    const { syncDocsStore } = await import("./lander");
    const w = await docsWorld();
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    const sync = await syncDocsStore(w.product, w.repo);
    expect(sync.state).toBe("landing");
    const done = (await holdLanding((sync as { landing: { id: string } }).landing.id, 60_000))!;
    expect(done.state).toBe("landed");
    expect(git(w.repo.localPath, "diff", "--name-only", before, "HEAD").split("\n").sort()).toEqual(["docs/store/README.md", "docs/store/adr/0001-use-the-store.md"]);
    expect(readFileSync(path.join(w.repo.localPath, "docs/store/adr/0001-use-the-store.md"), "utf8")).toContain("The store is canonical.");
    expect(git(w.repo.localPath, "log", "-1", "--format=%an | %s")).toBe("afk (afk-docs) | docs/store re-exported from the store");
    expect(git(w.repo.localPath, "cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
    expect(w.place.asked.filter((c) => !OWN_CHECKS.includes(c))).toEqual([]);
    expect(git(w.bare, "for-each-ref", "refs/heads/s/")).toBe("");
    expect(await syncDocsStore(w.product, w.repo)).toEqual({ state: "in step" });

    // A document changed in the store reaches main at the next sweep.
    const [doc] = await storeDocs.listDocsFor({ productId: w.product.id });
    await storeDocs.updateDoc(doc.id, { content: "The store is canonical, and docs/store follows it." });
    const again = await syncDocsStore(w.product, w.repo);
    expect((await holdLanding((again as { landing: { id: string } }).landing.id, 60_000))!.state).toBe("landed");
    expect(readFileSync(path.join(w.repo.localPath, "docs/store/adr/0001-use-the-store.md"), "utf8")).toContain("docs/store follows it");
  });

  it("leaves a repo whose main carries no docs/store/ alone", async () => {
    const { syncDocsStore } = await import("./lander");
    const w = await world();
    await storeDocs.createDoc({ productId: w.product.id }, "0001 Use the store", "The store is canonical.", "adr");
    expect(await syncDocsStore(w.product, w.repo)).toEqual({ state: "off", why: "main carries no docs/store/" });
  });

  it("leaves docs/store/ as it is where the store holds no documents, or only ones the export leaves out (AFK-1715)", async () => {
    const { syncDocsStore } = await import("./lander");
    const w = await docsWorld();
    for (const doc of await storeDocs.listDocsFor({ productId: w.product.id })) await storeDocs.deleteDoc(doc.id);
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    expect(await syncDocsStore(w.product, w.repo)).toEqual({ state: "off", why: "the store holds no documents" });

    await storeDocs.createDoc({ productId: w.product.id }, "Ops policy", "Not afk's to publish.", "ops");
    expect(await syncDocsStore(w.product, w.repo)).toEqual({ state: "off", why: "the store holds no documents" });
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(path.join(w.repo.localPath, "docs/store/README.md"), "utf8")).toContain("stale");
    expect(git(w.bare, "for-each-ref", "refs/heads/s/")).toBe("");
  });

  it("doesn't run while the kill switch is thrown", async () => {
    const { syncDocsStore } = await import("./lander");
    const { recordKillSwitch } = await import("./kill-switch");
    const w = await docsWorld();
    await recordKillSwitch({ act: "engage", person: null, personName: "ops on call", why: "a drill" });
    onTestFinished(async () => void (await recordKillSwitch({ act: "release", person: null, personName: "ops on call", why: "drill over" })));
    expect(await syncDocsStore(w.product, w.repo)).toEqual({ state: "off", why: "the kill switch is thrown" });
  });

  it("stages an export whose push met a server error again at the next sweep, with the store unchanged (AFK-4946)", async () => {
    const { syncDocsStore, docsRefusedKey, pushFaultRetry } = await import("./lander");
    const was = { delays: pushFaultRetry.delaysMs, forMs: process.env.AFK_LANDER_REQUEUE_FOR_MS };
    pushFaultRetry.delaysMs = [0, 0, 0];
    // Back at its first end, as one is at the 2 h bound.
    process.env.AFK_LANDER_REQUEUE_FOR_MS = "0";
    onTestFinished(() => {
      pushFaultRetry.delaysMs = was.delays;
      if (was.forMs === undefined) delete process.env.AFK_LANDER_REQUEUE_FOR_MS;
      else process.env.AFK_LANDER_REQUEUE_FOR_MS = was.forMs;
    });
    const w = await docsWorld();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    const fault = "GitHub answered the push of acme/x main → 0000000 with a server error: !\trefs/heads/main:refs/heads/main\t[remote rejected] (Internal Server Error)";
    viaApp(w, { faults: [fault, fault, fault, fault] });
    const sync = await syncDocsStore(w.product, w.repo);
    const done = (await holdLanding((sync as { landing: { id: string } }).landing.id, 60_000))!;
    expect(done.state).toBe("failed");
    expect(done.result?.infrastructure).toBe("push");
    await vi.waitFor(() => expect(git(w.bare, "for-each-ref", "refs/heads/s/")).toBe(""));
    expect(await storeSettings.getSetting(docsRefusedKey(w.product.id, "app"))).toBeFalsy();
    const again = await syncDocsStore(w.product, w.repo);
    expect(again.state).toBe("landing");
    expect((await holdLanding((again as { landing: { id: string } }).landing.id, 60_000))!.state).toBe("landed");
    expect(readFileSync(path.join(w.repo.localPath, "docs/store/adr/0001-use-the-store.md"), "utf8")).toContain("The store is canonical.");
  });

  it("remembers an export a public repo's guard refused, and doesn't try it again until the store changes", async () => {
    const { syncDocsStore, docsRefusedKey } = await import("./lander");
    const tag = Math.random().toString(36).slice(2, 7);
    const globex = await storeClients.createClient(`Globex ${tag}`);
    await storeProducts.createProduct(`Hydra Portal ${tag}`, { clientId: globex.id });
    const w = await docsWorld({ public: true, body: `As hydra-portal-${tag}'s deck showed.` });
    const sync = await syncDocsStore(w.product, w.repo);
    const done = (await holdLanding((sync as { landing: { id: string } }).landing.id, 60_000))!;
    expect(done.state).toBe("failed");
    await vi.waitFor(async () => expect(await storeSettings.getSetting(docsRefusedKey(w.product.id, "app"))).toBeTruthy());
    // Its branch goes after the refusal is remembered, in the same background step, so wait for that too.
    await vi.waitFor(() => expect(git(w.bare, "for-each-ref", "refs/heads/s/")).toBe(""));
    expect((await syncDocsStore(w.product, w.repo)).state).toBe("refused before");

    // Said where the ops manager's alert poll reads it, not only on the console (AFK-1728).
    const { docsExportReadings } = await import("./docs-export-alert");
    const source = (await storeAlertPoll.listAlertSources(w.product.id)).find((s) => s.kind === "docs_export");
    expect(source).toBeDefined();
    // Good while the next export may yet clear it (AFK-9408), bad once that has passed.
    expect((await docsExportReadings(w.product.id, new Date()))[0]).toMatchObject({ groupKey: "docs_export:app", bad: false });
    const [bad] = await docsExportReadings(w.product.id, pastGrace());
    expect(bad).toMatchObject({ groupKey: "docs_export:app", bad: true });
    expect(JSON.stringify(bad.details)).toContain("docs/store/adr/0001-use-the-store.md");
    expect(JSON.stringify(bad.details)).not.toContain(tag);

    // Reworded in the store, the next export lands and the group reads good.
    const [doc] = await storeDocs.listDocsFor({ productId: w.product.id });
    await storeDocs.updateDoc(doc.id, { content: "As the deck showed." });
    const again = await syncDocsStore(w.product, w.repo);
    expect((await holdLanding((again as { landing: { id: string } }).landing.id, 60_000))!.state).toBe("landed");
    expect((await docsExportReadings(w.product.id, pastGrace()))[0]).toMatchObject({ groupKey: "docs_export:app", bad: false });

    // Refused again after that landing, its streak starts afresh (AFK-9408).
    const first = done.endedAt!;
    await storeDocs.updateDoc(doc.id, { content: `As hydra-portal-${tag}'s deck showed, again.` });
    const third = await syncDocsStore(w.product, w.repo);
    const refusedAgain = (await holdLanding((third as { landing: { id: string } }).landing.id, 60_000))!;
    expect(refusedAgain.state).toBe("failed");
    await vi.waitFor(async () => expect((await refusalOf(w))?.landing).toBe(refusedAgain.id));
    expect((await refusalOf(w))!.since).not.toBe(first);
    expect(Date.parse((await refusalOf(w))!.since!)).toBeGreaterThan(Date.parse(first));
  });

  /** A landing of a change to `file` on the world's repo, confirmed and left to run. */
  async function startLanding(w: { product: { id: string }; bare: string; work: string }, ref: string, file: string, text: string) {
    commit(w.work, file, text, `Change ${file}`);
    push(w.bare, w.work, ref, "work");
    const role = await storeSessions.createSession("product", w.product.id, "Role");
    const req = { productId: w.product.id, repoName: "app", sessionId: role.id, ref, todoRef: ref, branch: "work" };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: "land work", paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    return second.landing;
  }

  /** A public world whose store names another client, and whose first landing's check holds the queue until `release`. */
  async function refusedWorld() {
    const tag = Math.random().toString(36).slice(2, 7);
    const globex = await storeClients.createClient(`Globex ${tag}`);
    await storeProducts.createProduct(`Hydra Portal ${tag}`, { clientId: globex.id });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const checking = new Promise<void>((r) => (entered = r));
    const w = await docsWorld({
      public: true,
      body: `As hydra-portal-${tag}'s deck showed.`,
      during: async () => {
        entered();
        await gate;
      },
    });
    onTestFinished(() => release());
    return { ...w, tag, release, checking };
  }

  /** A landing of `ref`'s held on its check until the returned release, so what is asked for next waits behind it. */
  async function holdQueue(w: Parameters<typeof startLanding>[0], ref: string, file = `${ref}.txt`, text = "ahead\n") {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    onTestFinished(() => release());
    let entered!: () => void;
    const checking = new Promise<void>((r) => (entered = r));
    checksAt(w.product.id, fakePlace({ during: async () => (entered(), await gate) }));
    const ahead = await startLanding(w, ref, file, text);
    await checking;
    return { release, ahead };
  }

  const docsBranch = (w: { bare: string }) => git(w.bare, "for-each-ref", "--format=%(refname)", "refs/heads/s/afk-docs/");
  const refusalOf = async (w: { product: { id: string } }) => {
    const { docsRefusedKey } = await import("./lander");
    const { readDocsRefusal } = await import("./docs-export");
    return readDocsRefusal(await storeSettings.getSetting(docsRefusedKey(w.product.id, "app")));
  };

  /** A reading's time once a refusal's grace has passed (AFK-9408). */
  const pastGrace = () => new Date(Date.now() + DOCS_EXPORT_GRACE_MS);

  /** Long enough for a hold to reach its wait, or, woken past its hour, to act on its landing, as 2 Nov's shape did within it. */
  const POLLED_MS = 500;

  it("remembers a refusal however long its export waited in the queue, keeping its branch until it ends (AFK-4469)", async () => {
    const { syncDocsStore } = await import("./lander");
    const w = await refusedWorld();
    const ahead = await startLanding(w, "AFK-60", "a.txt", "ahead\n");
    await w.checking;
    const sync = await syncDocsStore(w.product, w.repo);
    const id = (sync as { landing: { id: string } }).landing.id;
    // 2 Nov's shape: still queued an hour and more after it was staged.
    vi.setSystemTime(Date.now() + 61 * 60_000);
    onTestFinished(() => void vi.useRealTimers());
    // What holdLanding's 5 s poll (lander.ts:1083) would do once the hour had passed, rather than
    // wait 6 s for it: let a hold still reading reach its wait, then wake it, as settled() does.
    await new Promise((r) => setTimeout(r, POLLED_MS));
    const lander = (globalThis as { __afkLander?: { waiters: Map<string, Set<() => void>> } }).__afkLander!;
    for (const wake of lander.waiters.get(id) ?? []) wake();
    lander.waiters.delete(id);
    await new Promise((r) => setTimeout(r, POLLED_MS));
    expect((await storeLandings.getLanding(id))?.state).toBe("queued");
    expect(docsBranch(w)).not.toBe("");
    expect(await refusalOf(w)).toBeNull();

    w.release();
    expect((await holdLanding(ahead.id, 60_000))?.state).toBe("landed");
    const done = (await holdLanding(id, 60_000))!;
    expect(done.state).toBe("failed");
    expect(await refusalOf(w)).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), landing: id, since: (await storeLandings.getLanding(id))!.endedAt });
    expect((await storeAlertPoll.listAlertSources(w.product.id)).some((s) => s.kind === "docs_export")).toBe(true);
    expect(docsBranch(w)).toBe("");
    // The same export isn't staged again at the next sweep.
    expect((await syncDocsStore(w.product, w.repo)).state).toBe("refused before");
  });

  it("reads the refusal's time and findings while a newer export waits behind a landing (AFK-4469)", async () => {
    const { syncDocsStore } = await import("./lander");
    const { docsExportReadings } = await import("./docs-export-alert");
    const w = await refusedWorld();
    w.release();
    const refused = (await holdLanding(((await syncDocsStore(w.product, w.repo)) as { landing: { id: string } }).landing.id, 60_000))!;
    expect(refused.state).toBe("failed");
    // The store changes, still naming the client, and its export waits behind a landing held on its check.
    const { release: hold, ahead } = await holdQueue(w, "AFK-61");
    const [doc] = await storeDocs.listDocsFor({ productId: w.product.id });
    await storeDocs.updateDoc(doc.id, { content: `As hydra-portal-${w.tag}'s deck showed, again.` });
    const newer = (await syncDocsStore(w.product, w.repo)) as { state: string; landing: { id: string; createdAt: string } };
    expect(newer.state).toBe("landing");

    const [bad] = await docsExportReadings(w.product.id, pastGrace());
    const at = (iso: string) => new Date(iso).toISOString().slice(11, 16);
    expect(bad).toMatchObject({ bad: true, label: `app's docs/store export refused at ${at(refused.endedAt!)} UTC; a newer export has waited since ${at(newer.landing.createdAt)} UTC` });
    expect(bad.details).toMatchObject({ refusedAt: refused.endedAt, landing: refused.id, waiting: newer.landing.id });
    expect(JSON.stringify(bad.details)).toContain("docs/store/adr/0001-use-the-store.md");
    expect(JSON.stringify(bad.details)).not.toContain(w.tag);
    hold();
    await holdLanding(ahead.id, 60_000);
    expect((await holdLanding(newer.landing.id, 60_000))!.state).toBe("failed");
    // The second refusal in a row keeps the first one's start (AFK-9408).
    expect(await refusalOf(w)).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), landing: newer.landing.id, since: refused.endedAt });
  });

  it("remembers a refusal its landing ends with after a restart, in a server that never staged it (AFK-4469)", async () => {
    const { syncDocsStore, takeOverLandings } = await import("./lander");
    const tag = Math.random().toString(36).slice(2, 7);
    const globex = await storeClients.createClient(`Globex ${tag}`);
    await storeProducts.createProduct(`Hydra Portal ${tag}`, { clientId: globex.id });
    const w = await docsWorld({ public: true, body: `As hydra-portal-${tag}'s deck showed.` });
    // The server that stages it holds its queue on a check it never finishes: the restart ends it.
    let entered!: () => void;
    const checking = new Promise<void>((r) => (entered = r));
    checksAt(w.product.id, fakePlace({ during: () => (entered(), new Promise<never>(() => {})) }));
    const ahead = await startLanding(w, "AFK-63", "c.txt", "ahead\n");
    await checking;
    const id = ((await syncDocsStore(w.product, w.repo)) as { landing: { id: string } }).landing.id;
    expect((await storeLandings.getLanding(id))?.state).toBe("queued");

    // The restart: the lander's memory goes with its server, and the next one takes over from the store.
    const memory = (globalThis as { __afkLander?: Record<string, unknown> }).__afkLander!;
    for (const kept of Object.values(memory)) if (kept instanceof Map || kept instanceof Set) kept.clear();
    checksAt(w.product.id, fakePlace());
    await takeOverLandings();
    expect((await holdLanding(ahead.id, 60_000))?.state).toBe("landed");
    expect((await holdLanding(id, 60_000))?.state).toBe("failed");
    expect(await refusalOf(w)).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), landing: id, since: (await storeLandings.getLanding(id))!.endedAt });
    expect((await storeAlertPoll.listAlertSources(w.product.id)).some((s) => s.kind === "docs_export")).toBe(true);
    expect(docsBranch(w)).toBe("");
    expect((await syncDocsStore(w.product, w.repo)).state).toBe("refused before");
  });

  it("leaves a refusal as it was where an export conflicts, and its branch goes (AFK-4469)", async () => {
    const { syncDocsStore, docsRefusedKey } = await import("./lander");
    const w = await docsWorld();
    const before = JSON.stringify({ hash: "0".repeat(64), landing: null });
    await storeSettings.setSetting(docsRefusedKey(w.product.id, "app"), before);
    // A landing ahead of it rewrites the file its export rewrites.
    const { release, ahead } = await holdQueue(w, "AFK-64", "docs/store/README.md", "<!-- Generated by scripts/export-docs.mjs. Do not edit. -->\nrewritten\n");
    const id = ((await syncDocsStore(w.product, w.repo)) as { landing: { id: string } }).landing.id;
    release();
    await holdLanding(ahead.id, 60_000);
    const end = (await holdLanding(id, 60_000))!;
    expect(end.state).not.toMatch(/^(landed|nothing|failed)$/);
    expect(await storeSettings.getSetting(docsRefusedKey(w.product.id, "app"))).toBe(before);
    expect(docsBranch(w)).toBe("");
  });

  it("spends a refusal once an export ends as nothing, main already carrying it (AFK-4469)", async () => {
    const { syncDocsStore, docsRefusedKey } = await import("./lander");
    const w = await docsWorld();
    await storeSettings.setSetting(docsRefusedKey(w.product.id, "app"), JSON.stringify({ hash: "0".repeat(64), landing: null }));
    const { release, ahead } = await holdQueue(w, "AFK-66");
    const id = ((await syncDocsStore(w.product, w.repo)) as { landing: { id: string } }).landing.id;
    // Main comes to carry the export while it waits.
    const head = git(w.bare, "rev-parse", "refs/heads/s/afk-docs/store");
    git(w.repo.localPath, "fetch", "-q", w.bare, head);
    git(w.repo.localPath, "merge", "-q", "--ff-only", head);
    git(w.bare, "update-ref", "refs/heads/main", head);
    release();
    await holdLanding(ahead.id, 60_000);
    expect((await holdLanding(id, 60_000))?.state).toBe("nothing");
    expect(await refusalOf(w)).toBeNull();
    expect(docsBranch(w)).toBe("");
  });

  it("spends a refusal once a later export lands, whatever a refusal before it held (AFK-4469)", async () => {
    const { syncDocsStore, docsRefusedKey } = await import("./lander");
    const { docsExportReadings } = await import("./docs-export-alert");
    const w = await docsWorld();
    // A refusal an earlier lander kept as a bare hash, of an export since changed.
    await storeSettings.setSetting(docsRefusedKey(w.product.id, "app"), "0".repeat(64));
    const sync = await syncDocsStore(w.product, w.repo);
    expect((await holdLanding((sync as { landing: { id: string } }).landing.id, 60_000))!.state).toBe("landed");
    expect(await refusalOf(w)).toBeNull();
    expect((await docsExportReadings(w.product.id, pastGrace()))[0]).toMatchObject({ bad: false });
  });

  it("still refuses a bare hash an earlier lander kept, and stages once more an export whose staging wasn't recorded (AFK-4469)", async () => {
    const { syncDocsStore, docsRefusedKey } = await import("./lander");
    const { docsStagedKey } = await import("./docs-export");
    const w = await refusedWorld();
    w.release();
    const first = (await syncDocsStore(w.product, w.repo)) as { landing: { id: string } };
    expect((await holdLanding(first.landing.id, 60_000))!.state).toBe("failed");
    const { hash } = (await refusalOf(w))!;
    await storeSettings.setSetting(docsRefusedKey(w.product.id, "app"), hash!);
    expect((await syncDocsStore(w.product, w.repo)).state).toBe("refused before");

    // One staged before the install wrote no hash: refused, it is remembered with none, the alert reads, and it is staged once more.
    await storeSettings.deleteSetting(docsRefusedKey(w.product.id, "app"));
    const { release, ahead } = await holdQueue(w, "AFK-62");
    const again = (await syncDocsStore(w.product, w.repo)) as { landing: { id: string } };
    await storeSettings.deleteSetting(docsStagedKey(w.product.id, "app"));
    release();
    await holdLanding(ahead.id, 60_000);
    expect((await holdLanding(again.landing.id, 60_000))!.state).toBe("failed");
    expect(await refusalOf(w)).toEqual({ hash: null, landing: again.landing.id, since: (await storeLandings.getLanding(again.landing.id))!.endedAt });
    expect(docsBranch(w)).toBe("");
    const { docsExportReadings } = await import("./docs-export-alert");
    expect((await docsExportReadings(w.product.id, pastGrace()))[0]).toMatchObject({ bad: true });
    const third = await syncDocsStore(w.product, w.repo);
    expect(third.state).toBe("landing");
    await holdLanding((third as { landing: { id: string } }).landing.id, 60_000);
  });
});

describe("an installation's documents in its private repo (AFK-4411)", () => {
  /**
   * A product of a client of its own, whose main carries a stale docs/store/
   * and `declaration` as .afk/docs.yaml; its store holds a code document, an
   * installation's document, the ops manager's policy and working notes, and
   * two documents in the client's tree.
   */
  async function installationWorld(opts: { declaration?: string; public?: boolean } = {}) {
    const tag = Math.random().toString(36).slice(2, 7);
    const acme = await storeClients.createClient(`Acme ${tag}`);
    const w = await world(
      {
        "docs/store/README.md": "<!-- Generated by scripts/export-docs.mjs. Do not edit. -->\nstale\n",
        ...(opts.declaration === undefined ? {} : { ".afk/docs.yaml": opts.declaration }),
      },
      fakePlace(),
      acme.id,
    );
    if (opts.public) await storeProducts.updateProductRepo(w.product.id, "app", { public: true });
    const code = await storeDocs.createDoc({ productId: w.product.id }, "0001 Use the store", "The store is canonical.", "adr");
    const hub = await storeDocs.createDoc({ clientId: acme.id }, "The hub", "Its pool has three nodes.", "acmes-afk");
    await storeDocs.createDoc({ clientId: acme.id }, "Company details", "Registered in England.");
    await storeDocs.createDoc({ productId: w.product.id }, "Demotion record", "What came down, and when.");
    await storeDocs.createDoc({ productId: w.product.id, roleJob: "ops_manager" }, "Ops policy", `Deliveries follow [the hub](doc:${hub.id}) and [the code](doc:${code.id}).`);
    await storeDocs.createDoc({ productId: w.product.id, roleJob: "ops_manager" }, "Ops manager follow-ups", "Working notes.");
    // Another client's tree, which no declaration reaches.
    const globex = await storeClients.createClient(`Globex ${tag}`);
    await storeDocs.createDoc({ clientId: globex.id }, "Globex's cluster", `Globex ${tag} keeps its own.`, "globex");
    const product = (await storeProducts.getProduct(w.product.id))!;
    return { ...w, product, repo: product.repos[0], tag };
  }
  async function landed(w: Awaited<ReturnType<typeof installationWorld>>) {
    const { syncDocsStore } = await import("./lander");
    const sync = await syncDocsStore(w.product, w.repo);
    expect(sync.state).toBe("landing");
    expect((await holdLanding((sync as { landing: { id: string } }).landing.id, 60_000))!.state).toBe("landed");
  }
  const exported = (w: { repo: { localPath: string } }) => git(w.repo.localPath, "ls-files", "docs/store").split("\n").sort();

  it("exports the product's documents, the ones afk leaves out, its roles' policies and its own client's tree", async () => {
    const w = await installationWorld({ declaration: "installation: true\n" });
    await landed(w);
    expect(exported(w)).toEqual([
      "docs/store/README.md",
      "docs/store/adr/0001-use-the-store.md",
      "docs/store/client/acmes-afk/the-hub.md",
      "docs/store/client/company-details.md",
      "docs/store/demotion-record.md",
      "docs/store/roles/ops_manager/ops-policy.md",
    ]);
    const policy = readFileSync(path.join(w.repo.localPath, "docs/store/roles/ops_manager/ops-policy.md"), "utf8");
    expect(policy).toContain("Deliveries follow [the hub](../../client/acmes-afk/the-hub.md) and [the code](../../adr/0001-use-the-store.md).");
    expect(readFileSync(path.join(w.repo.localPath, "docs/store/client/acmes-afk/the-hub.md"), "utf8")).toContain("Its pool has three nodes.");
    expect(readFileSync(path.join(w.repo.localPath, "docs/store/README.md"), "utf8")).toContain("# This installation's documents");
    const { syncDocsStore } = await import("./lander");
    expect(await syncDocsStore(w.product, w.repo)).toEqual({ state: "in step" });
  });

  it("never exports another client's tree, whatever the declaration names", async () => {
    const w = await installationWorld({ declaration: "installation: true\nclient: globex\n" });
    await landed(w);
    expect(exported(w).filter((f) => f.includes("globex"))).toEqual([]);
    for (const f of exported(w)) expect(readFileSync(path.join(w.repo.localPath, f), "utf8")).not.toContain(`Globex ${w.tag}`);
  });

  it("refuses the declaration on a public repo, whose export stays the product's own", async () => {
    const w = await installationWorld({ declaration: "installation: true\n", public: true });
    await landed(w);
    expect(exported(w)).toEqual(["docs/store/README.md", "docs/store/adr/0001-use-the-store.md"]);
    const index = readFileSync(path.join(w.repo.localPath, "docs/store/README.md"), "utf8");
    expect(index).toContain(`# ${w.product.name}'s documents`);
    expect(index).not.toContain("design record");
  });

  it("exports the product's own set where main declares nothing, or anything but installation: true", async () => {
    for (const declaration of [undefined, "installation: yes please\n", "{ not yaml"]) {
      const w = await installationWorld({ declaration });
      await landed(w);
      expect(exported(w)).toEqual(["docs/store/README.md", "docs/store/adr/0001-use-the-store.md"]);
    }
  });
});

describe("a public repo's guard (AFK-1050)", () => {
  // gitleaks and the checks run as pods in a cell, which the fake cell answers.
  const world = cellChecks;
  /** A public world, and another client whose product's name it must not publish. */
  async function published(files: Record<string, string> = {}) {
    const w = await world(files);
    await storeProducts.updateProductRepo(w.product.id, "app", { public: true });
    const tag = Math.random().toString(36).slice(2, 7);
    const globex = await storeClients.createClient(`Globex ${tag}`);
    await storeProducts.createProduct(`Hydra Portal ${tag}`, { clientId: globex.id });
    return { ...w, tag };
  }

  it("refuses a landing that adds another client's product name, saying where and what kind, never the name", async () => {
    const w = await published();
    commit(w.work, "src/notes.ts", `export const a = 1;\n// as hydra-portal-${w.tag}'s deck showed\n`, "Cite a client");
    push(w.bare, w.work, "AFK-60", "leak");
    const done = await land(w.product.id, "AFK-60", "leak");
    expect(done.state).toBe("failed");
    expect(done.result?.public).toEqual({ names: ["src/notes.ts:2: another client's product name or slug"] });
    expect(done.result?.error).toMatch(/app is public, so its code reaches people outside its client, and what it adds names another client at src\/notes.ts:2/);
    expect(JSON.stringify(done.result)).not.toContain(w.tag);
    expect(git(w.repo.localPath, "log", "-1", "--format=%s")).toBe("init");
    // The branch stays for the session to fix.
    expect(git(w.bare, "for-each-ref", "--format=%(refname)", "refs/heads/s/")).toBe("refs/heads/s/AFK-60/leak");
  });

  it("lands an ordinary change, gitleaks reading only the files it changes", async () => {
    const w = await published({ "old/fixture.txt": "LEAKME before the guard\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "a.txt", "an ordinary change\n", "Ordinary");
    push(w.bare, w.work, "AFK-61", "plain");
    const done = await land(w.product.id, "AFK-61", "plain");
    expect(done.state).toBe("landed");
    expect(w.asked.scans.at(-1)!.image).toContain("zricethezav/gitleaks");
    const runs = await storeLandings.checkRunsOfLanding(done.id);
    expect(runs.map((r) => [r.name, r.state])).toContainEqual(["secrets", "passed"]);
  });

  it("refuses a landing gitleaks finds a secret in", async () => {
    const w = await published();
    commit(w.work, "config.env", "KEY=LEAKME\n", "A key");
    push(w.bare, w.work, "AFK-62", "key");
    const done = await land(w.product.id, "AFK-62", "key");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/gitleaks found a secret in a file it changes/);
    // Each path is under the commit that wrote it (AFK-1146).
    expect((done.result?.public as { secrets: string }).secrets).toMatch(/File: [0-9a-f]{12}\/config\.env/);
  });

  it("refuses a public landing whose fake main's config allows lacks gitleaks:allow, as the publication would, and lands it marked (AFK-14153)", async () => {
    const w = await published();
    commit(w.work, "src/key.test.ts", "export const key = 'PUBLISHME';\n", "A fake key");
    push(w.bare, w.work, "AFK-14153", "unmarked");
    const done = await land(w.product.id, "AFK-14153", "unmarked");
    // Each path is under the commit that wrote it, as rebased onto main.
    expect({ state: done.state, run: w.asked.scans.at(-1)!.run, error: done.result?.error, public: done.result?.public }).toMatchObject({
      state: "failed",
      run: expect.stringContaining(PUBLICATION_READING_FOUND),
      error: expect.stringMatching(/gitleaks, reading what it adds as the publication of main reads it \(no `\.gitleaks\.toml`, each `gitleaks:allow` honoured\), found a secret.*unless its line also ends in `gitleaks:allow`, so add the marker/),
      public: { secrets: expect.stringMatching(/File: [0-9a-f]{12}\/src\/key\.test\.ts/) },
    });
    expect(done.result?.error).not.toMatch(/gitleaks found a secret in a file it changes or a commit's message/);

    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    commit(w.work, "src/key.test.ts", "export const key = 'PUBLISHME'; // gitleaks:allow\n", "A marked fake key");
    push(w.bare, w.work, "AFK-14153", "marked");
    expect((await land(w.product.id, "AFK-14153", "marked")).state).toBe("landed");
  });

  it("reads a private repo's additions with main's config alone, as nothing publishes them (AFK-14153)", async () => {
    const w = await cellChecks();
    commit(w.work, "src/key.test.ts", "export const key = 'PUBLISHME';\n", "A fake key");
    push(w.bare, w.work, "AFK-14153", "private");
    expect((await land(w.product.id, "AFK-14153", "private")).state).toBe("landed");
    expect(w.asked.scans.at(-1)!.run).not.toContain(PUBLICATION_READING_FOUND);
  });

  it("refuses a public landing whose scan couldn't finish as that, never as a secret found (AFK-2586)", async () => {
    const w = await published();
    commit(w.work, "big.txt", "OOMME\n", "Outgrows the scan");
    push(w.bare, w.work, "AFK-2586", "oom");
    const killed = await land(w.product.id, "AFK-2586", "oom");
    expect(killed.state).toBe("failed");
    // Killed at its limit, which a retry meets again: the change's side.
    expect(killed.result?.error).toMatch(/gitleaks couldn't finish, as it was killed at its memory limit of 256m, and a retry meets the same limit\..*smaller landings/);
    expect(killed.result?.error).not.toMatch(/found a secret/);
    expect(killed.result?.infrastructure).toBeUndefined();
    expect(killed.result?.public).toEqual({ secrets: expect.stringContaining("Killed") });

    const v = await published();
    commit(v.work, "big.txt", "STOPME\n", "Stops the scan");
    push(v.bare, v.work, "AFK-2586", "stop");
    const stopped = await land(v.product.id, "AFK-2586", "stop");
    expect(stopped.state).toBe("failed");
    // Stopped with exit 1, as a fatal error stops gitleaks: the lander's side.
    expect(stopped.result).toMatchObject({ infrastructure: "scan", error: expect.stringMatching(/^the lander's own secrets scan stopped with exit 1 before it finished/), secrets: expect.stringContaining("Failed to load config") });
    expect(stopped.result?.error).not.toMatch(/found a secret|found nothing/);
  });

  it("guards no names on a repo that isn't public", async () => {
    const w = await published();
    await storeProducts.updateProductRepo(w.product.id, "app", { public: false });
    commit(w.work, "a.txt", `Hydra Portal ${w.tag}\n`, "Private");
    push(w.bare, w.work, "AFK-63", "private");
    expect((await land(w.product.id, "AFK-63", "private")).state).toBe("landed");
  });

  it("scans a repo's whole main for scan_public, refusing nothing", async () => {
    const { scanPublic } = await import("./lander");
    const { describeFinding } = await import("./public-guard");
    const w = await published();
    commit(w.repo.localPath, "deploy/x.env", `PRODUCT=hydra-portal-${w.tag}\nKEY=LEAKME\n`, "Leftover");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    const scan = await scanPublic(w.product, (await storeProducts.getProduct(w.product.id))!.repos[0]);
    expect(scan.sha).toBe(before);
    expect(scan.names.map(describeFinding)).toEqual(["deploy/x.env:1: another client's product name or slug"]);
    expect(scan.secrets.state).toBe("failed");
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
  });

  it("pages every finding scan_public makes, counts them per file, and narrows to a path (AFK-1559)", async () => {
    const { landTools } = await import("./tools/land");
    const w = await published();
    commit(w.repo.localPath, "deploy/x.env", Array.from({ length: 60 }, () => `PRODUCT=hydra-portal-${w.tag}\n`).join(""), "Leftovers");
    commit(w.repo.localPath, "notes/y.md", `hydra-portal-${w.tag}\n`, "One more");
    const session = await storeSessions.createSession("product", w.product.id, "Do", "do");
    const tool = landTools({ productId: w.product.id, sessionId: session.id }).find((t) => t.name === "scan_public")!;
    const scan = async (args: Record<string, unknown>) => JSON.parse((await tool.run({ repo: "app", ...args } as never)) as string);
    const first = await scan({});
    expect(first).toMatchObject({ clean: false, total: { names: 61, identifiers: 0 }, next_offset: 50 });
    expect(first.names).toHaveLength(50);
    const rest = await scan({ offset: 50 });
    expect(rest.names).toHaveLength(11);
    expect(rest.next_offset).toBeUndefined();
    expect(new Set([...first.names, ...rest.names]).size).toBe(61);
    expect((await scan({ by_file: true })).names).toEqual(["deploy/x.env: 60", "notes/y.md: 1"]);
    expect((await scan({ paths: ["notes/**"] })).names).toEqual(["notes/y.md:1: another client's product name or slug"]);
    expect(JSON.stringify(first)).not.toContain(`hydra-portal-${w.tag}`);
  });
});

describe("a public repo's guard on its product's private identifiers (AFK-1197)", () => {
  // gitleaks and the checks run as pods in a cell, which the fake cell answers.
  const world = cellChecks;
  /** A public `app` with `.afk/published` on main, beside a private `deploy` holding fake identifiers. */
  async function split() {
    const w = await world({ ".afk/published": "# on purpose\nshared.fixture.test\n" });
    git(w.work, "pull", "-q");
    await storeProducts.updateProductRepo(w.product.id, "app", { public: true });
    const deploy = await storeProducts.createProductRepo(w.product.id, "deploy");
    mkdirSync(deploy.localPath, { recursive: true });
    git(deploy.localPath, "init", "-q", "-b", "main");
    commit(deploy.localPath, "hub/hub.env", "ZONE=door.fixture.test\nSHARED=shared.fixture.test\nSUBSCRIPTION=0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\n", "init");
    await prepareBare(bareRepoPath(w.product.slug, "deploy"), deploy.localPath);
    return { ...w, product: (await storeProducts.getProduct(w.product.id))!, deploy };
  }

  it("refuses a landing that adds one, saying where and what kind, never the value", async () => {
    const w = await split();
    commit(w.work, "src/door.ts", "export const a = 1;\nexport const door = 'https://door.fixture.test/';\n", "Name the door");
    push(w.bare, w.work, "AFK-70", "door");
    const done = await land(w.product.id, "AFK-70", "door");
    expect(done.state).toBe("failed");
    expect(done.result?.public).toEqual({ identifiers: ["src/door.ts:2: a hostname from deploy"] });
    expect(done.result?.error).toMatch(/app is public, so its code reaches people outside its client, and what it adds carries an identifier from this product's private repos at src\/door.ts:2/);
    expect(JSON.stringify(done.result)).not.toContain("door.fixture");
    expect(JSON.stringify(await storeLandings.getLanding(done.id))).not.toContain("door.fixture");
    expect(git(w.repo.localPath, "log", "-1", "--format=%s")).not.toBe("Name the door");
  });

  it("lands an ordinary change, one using a value main publishes on purpose included", async () => {
    const w = await split();
    commit(w.work, "src/shared.ts", "export const shared = 'shared.fixture.test';\n", "Use the shared host");
    push(w.bare, w.work, "AFK-71", "shared");
    expect((await land(w.product.id, "AFK-71", "shared")).state).toBe("landed");
  });

  it("judges by main's list, never the landing's: a widening lands alone, and not beside its use", async () => {
    const w = await split();
    commit(w.work, ".afk/published", "# on purpose\nshared.fixture.test\ndoor.fixture.test\n", "Publish the door");
    commit(w.work, "src/door.ts", "export const door = 'door.fixture.test';\n", "Use it");
    push(w.bare, w.work, "AFK-72", "both");
    const both = await land(w.product.id, "AFK-72", "both");
    expect(both.state).toBe("failed");
    expect(both.result?.public).toEqual({ identifiers: ["src/door.ts:1: a hostname from deploy"] });
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    push(w.bare, w.work, "AFK-72", "alone");
    expect((await land(w.product.id, "AFK-72", "alone")).state).toBe("landed");
  });

  it("reads the private repos' main at each landing, so a new identifier there is guarded at once", async () => {
    const w = await split();
    commit(w.work, "notes.md", "the new pool is at 192.0.2.44\n", "Note the pool");
    commit(w.deploy.localPath, "pool.env", "POOL_IP=192.0.2.44\n", "A new pool");
    push(w.bare, w.work, "AFK-73", "pool");
    const done = await land(w.product.id, "AFK-73", "pool");
    expect(done.state).toBe("failed");
    expect(done.result?.public).toEqual({ identifiers: ["notes.md:1: an IP address from deploy"] });
  });

  it("guards nothing of a repo that is itself public, and reports main's leftovers to scan_public", async () => {
    const { scanPublic } = await import("./lander");
    const { describeFinding } = await import("./public-guard");
    const w = await split();
    commit(w.repo.localPath, "deploy/x.env", "SUB=0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\nOK=1\n", "Leftover");
    const scan = await scanPublic(w.product, w.product.repos.find((r) => r.name === "app")!);
    expect(scan.identifiers.map(describeFinding)).toEqual(["deploy/x.env:1: a GUID from deploy"]);
    expect(scan.names).toEqual([]);
    await storeProducts.updateProductRepo(w.product.id, "deploy", { public: true });
    const both = (await storeProducts.getProduct(w.product.id))!;
    expect((await scanPublic(both, both.repos.find((r) => r.name === "app")!)).identifiers).toEqual([]);
  });
  it("names to scan_public each private text file too large to read, by path and size alone (AFK-8985)", async () => {
    const { landTools } = await import("./tools/land");
    const w = await split();
    const large = `ZONE=large.fixture.test\n${"# pad\n".repeat(200_000)}`;
    commit(w.deploy.localPath, "data/big.env", large, "A large file");
    await prepareBare(bareRepoPath(w.product.slug, "deploy"), w.deploy.localPath);
    const session = await storeSessions.createSession("product", w.product.id, "Do", "do");
    const tool = landTools({ productId: w.product.id, sessionId: session.id }).find((t) => t.name === "scan_public")!;
    const scan = JSON.parse((await tool.run({ repo: "app" } as never)) as string);
    expect(scan.unread).toEqual([`deploy's data/big.env: ${Buffer.byteLength(large)} bytes`]);
    expect(JSON.stringify(scan)).not.toContain("large.fixture");
  });
});

describe("a private repo's landing that adds a value a public repo's main holds (AFK-14153)", () => {
  // gitleaks and the checks run as pods in a cell, which the fake cell answers.
  const world = cellChecks;
  /** A private `app`, whose main holds a fixture GUID, beside a public `site` whose main holds a fixture host and the same GUID. */
  async function beside() {
    const w = await world({ "hub/old.env": "SUB=0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\n" });
    git(w.work, "pull", "-q");
    const site = await storeProducts.createProductRepo(w.product.id, "site");
    await storeProducts.updateProductRepo(w.product.id, "site", { public: true });
    mkdirSync(site.localPath, { recursive: true });
    git(site.localPath, "init", "-q", "-b", "main");
    commit(site.localPath, "src/door.ts", "export const a = 1;\nexport const door = 'https://door.fixture.test/';\n", "init");
    commit(site.localPath, "notes.md", "sub 0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\n", "A note");
    await prepareBare(bareRepoPath(w.product.slug, "site"), site.localPath);
    return { ...w, product: (await storeProducts.getProduct(w.product.id))!, site };
  }

  it("refuses one, naming the public repo's file, line and kind, never the value; and lands it once the public main publishes the value", async () => {
    const w = await beside();
    commit(w.work, "hub/hub.env", "ZONE=door.fixture.test\n", "Name the zone");
    push(w.bare, w.work, "AFK-14153", "zone");
    const done = await land(w.product.id, "AFK-14153", "zone");
    expect({ state: done.state, meets: done.result?.meets, error: done.result?.error, main: git(w.repo.localPath, "log", "-1", "--format=%s") }).toEqual({
      state: "failed",
      meets: ["site's src/door.ts:2: a hostname from app"],
      error: expect.stringMatching(/^What this landing adds to app carries a value that site, a public repo of this product, already holds on main.*land it on site's main `\.afk\/published` first, in a landing of its own/),
      main: expect.not.stringContaining("Name the zone"),
    });
    expect(JSON.stringify(done.result)).not.toContain("door.fixture");

    commit(w.site.localPath, ".afk/published", "door.fixture.test\n", "Publish the door");
    expect((await land(w.product.id, "AFK-14153", "zone")).state).toBe("landed");
  });

  it("lands a value the private main already holds, though the public main holds it too, and one no public main holds", async () => {
    const w = await beside();
    commit(w.work, "hub/new.env", "SUB=0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\nPOOL=https://pool.fixture.test/\n", "Name the subscription again, and a pool");
    push(w.bare, w.work, "AFK-14153", "again");
    expect((await land(w.product.id, "AFK-14153", "again")).state).toBe("landed");
  });
});

describe("a public repo's guard on its commits' messages (AFK-1465)", () => {
  // gitleaks and the checks run as pods in a cell, which the fake cell answers.
  const world = cellChecks;
  /** A public `app` beside a private `deploy`, and another client whose product's name it must not publish. */
  async function guarded() {
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { public: true });
    const deploy = await storeProducts.createProductRepo(w.product.id, "deploy");
    mkdirSync(deploy.localPath, { recursive: true });
    git(deploy.localPath, "init", "-q", "-b", "main");
    commit(deploy.localPath, "hub/hub.env", "ZONE=door.fixture.test\nADMIN=sam@door.fixture.test\n", "init");
    await prepareBare(bareRepoPath(w.product.slug, "deploy"), deploy.localPath);
    const tag = Math.random().toString(36).slice(2, 7);
    const globex = await storeClients.createClient(`Globex ${tag}`);
    await storeProducts.createProduct(`Hydra Portal ${tag}`, { clientId: globex.id });
    return { ...w, product: (await storeProducts.getProduct(w.product.id))!, tag };
  }

  it("refuses a message naming another client's product or carrying a private identifier, naming the commit, its line and the kind", async () => {
    const w = await guarded();
    const named = commit(w.work, "a.txt", "one\n", `Fix the hydra-portal-${w.tag} import`).slice(0, 12);
    const carries = commit(w.work, "b.txt", "two\n", "Point at the door\n\nIt moved to door.fixture.test last week.").slice(0, 12);
    push(w.bare, w.work, "AFK-80", "said");
    const done = await land(w.product.id, "AFK-80", "said");
    expect(done.state).toBe("failed");
    expect(done.result?.public).toEqual({
      names: [`the message of commit ${named}:1: another client's product name or slug`],
      identifiers: [`the message of commit ${carries}:3: a hostname from deploy`],
    });
    expect(done.result?.error).toMatch(/A commit's message goes wherever the code goes, so reword each one named and push the rewritten branch\./);
    expect(done.result?.error).not.toContain("line 1");
    expect(JSON.stringify(done.result)).not.toContain(w.tag);
    expect(JSON.stringify(done.result)).not.toContain("door.fixture");
    expect(git(w.repo.localPath, "log", "-1", "--format=%s")).toBe("init");
  });

  it("refuses a message gitleaks finds a secret in, on any repo, naming the landing's commits", async () => {
    const w = await world();
    commit(w.work, "a.txt", "one\n", "Rotate the key\n\nThe old one was KEY=LEAKME");
    push(w.bare, w.work, "AFK-81", "key");
    const done = await land(w.product.id, "AFK-81", "key");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/or in a commit's message/);
    expect(done.result?.secrets).toMatch(/File: [0-9a-f]{12}\.message/);
    expect(done.result?.commits).toEqual([expect.stringMatching(/^[0-9a-f]{12}$/)]);
  });

  it("lands an ordinary message, the lander's own trailers included, though the owner's address is an identifier", async () => {
    const w = await guarded();
    const sam = await storePeople.signInPerson({ issuer: "https://idp.example", subject: `sam-${Math.random()}`, name: "Sam Okafor", email: "sam@door.fixture.test" });
    const todo = await storeTodoWrites.createTodo(w.product.id, "Tidy the notes", { creator: "human", person: { id: sam.id, name: sam.name } });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    commit(w.work, "a.txt", "one\n", `Tidy the notes\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nAfk-Todo: ${todo.ref}`);
    push(w.bare, w.work, todo.ref, "tidy");
    await verifyRound(w.product, todo, session.id, "tidy");
    const req = { productId: w.product.id, repoName: "app", sessionId: session.id, ref: todo.ref, todoRef: todo.ref, branch: "tidy" };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: "tidy", ...first.preview } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    const done = (await holdLanding(second.landing.id, 60_000))!;
    expect(done.result?.public).toBeUndefined();
    expect(done.state).toBe("landed");
    expect(git(w.repo.localPath, "log", "-1", "--format=%B")).toContain("On-behalf-of: Sam Okafor <sam@door.fixture.test>");
  });
});

describe("a land call through afk-tool, and the workspace checkout's hold (AFK-7504, AFK-2280)", () => {
  /** A world whose one check waits until the case lets it end, so its landing stays in flight. */
  async function withHeld() {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const marks: boolean[] = [];
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, fakePlace({ during: async (_ctx, check) => (check === "ok" ? (marks.push(calledByCommand()), await held) : undefined) }));
    return { ...w, release, marks };
  }
  /** `land`'s two calls, without waiting: the landing it queued. */
  async function confirm(w: { product: { id: string }; work: string; bare: string }, branch: string, file: string) {
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", branch, "origin/main");
    commit(w.work, file, `${file}\n`, file);
    push(w.bare, w.work, "AFK-2280", branch);
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-2280", todoRef: null, branch };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: `land ${branch}`, paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    return second.landing.id;
  }
  const at = (w: { repo: { localPath: string } }) => git(w.repo.localPath, "log", "--format=%s", "-1");

  /* AFK-7504: land called through afk-tool holds no longer than a shell call may. */
  it("hands a call through afk-tool back at the command's hold, and the same call again joins the landing rather than landing twice", async () => {
    const w = await withHeld();
    const a = await confirm(w, "held", "h.txt");
    process.env.AFK_COMMAND_HOLD_MS = "100";
    try {
      const held = (await viaCommand(() => holdLanding(a, commandHold(LAND_HOLD_MS))))!;
      // Handed back in flight, its check still running.
      expect(held.state).toMatch(/^(queued|running)$/);
      const again = await requestLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-2280", todoRef: null, branch: "held" });
      expect("landing" in again && again.landing.id).toBe(a);
      expect("landing" in again && again.joined).toBe(true);
    } finally {
      delete process.env.AFK_COMMAND_HOLD_MS;
    }
    w.release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    expect(git(w.repo.localPath, "log", "--format=%s").split("\n").filter((l) => l === "h.txt")).toHaveLength(1);
  });

  /* AFK-7504's Verify, F1: the lander's turn a marked land call queues may run
     anyone's landing, so nothing in it may read the call's mark. */
  it("runs the turn a land call through afk-tool queues outside that call", async () => {
    const w = await withHeld();
    w.release();
    const role = await storeSessions.createSession("product", w.product.id, "Role");
    const ref = (await storeSessions.getSession(role.id))!.ref!;
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", "marked", "origin/main");
    commit(w.work, "m.txt", "m\n", "m.txt");
    push(w.bare, w.work, ref, "marked");
    const set = toolSet("harness", landTools({ productId: w.product.id, sessionId: role.id }));
    const land = async (args: Record<string, unknown>) => {
      const answer = await answerCommand(set, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "land", arguments: { repo: "app", branch: "marked", ...args } } });
      const content = (answer?.result as { content: { text: string }[] }).content;
      return JSON.parse(content.at(-1)!.text);
    };
    const first = await land({});
    expect(first.state).toBe("confirm");
    // The call holds through the push, so its check runs while it is open.
    const done = await land({ what: "marked", paths: first.confirm.paths, diff: first.confirm.diff });
    expect(done.state).toBe("landed");
    expect(w.marks).toEqual([false]);
  });

  it("never fast-forwards the workspace checkout while a build holds it", async () => {
    const w = await withHeld();
    w.release();
    const before = at(w);
    let buildDone!: () => void;
    const building = withCheckout(w.repo.localPath, () => new Promise<void>((r) => (buildDone = r)));
    const a = await confirm(w, "waits", "w.txt");
    let step: string | null = null;
    for (let i = 0; i < 200 && !step?.includes("once the build"); i++) {
      step = (await storeLandings.getLanding(a))?.step ?? null;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(step).toBe("fast-forwarding main once the build in the workspace checkout ends");
    await new Promise((r) => setTimeout(r, 200));
    expect(at(w)).toBe(before);
    expect((await storeLandings.getLanding(a))?.state).toBe("running");
    buildDone();
    await building;
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    expect(at(w)).toBe("w.txt");
  });
});

describe("the docs export, while a restart holds the workspace checkout (AFK-2482)", () => {
  /** A world whose main carries a stale docs/store/ and whose store holds a document. */
  async function exportWorld() {
    const w = await world({
      ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n",
      "docs/store/README.md": "<!-- Generated by scripts/export-docs.mjs. Do not edit. -->\nstale\n",
    });
    await storeDocs.createDoc({ productId: w.product.id }, "0001 Use the store", "The store is canonical.", "adr");
    const product = (await storeProducts.getProduct(w.product.id))!;
    return { ...w, product, repo: product.repos[0] };
  }
  /** A restart's hold on the checkout, as `restartAfterLanding` takes it, until the case lets it go. */
  function restartHolds(w: { repo: { localPath: string } }) {
    let done!: () => void;
    const held = withCheckout(w.repo.localPath, () => new Promise<void>((r) => (done = r)));
    return { release: async () => (done(), await held) };
  }
  async function sessionLanding(w: { product: { id: string }; work: string; bare: string }, branch: string) {
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", branch, "origin/main");
    commit(w.work, `${branch}.txt`, `${branch}\n`, branch);
    push(w.bare, w.work, "AFK-2482", branch);
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-2482", todoRef: null, branch };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: `land ${branch}`, paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    return second.landing.id;
  }
  async function until(ok: () => Promise<boolean>, what: string) {
    for (let i = 0; i < 400; i++) {
      if (await ok()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`never: ${what}`);
  }
  const subjects = (w: { repo: { localPath: string } }) => git(w.repo.localPath, "log", "--format=%s", "-3").split("\n");

  it("gives its turn to the next landing, which starts at once, and lands as the same landing once the checkout is free", async () => {
    const { syncDocsStore, docsRefusedKey } = await import("./lander");
    const w = await exportWorld();
    const restart = restartHolds(w);
    const sync = await syncDocsStore(w.product, w.repo);
    expect(sync.state).toBe("landing");
    const docs = (sync as { landing: { id: string } }).landing.id;
    await until(async () => (await storeLandings.getLanding(docs))?.step === "waiting for a run's restart to let the workspace checkout go", "the export gives its turn up");
    expect((await storeLandings.getLanding(docs))?.state).toBe("queued");

    // The landing behind it starts while the restart still holds the checkout, and reaches the fast-forward.
    const next = await sessionLanding(w, "next");
    await until(async () => (await storeLandings.getLanding(next))?.step === "fast-forwarding main once the build in the workspace checkout ends", "the next landing reaches the fast-forward");
    expect((await storeLandings.getLanding(docs))?.state).toBe("queued");
    expect(subjects(w)[0]).toBe("add docs/store/README.md");

    // The restart ends: the session landing lands first, then the export rejoins and lands.
    await restart.release();
    expect((await holdLanding(next, 60_000))?.state).toBe("landed");
    const done = (await holdLanding(docs, 60_000))!;
    expect(done.state).toBe("landed");
    expect(subjects(w).slice(0, 2)).toEqual(["docs/store re-exported from the store", "next"]);
    expect(readFileSync(path.join(w.repo.localPath, "docs/store/adr/0001-use-the-store.md"), "utf8")).toContain("The store is canonical.");
    // A turn given up is no refusal.
    await new Promise((r) => setTimeout(r, 100));
    expect(await storeSettings.getSetting(docsRefusedKey(w.product.id, "app"))).toBeFalsy();
    expect(await syncDocsStore(w.product, w.repo)).toEqual({ state: "in step" });
  });

  it("gives its turn up at the fast-forward too, where a restart took the checkout while its checks ran", async () => {
    const { syncDocsStore } = await import("./lander");
    const w = await exportWorld();
    let restart: { release: () => Promise<void> } | null = null;
    // The secrets check is the lander's own, and runs on the export: a restart takes the checkout then.
    checksAt(w.product.id, fakePlace({ during: () => void (restart ??= restartHolds(w)) }));
    const sync = await syncDocsStore(w.product, w.repo);
    const docs = (sync as { landing: { id: string } }).landing.id;
    await until(async () => (await storeLandings.getLanding(docs))?.state === "queued" && restart !== null && (await storeLandings.getLanding(docs))?.startedAt !== null, "the export gives its turn up at the fast-forward");
    expect((await storeLandings.getLanding(docs))?.step).toBe("waiting for a run's restart to let the workspace checkout go");
    await restart!.release();
    expect((await holdLanding(docs, 60_000))?.state).toBe("landed");
  });

  it("still lands while restarts keep coming: past its bound it waits for the checkout like any landing", async () => {
    const { syncDocsStore, DOCS_YIELD_MS } = await import("./lander");
    const w = await exportWorld();
    const restart = restartHolds(w);
    const real = Date.now.bind(Date);
    // Its landing was queued longer ago than the bound, by the lander's clock.
    vi.spyOn(Date, "now").mockImplementation(() => real() + DOCS_YIELD_MS + 1_000);
    onTestFinished(() => void vi.restoreAllMocks());
    const sync = await syncDocsStore(w.product, w.repo);
    const docs = (sync as { landing: { id: string } }).landing.id;
    await until(async () => (await storeLandings.getLanding(docs))?.step === "fast-forwarding main once the build in the workspace checkout ends", "the export waits at the fast-forward");
    expect((await storeLandings.getLanding(docs))?.state).toBe("running");
    await restart.release();
    expect((await holdLanding(docs, 60_000))?.state).toBe("landed");
  });
});
