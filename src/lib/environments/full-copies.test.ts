import { execFileSync } from "node:child_process";
import { constants as cryptoConstants, createHash, publicEncrypt, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSetting, setSettingQuietly } from "../store/bound/settings";
import { createProduct, markWaitMet, setTodoOnActivity, setTodoRest, setTodoWait } from "../store/bound/products";
import { createTodo, setTodoState } from "../store/bound/todo-writes";
import { createSession, setSessionStatus } from "../store/bound/sessions";
import { BY_HUMAN, BY_PLATFORM, type TodoWait } from "../domain/todos";
import { listToolCalls } from "../store/bound/tools";
import { holds } from "../target-holds";
import { callsEndedSince } from "../delivery/candidates";
import { throwawayConfig } from "../afk-tools/throwaway";
import { bareRepoPath } from "../git-remote";
import {
  baseFiles,
  commitFor,
  binPack,
  boardSignInFile,
  COPY_TREE,
  treeArchives,
  treeGroups,
  copySources,
  costSoFar,
  endFullCopy,
  fetchSources,
  copiesAtOnce,
  fullCopies,
  fullCopyDeps,
  fullCopyEnds,
  type FullCopy,
  groupFor,
  handBoardSignIn,
  installEnv,
  kindEntries,
  kindSize,
  besideFor,
  sourcesOf,
  sourcesUnion,
  copyCa,
  makeCopy,
  leftIn,
  leftSecretsIn,
  endSecretsIn,
  copySecretRows,
  heldSecrets,
  runOnCopy,
  COPY_SECRET_MARGIN_MS,
  tellLeftSecrets,
  appliedIn,
  resumeCopy,
  INSTALL_STEPS,
  podReport,
  recordedPhase,
  COPY_PHASE_TOOL,
  scheduled,
  watchPhase,
  NO_ROOM,
  refusedFamily,
  reportOf,
  roomFor,
  roomWaitMs,
  startQueued,
  sourceDeps,
  startFullCopy,
  sweepFullCopies,
  endFullCopiesOf,
  forgetMapSweeps,
  MAP_SWEEP_MS,
} from "./full-copies";
import { forgetCopyMapClaims, sweepMapsIn } from "./copy-maps";
import { mapsNs } from "./copy-maps.fixture";
import { log } from "../log";
import { fullCopyLines } from "./full-copy-lines";
import { COPY_MAX_AGE_MS } from "./copies";
import { type Kube, pack, PACK_BYTES } from "../delivery/delivery-job";
import { COPY_TOOLS, COPY_TOOLS_IMAGE, copyMoveJob, sealKey, UNPACK } from "../delivery/throwaway-job";
import { MOVE_TREE, moveTreeMaps } from "./copy-moves";
import { setOpenBaoConfigForTests, setOpenBaoFetchForTests } from "../openbao";

const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { cwd: tmpdir(), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/**
 * Full copies (AFK-3161): how one is named and queued, what it is made
 * from, when it ends, what it costs, and that its holder is handed only
 * what any throwaway's holder is, never the copy's admin credential.
 */

const SHA = "3c39c2350a0a6815a8bc4fdac7576b8ebc28209c";
const config = throwawayConfig.parse({
  namespace: "afk-sandbox",
  serviceAccount: "sandbox-runner",
  subscription: "00000000-0000-0000-0000-000000000000",
  location: "uksouth",
  stateAccount: "state",
  stateContainer: "tfstate",
  keep: ["afk-sandbox-rg"],
  ceiling: 200,
  currency: "GBP",
  proxy: "192.0.2.20:3128",
  mirror: "http://192.0.2.21:8080",
});
const sandbox = { toolName: "terraform-throwaway", step: "hub-infra", config, context: "afk-devsquad", credential: null, spec: { kind: "terraform-job", repo: "afk-deploy" } } as never;
/** A sandbox whose network has four slots, as Dev Squad's does: three copies at once, one slot kept for a throwaway cloud. */
const slot = (n: string) => ({ nodes: `/subscriptions/0/subnets/${n}-nodes`, api: `/subscriptions/0/subnets/${n}-api` });
const slotted = { ...(sandbox as object), config: { ...config, slots: { tw0: slot("tw0"), tw1: slot("tw1"), tw2: slot("tw2"), tw3: slot("tw3") } } } as never;
const AT_ONCE = 3;

function copy(o: Partial<FullCopy> = {}): FullCopy {
  return {
    group: "afk-tw-afk-1-copy",
    product: "p",
    ref: "AFK-1",
    holder: "session:s1",
    sha: SHA,
    name: "copy",
    nodes: "one",
    state: "ready",
    step: "ready",
    output: "",
    requestedAt: new Date(0).toISOString(),
    ...o,
  };
}

const real = { ...fullCopyDeps };
beforeEach(() => {
  // No sandbox to end a copy in, nor one to sweep, unless a test stands one in.
  fullCopyDeps.endInSandbox = async () => {};
  fullCopyDeps.leftSecrets = async () => 0;
  fullCopyDeps.sweepMaps = async () => ({ found: 0, deleted: 0, bytes: 0, mounted: 0, claimed: 0, left: 0 });
});
afterEach(async () => {
  Object.assign(fullCopyDeps, real);
  forgetMapSweeps();
  forgetCopyMapClaims();
  await setSettingQuietly("full_copies", "{}");
  await setSettingQuietly("full_copy_secrets", "{}");
});

/** A temporary directory of the test's own. */
const tmpDir = () => mkdtempSync(path.join(tmpdir(), "afk-full-copies-"));

/** An OpenBao that signs any server in and keeps afk's KV in `kv`, by mount and path: where a copy's key and credential are kept. */
function fakeBao(kv: Map<string, Record<string, string>>): typeof fetch {
  const reply = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  return async (input, init) => {
    const api = new URL(String(input)).pathname.replace(/^\/v1\//, "");
    const method = init?.method ?? "GET";
    if (api.startsWith("auth/")) return reply(200, { auth: { client_token: "t", lease_duration: 900 } });
    const m = /^(\w+)\/(data|metadata)\/(.*)$/.exec(api);
    if (!m) return reply(404);
    const key = `${m[1]}/${m[3]}`;
    if (m[2] === "data" && method === "GET") return kv.has(key) ? reply(200, { data: { data: kv.get(key) } }) : reply(404);
    if (m[2] === "data" && method === "POST") return kv.set(key, JSON.parse(String(init!.body)).data), reply(200, {});
    if (m[2] === "metadata" && method === "DELETE") return kv.delete(key), reply(204);
    return reply(405);
  };
}

/** afk's own product, as a copy is made of it alone. */
async function afk() {
  const p = await createProduct("afk").catch(async () => createProduct(`afk ${randomUUID()}`));
  return { ...p, slug: "afk", repos: [{ name: "afk" }] } as never;
}

describe("a full copy's name, queue and life (AFK-3161)", () => {
  it("names a Do's copy and its Verify's apart, in the todo's throwaway groups", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const product = await afk();
    expect(await groupFor(product, "AFK-3161", false)).toBe("afk-tw-afk-3161-copy");
    expect(await groupFor(product, "AFK-3161", true)).toBe("afk-tw-afk-3161-verify");
    // A Do's second, for an installation's move between the two (AFK-10068).
    expect(await groupFor(product, "AFK-3161", false, true)).toBe("afk-tw-afk-3161-copy2");
  });

  it("is afk's alone, at a whole commit", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const other = { slug: "shop", repos: [] } as never;
    await expect(startFullCopy(other, { sha: SHA, holder: "session:s", ref: "SHOP-1", verify: false })).rejects.toThrow(/only afk has one/);
    await expect(startFullCopy(await afk(), { sha: "main", holder: "session:s", ref: "AFK-1", verify: false })).rejects.toThrow(/not a commit/);
  });

  it(`runs at most the sandbox's slots less one (${AT_ONCE} of four) at once, oldest first, and queues the rest`, async () => {
    fullCopyDeps.sandboxOf = async () => slotted;
    const made: string[] = [];
    // Each copy's making stays under way, as a real one does for tens of minutes.
    fullCopyDeps.buildImages = () => new Promise(() => {});
    fullCopyDeps.apply = async (_p, _s, c) => {
      made.push(c.group);
      return new Promise(() => {});
    };
    const product = await afk();
    const reports = [];
    for (let i = 1; i <= AT_ONCE + 2; i++) reports.push(await startFullCopy(product, { sha: SHA, holder: `session:s${i}`, ref: `AFK-${i}`, verify: false }));
    await vi.waitFor(() => expect(made).toHaveLength(AT_ONCE));
    expect(made).toEqual(["afk-tw-afk-1-copy", "afk-tw-afk-2-copy", "afk-tw-afk-3-copy"]);
    const all = await fullCopies();
    expect(all.filter((c) => c.state === "queued").map((c) => c.group)).toEqual(["afk-tw-afk-4-copy", "afk-tw-afk-5-copy"]);
    expect(reportOf(all.find((c) => c.ref === "AFK-5")!, all).queued).toBe(2);
    // The same holder at the same commit is handed the copy it has, never a second.
    expect((await startFullCopy(product, { sha: SHA, holder: "session:s1", ref: "AFK-1", verify: false })).group).toBe("afk-tw-afk-1-copy");
    expect(made).toHaveLength(AT_ONCE);
  });

  it(`starts no more than ${AT_ONCE} when two callers start the queue at once`, async () => {
    const made: string[] = [];
    fullCopyDeps.sandboxOf = async () => slotted;
    fullCopyDeps.buildImages = () => new Promise(() => {});
    fullCopyDeps.apply = async (_p, _s, c) => (made.push(c.group), new Promise(() => {}));
    const product = (await afk()) as { id: string };
    const queued = Object.fromEntries(
      [41, 42, 43, 44, 45].map((n, i) => {
        const c = copy({ group: `afk-tw-afk-${n}-copy`, ref: `AFK-${n}`, product: product.id, state: "queued", holder: `session:q${n}`, requestedAt: new Date(i * 1000).toISOString() });
        return [c.group, c];
      }),
    );
    await setSettingQuietly("full_copies", JSON.stringify(queued));
    const [a, b] = await Promise.all([startQueued(), startQueued()]);
    expect(a + b).toBe(AT_ONCE);
    await vi.waitFor(() => expect(made).toHaveLength(AT_ONCE));
    expect(made.sort()).toEqual(["afk-tw-afk-41-copy", "afk-tw-afk-42-copy", "afk-tw-afk-43-copy"]);
  });

  it("starts one at a time in a sandbox that declares no slots, and queues the rest", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const made: string[] = [];
    fullCopyDeps.buildImages = () => new Promise(() => {});
    fullCopyDeps.apply = async (_p, _s, c) => (made.push(c.group), new Promise(() => {}));
    const product = await afk();
    for (let i = 1; i <= 3; i++) await startFullCopy(product, { sha: SHA, holder: `session:n${i}`, ref: `AFK-${70 + i}`, verify: false });
    await vi.waitFor(() => expect(made).toHaveLength(1));
    expect((await fullCopies()).filter((c) => c.state === "queued")).toHaveLength(2);
    expect(copiesAtOnce({ slots: {} })).toBe(1);
    expect(copiesAtOnce({ slots: { tw0: slot("tw0") } })).toBe(1);
  });

  it("reads a slot two applies claimed at once as no room, so the copy queues", () => {
    expect(NO_ROOM.test("afk: slot tw1 was taken by afk-tw-afk-2-copy at the same moment, so afk-tw-afk-1-copy is deleted and nothing is planned: call again")).toBe(true);
  });

  it("refuses a todo's copy to a holder other than the one that holds it", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.buildImages = () => new Promise(() => {});
    fullCopyDeps.apply = () => new Promise(() => {});
    const product = await afk();
    await startFullCopy(product, { sha: SHA, holder: "session:a", ref: "AFK-9", verify: false });
    await expect(startFullCopy(product, { sha: SHA, holder: "session:b", ref: "AFK-9", verify: false })).rejects.toThrow(/held by session:a/);
  });

  it("ends when its holder ends or rests, at 24 hours from its apply, or five minutes after it failed, and not because the hub restarted under its making (AFK-9985)", async () => {
    const now = Date.parse("2026-11-13T12:00:00Z");
    const live = { now, holderLive: async () => true, holderRests: async () => false };
    expect(await fullCopyEnds(copy({ madeAt: new Date(now - 3600_000).toISOString() }), live)).toBeNull();
    expect(await fullCopyEnds(copy(), { ...live, holderLive: async () => false })).toMatch(/has ended/);
    expect(await fullCopyEnds(copy(), { ...live, holderRests: async () => true })).toMatch(/rests or is parked/);
    expect(await fullCopyEnds(copy({ madeAt: new Date(now - COPY_MAX_AGE_MS).toISOString() }), live)).toMatch(/24 hours/);
    expect(await fullCopyEnds(copy({ state: "failed", failedAt: new Date(now - 4 * 60_000).toISOString() }), live)).toBeNull();
    expect(await fullCopyEnds(copy({ state: "failed", failedAt: new Date(now - 5 * 60_000).toISOString() }), live)).toMatch(/sat failed/);
    expect(await fullCopyEnds(copy({ state: "installing", madeAt: new Date(now - 3600_000).toISOString() }), live)).toBeNull();
    expect(await fullCopyEnds(copy({ state: "ending" }), live)).toMatch(/tried again/);
  });

  it("is ended by its clock, its group destroyed and its record gone, and the queue moves on", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const destroyed: string[] = [];
    fullCopyDeps.destroy = async (_p, _s, c) => (destroyed.push(c.group), "AFK-DELETED: x");
    const product = (await afk()) as { id: string };
    const gone = copy({ group: "afk-tw-afk-77-copy", ref: "AFK-77", product: product.id, holder: "session:gone", madeAt: new Date(Date.now() - COPY_MAX_AGE_MS - 1).toISOString() });
    await setSettingQuietly("full_copies", JSON.stringify({ [gone.group]: gone }));
    expect(await sweepFullCopies()).toBe(1);
    expect(destroyed).toEqual([gone.group]);
    expect(JSON.parse((await getSetting("full_copies"))!)).toEqual({});
  });

  it("keeps every copy of a Do parked on one of them until its revive, and ends them once it rests on anything else (AFK-10914)", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const destroyed: string[] = [];
    fullCopyDeps.destroy = async (_p, _s, c) => (destroyed.push(c.group), "AFK-DELETED: x");
    const product = (await afk()) as { id: string };
    const todo = await createTodo(product.id, "waits on its kind copy", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const session = await createSession("todo", todo.id, "Do", "do");
    await setSessionStatus(session.id, "ended");
    const holder = `session:${session.id}` as const;
    // Its kind copy queued behind its full copy, which holds the sandbox's one place, so nothing starts under the test.
    const kind = copy({ group: "afk-tw-afk-78-kind", ref: "AFK-78", name: "kind", product: product.id, holder, state: "queued", step: "queued", requestedAt: new Date(1).toISOString() });
    const full = copy({ group: "afk-tw-afk-78-copy", ref: "AFK-78", name: "copy", product: product.id, holder, madeAt: new Date().toISOString() });
    await setSettingQuietly("full_copies", JSON.stringify({ [kind.group]: kind, [full.group]: full }));
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "copy", group: kind.group, name: "kind", state: "queued", place: 1 }, why: "its kind copy" });
    expect(await sweepFullCopies()).toBe(0);
    // Met and not yet revived, as while the ready sweep holds a revive behind the cap: kept through it.
    await markWaitMet(todo.id);
    expect(await sweepFullCopies()).toBe(0);
    expect((await fullCopies()).map((c) => c.state).sort()).toEqual(["queued", "ready"]);
    // Parked on anything else, its copies end as they always have.
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "needs" }, why: "another todo" });
    expect(await sweepFullCopies()).toBe(2);
    expect(destroyed).toEqual([full.group]);
    expect(await fullCopies()).toEqual([]);
  });

  it("keeps a Do's ready copy while it rests on the clock or waits on an answer, and ends it on any other park (AFK-11117)", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const destroyed: string[] = [];
    fullCopyDeps.destroy = async (_p, _s, c) => (destroyed.push(c.group), "AFK-DELETED: x");
    const product = (await afk()) as { id: string };
    const todo = await createTodo(product.id, "runs a replay in its kind copy", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const session = await createSession("todo", todo.id, "Do", "do");
    await setSessionStatus(session.id, "ended");
    const holder = `session:${session.id}` as const;
    const ready = copy({ group: "afk-tw-afk-81-kind", ref: "AFK-81", name: "kind", product: product.id, holder, madeAt: new Date().toISOString() });
    // Its second copy still queued, and a Verify's ready copy, keep the rules they had.
    const queued = copy({ group: "afk-tw-afk-81-copy2", ref: "AFK-81", name: "copy2", product: product.id, holder, state: "queued", step: "queued", requestedAt: new Date(1).toISOString() });
    const verify = copy({ group: "afk-tw-afk-81-kindv", ref: "AFK-81", name: "kindv", product: product.id, holder, madeAt: new Date().toISOString() });
    await setSettingQuietly("full_copies", JSON.stringify({ [ready.group]: ready, [queued.group]: queued, [verify.group]: verify }));
    await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() + 30 * 60_000).toISOString(), why: "the replay runs", for: "proving" });
    expect(await sweepFullCopies()).toBe(2);
    expect(destroyed.sort()).toEqual([verify.group]);
    expect((await fullCopies()).map((c) => c.group)).toEqual([ready.group]);
    for (const on of [{ kind: "sitting" }, { kind: "card" }, { kind: "role", role: "tech lead" }, { kind: "origin", sessionId: "s", name: "AFK-1" }] as const) {
      await setTodoWait(BY_PLATFORM, todo.id, { on, why: "an answer" });
      expect(await sweepFullCopies()).toBe(0);
    }
    // A rest that can't happen any more wakes nothing, so it ends the copy as a park on other work does.
    await setTodoRest(BY_PLATFORM, todo.id, { missed: "its revive could not happen" });
    expect(await sweepFullCopies()).toBe(1);
    expect(destroyed).toEqual([verify.group, ready.group]);
    expect(await fullCopies()).toEqual([]);
  });

  it("ends a Do's ready copy on each park on other work, a plain park and a person's End (AFK-11117)", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const destroyed: string[] = [];
    fullCopyDeps.destroy = async (_p, _s, c) => (destroyed.push(c.group), "AFK-DELETED: x");
    const product = (await afk()) as { id: string };
    const commit = "1".repeat(40);
    const waits: TodoWait[] = [
      { kind: "needs" },
      { kind: "todo", todoId: "t", ref: "AFK-1" },
      { kind: "delivery", target: "hub", repo: "afk", commit },
      { kind: "install", commit },
      { kind: "health", url: "https://tier.example/health", commit },
      { kind: "check", check: { kind: "credential", scope: "product", name: "KEY" } },
      { kind: "written", condition: "something else", recheckOn: "2026-12-01" },
      { kind: "guardrail", holdId: "h" },
      { kind: "verdicts", repo: "afk", through: commit, roles: [] },
      { kind: "accepted", repo: "afk", branch: "b", head: commit },
    ];
    // Each park in turn, on a Do of its own holding one ready copy.
    const parks: [string, (todoId: string) => Promise<unknown>][] = [
      ...waits.map((on) => [on.kind, (id: string) => setTodoWait(BY_PLATFORM, id, { on, why: "other work" })] as [string, (id: string) => Promise<unknown>]),
      ["no wait", (id) => setTodoRest(BY_PLATFORM, id, null)],
      ["a person's End", (id) => setTodoOnActivity(BY_PLATFORM, id, false)],
    ];
    const ended: string[] = [];
    for (const [i, [what, park]] of parks.entries()) {
      const todo = await createTodo(product.id, `parked on ${what}`, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const session = await createSession("todo", todo.id, "Do", "do");
      await setSessionStatus(session.id, "ended");
      const ready = copy({ group: `afk-tw-afk-9${i}-copy`, ref: `AFK-9${i}`, name: "copy", product: product.id, holder: `session:${session.id}`, madeAt: new Date().toISOString() });
      await setSettingQuietly("full_copies", JSON.stringify({ [ready.group]: ready }));
      await park(todo.id);
      if ((await sweepFullCopies()) === 1) ended.push(what);
    }
    expect(ended).toEqual(parks.map(([what]) => what));
    expect(destroyed).toHaveLength(parks.length);
  });

  it("ends a Do's ready copy while it rests, at 24 hours, at its landing and once its todo closes (AFK-11117)", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const destroyed: string[] = [];
    fullCopyDeps.destroy = async (_p, _s, c) => (destroyed.push(c.group), "AFK-DELETED: x");
    const product = (await afk()) as never as { id: string };
    const resting = async (title: string) => {
      const todo = await createTodo(product.id, title, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const session = await createSession("todo", todo.id, "Do", "do");
      await setSessionStatus(session.id, "ended");
      await setTodoRest(BY_PLATFORM, todo.id, { at: new Date(Date.now() + 30 * 60_000).toISOString(), why: "the soak runs", for: "proving" });
      return { todo, holder: `session:${session.id}` as const };
    };
    const old = await resting("an old copy");
    const landing = await resting("lands");
    const closing = await resting("closes");
    const aged = copy({ group: "afk-tw-afk-82-kind", ref: "AFK-82", name: "kind", product: product.id, holder: old.holder, madeAt: new Date(Date.now() - COPY_MAX_AGE_MS).toISOString() });
    const landed = copy({ group: "afk-tw-afk-83-copy", ref: "AFK-83", name: "copy", product: product.id, holder: landing.holder, madeAt: new Date().toISOString() });
    const closed = copy({ group: "afk-tw-afk-84-copy", ref: "AFK-84", name: "copy", product: product.id, holder: closing.holder, madeAt: new Date().toISOString() });
    await setSettingQuietly("full_copies", JSON.stringify({ [aged.group]: aged, [landed.group]: landed, [closed.group]: closed }));
    // The sweep ends only the one 24 hours old; the landing, then the close, end the others.
    const ends = [await sweepFullCopies(), await endFullCopiesOf(product as never, "AFK-83", "its todo's landing landed")];
    await setTodoState(BY_PLATFORM, closing.todo.id, "closed");
    ends.push(await sweepFullCopies());
    expect(ends).toEqual([1, 1, 1]);
    expect(destroyed).toEqual([aged.group, landed.group, closed.group]);
  });

  it("ends once however many ask at once, and an end removes only the copy it ended", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const destroyed: string[] = [];
    let finish = () => {};
    fullCopyDeps.destroy = async (_p, _s, c) => (destroyed.push(c.group), await new Promise<void>((res) => (finish = res)), "AFK-DELETED: x");
    const product = (await afk()) as { id: string };
    const failed = copy({ group: "afk-tw-afk-79-copy", ref: "AFK-79", product: product.id, state: "failed", requestedAt: "2026-11-16T01:29:00Z" });
    await setSettingQuietly("full_copies", JSON.stringify({ [failed.group]: failed }));
    // The holder's re-ask and the clock, at once: one destroy between them.
    const holder = endFullCopy(product as never, failed.group, "its holder asked for another commit");
    await vi.waitFor(() => expect(destroyed).toHaveLength(1));
    const clock = endFullCopy(product as never, failed.group, "its end is tried again");
    expect(await sweepFullCopies()).toBe(0);
    // A copy asked for at the same group while the end is under way keeps its record once it finishes.
    const remade = copy({ ...failed, state: "making", sha: "92".repeat(20), requestedAt: "2026-11-16T02:44:46Z" });
    await setSettingQuietly("full_copies", JSON.stringify({ [failed.group]: remade }));
    finish();
    expect(await Promise.all([holder, clock])).toEqual([true, true]);
    expect(destroyed).toEqual([failed.group]);
    expect(JSON.parse((await getSetting("full_copies"))!)).toEqual({ [failed.group]: remade });
  });

  it("goes back in the queue, its group deleted, where the sandbox has no free slot or quota", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.buildImages = () => new Promise(() => {});
    const destroyed: string[] = [];
    fullCopyDeps.destroy = async (_p, _s, c) => (destroyed.push(c.group), "");
    fullCopyDeps.apply = async () => {
      throw Object.assign(new Error("job failed"), { output: "REFUSED: every slot of the sandbox's network (tw0, tw1) holds a live throwaway" });
    };
    let builds = 0;
    fullCopyDeps.buildImages = () => (builds++, new Promise(() => {}));
    const product = (await afk()) as { id: string };
    const c = copy({ group: "afk-tw-afk-78-copy", ref: "AFK-78", sha: "78".repeat(20), product: product.id, state: "queued" });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    await makeCopy(product as never, c.group);
    const first = (await fullCopies())[0];
    expect(first.state).toBe("queued");
    expect(first.roomFailures).toBe(1);
    expect(destroyed).toEqual([c.group]);
    // Not tried again before its time, and tried once it has come.
    expect(await startQueued(Date.parse(first.nextTryAt!) - 1000)).toBe(0);
    await makeCopy(product as never, c.group);
    const second = (await fullCopies())[0];
    expect(second.roomFailures).toBe(2);
    expect(Date.parse(second.nextTryAt!) - Date.now()).toBeGreaterThan(Date.parse(first.nextTryAt!) - Date.now() + 60_000);
    // The commit's images are built once, whatever the retries.
    expect(builds).toBe(1);
    expect([1, 2, 3, 4, 5, 6, 9].map(roomWaitMs)).toEqual([120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000, 1_800_000]);
    expect(NO_ROOM.test("Operation could not be completed as it results in exceeding approved standardDPSv6Family Cores quota")).toBe(true);
  });
});

describe("freed room, given to queued copies in the order they were asked (AFK-10563)", () => {
  const MIN = 60_000;
  const t = (m: number) => new Date(Date.parse("2026-11-26T01:00:00Z") + m * MIN).toISOString();
  // The region's quota, which no other family escapes: a refusal naming a family is tried again on another (AFK-10446).
  const roomRefused = () => Object.assign(new Error("job failed"), { output: "Operation could not be completed as it results in exceeding approved Total Regional Cores quota" });

  /** A ready copy, an older copy queued for room waiting out 30 minutes, and a newer one with no wait, in a sandbox whose slots would start three at once. */
  // Each test's groups its own: a try left under way stays this lifetime's run.
  async function queueBehindReady(n: number, more: Partial<FullCopy>[] = []) {
    fullCopyDeps.sandboxOf = async () => slotted;
    fullCopyDeps.buildImages = () => new Promise(() => {});
    fullCopyDeps.destroy = async () => "AFK-DELETED: x";
    const product = (await afk()) as { id: string };
    const of = (o: Partial<FullCopy>) => copy({ product: product.id, ...o });
    const ready = of({ group: `afk-tw-afk-${n}6-kind`, ref: `AFK-${n}6`, holder: "session:r", requestedAt: t(0), madeAt: t(5) });
    const older = of({ group: `afk-tw-afk-${n}8-kind`, ref: `AFK-${n}8`, holder: "session:o", state: "queued", step: "waiting for room in the sandbox", requestedAt: t(11), roomFailures: 11, nextTryAt: new Date(Date.now() + 30 * MIN).toISOString() });
    const newer = of({ group: `afk-tw-afk-${n}3-copy`, ref: `AFK-${n}3`, holder: "session:n", state: "queued", step: "queued", requestedAt: t(95) });
    const all = [ready, older, newer, ...more.map((m) => of(m))];
    await setSettingQuietly("full_copies", JSON.stringify(Object.fromEntries(all.map((c) => [c.group, c]))));
    return { product, ready, older, newer };
  }

  it("tries the oldest queued copy first once a copy ends, whatever its wait, and the newer one not while it tries", async () => {
    const { product, ready, older } = await queueBehindReady(51);
    const tried: string[] = [];
    fullCopyDeps.apply = async (_p, _s, c) => (tried.push(c.group), new Promise(() => {}));
    // Nothing frees while the ready copy stands: the newer copy's lack of a wait tries nothing behind the older one's.
    expect(await startQueued()).toBe(0);
    expect(await endFullCopy(product as never, ready.group, "its holder has ended")).toBe(true);
    expect(await startQueued()).toBe(1);
    await vi.waitFor(() => expect(tried).toEqual([older.group]));
    // Its try under way, the newer copy waits on it, whatever the clock.
    expect(await startQueued(Date.now() + 3600_000)).toBe(0);
    expect(tried).toEqual([older.group]);
  });

  it("tries the next once the oldest is refused in its turn, passing untried a copy of a shape already refused", async () => {
    const { product, ready, older, newer } = await queueBehindReady(52, [
      { group: "afk-tw-afk-300-copy", ref: "AFK-300", holder: "session:x", state: "queued", step: "queued", requestedAt: t(120), nodes: "three" },
    ]);
    const tried: string[] = [];
    fullCopyDeps.apply = async (_p, _s, c) => {
      tried.push(c.group);
      if (c.nodes === "one") throw roomRefused();
      return new Promise(() => {});
    };
    await endFullCopy(product as never, ready.group, "its holder has ended");
    await startQueued();
    await vi.waitFor(async () => expect((await fullCopies()).find((c) => c.group === older.group)?.roomPassed).toBe(true));
    expect((await fullCopies()).find((c) => c.group === older.group)?.roomFailures).toBe(12);
    // The newer one is the older one's shape, refused this turn, so it is passed over; the three-node copy after it is tried.
    await startQueued();
    await vi.waitFor(() => expect(tried).toEqual([older.group, "afk-tw-afk-300-copy"]));
    const passed = (await fullCopies()).find((c) => c.group === newer.group)!;
    expect(passed).toMatchObject({ state: "queued", roomPassed: true });
    expect(passed.roomFreedAt).toBeUndefined();
    expect(passed.output).toMatch(/was refused it in this turn/);
  });

  /** Two ready copies and the queue behind them, the newer queued copy waiting out 30 minutes too, the older's apply held until the test settles it. */
  async function secondFreeingDuringTry(n: number) {
    const second: Partial<FullCopy> & { group: string } = { group: `afk-tw-afk-${n}7-kind`, ref: `AFK-${n}7`, holder: "session:r2", requestedAt: t(1), madeAt: t(6) };
    const q = await queueBehindReady(n, [second]);
    await setSettingQuietly(
      "full_copies",
      JSON.stringify({ ...JSON.parse((await getSetting("full_copies"))!), [q.newer.group]: { ...q.newer, roomFailures: 5, nextTryAt: new Date(Date.now() + 30 * MIN).toISOString() } }),
    );
    const tried: string[] = [];
    let settle: { made: () => void; refused: () => void } | null = null;
    const seal = { publicPem: "", privateKey: {} } as never;
    fullCopyDeps.apply = async (_p, _s, c) => {
      tried.push(c.group);
      if (c.group !== q.older.group || settle) return new Promise(() => {});
      return new Promise((res, rej) => {
        settle = { made: () => res({ log: "", seal, admin: { cluster: "copy", server: "https://g.hcp.example:443", ca: "Q0E=", sealed: "s", life: 3600 } } as never), refused: () => rej(roomRefused()) };
      });
    };
    fullCopyDeps.keepCredential = async () => {};
    fullCopyDeps.handOver = async () => ({ lines: [], owed: [] });
    // Its install stays under way, as a real one does.
    fullCopyDeps.packInstall = () => new Promise(() => {});
    await endFullCopy(q.product as never, q.ready.group, "its holder has ended");
    expect(await startQueued()).toBe(1);
    await vi.waitFor(() => expect(settle).not.toBeNull());
    // Room frees again while the older copy's try is under way: the newer copy waits on that try.
    await endFullCopy(q.product as never, second.group, "its holder has ended");
    expect(await startQueued()).toBe(0);
    return { ...q, tried, settle: settle! as { made: () => void; refused: () => void } };
  }

  it("gives room that frees during a try a turn of its own once that try has made its copy", async () => {
    const unseal = await import("../delivery/throwaway-job");
    const spy = vi.spyOn(unseal, "unseal").mockReturnValue("t");
    try {
      const { older, newer, tried, settle } = await secondFreeingDuringTry(55);
      settle.made();
      await vi.waitFor(async () => expect((await fullCopies()).find((c) => c.group === older.group)?.state).toBe("installing"));
      expect(await startQueued()).toBe(1);
      await vi.waitFor(() => expect(tried).toEqual([older.group, newer.group]));
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a copy refused during a freeing that came after its try began in that freeing's turn, first", async () => {
    const { older, tried, settle } = await secondFreeingDuringTry(56);
    settle.refused();
    await vi.waitFor(async () => expect((await fullCopies()).find((c) => c.group === older.group)?.state).toBe("queued"));
    expect((await fullCopies()).find((c) => c.group === older.group)).toMatchObject({ roomPassed: false, roomFreedAt: expect.any(String) });
    expect(await startQueued()).toBe(1);
    await vi.waitFor(() => expect(tried).toEqual([older.group, older.group]));
  });

  it("counts no freeing at a refusal for room, so the copies behind wait for the oldest's own wait", async () => {
    const { older, newer } = await queueBehindReady(53);
    const tried: string[] = [];
    fullCopyDeps.apply = async (_p, _s, c) => (tried.push(c.group), Promise.reject(roomRefused()));
    // The ready copy stands; the older one's wait comes and it is refused.
    await setSettingQuietly("full_copies", JSON.stringify({ ...JSON.parse((await getSetting("full_copies"))!), [older.group]: { ...older, nextTryAt: t(0) } }));
    expect(await startQueued()).toBe(1);
    await vi.waitFor(async () => expect((await fullCopies()).find((c) => c.group === older.group)?.state).toBe("queued"));
    expect(await startQueued()).toBe(0);
    expect(tried).toEqual([older.group]);
    expect((await fullCopies()).find((c) => c.group === newer.group)?.roomFreedAt).toBeUndefined();
  });

  it("queues a copy asked while two older ones queue for room behind them, and tells each its place in that order", async () => {
    const { product, ready, older, newer } = await queueBehindReady(54);
    // The newer one's wait is up, and still it tries nothing while the older one queues.
    const tried: string[] = [];
    fullCopyDeps.apply = async (_p, _s, c) => (tried.push(c.group), new Promise(() => {}));
    await setSettingQuietly(
      "full_copies",
      JSON.stringify({ ...JSON.parse((await getSetting("full_copies"))!), [newer.group]: { ...newer, roomFailures: 1, nextTryAt: t(0) }, "afk-tw-other": copy({ group: "afk-tw-other", product: "other", state: "queued", requestedAt: t(1) }) }),
    );
    const asked = await startFullCopy(product as never, { sha: SHA, holder: "session:a", ref: "AFK-540", verify: false, kind: { memoryGiB: 16, cpus: 6 } });
    expect(asked).toMatchObject({ state: "queued", queued: 3 });
    expect(tried).toEqual([]);
    const all = await fullCopies();
    expect([older, newer].map((c) => reportOf(all.find((x) => x.group === c.group)!, all).queued)).toEqual([1, 2]);
    // Room frees, and goes to them in that order.
    await endFullCopy(product as never, ready.group, "its holder has ended");
    await startQueued();
    await vi.waitFor(() => expect(tried).toEqual([older.group]));
  });
});

describe("the node size a copy takes (AFK-10446)", () => {
  const one = (size?: FullCopy["size"]) => ({ nodes: "one" as const, size });
  const refusal = (family: string) =>
    `Error: creating Kubernetes Cluster: unexpected status 400 (400 Bad Request) with response: {\n  "code": "ErrCode_InsufficientVCPUQuota",\n  "message": "Insufficient vcpu quota requested 8, remaining 2 for family ${family} for region uksouth."\n}`;

  it("gives each copy a family with 8 vCPUs left, those a three copy needs last, and none where every family is full", () => {
    const queued = { nodes: "one" as const };
    expect(roomFor(queued, [])).toEqual({ size: "Standard_D8pds_v6" });
    // A copy recorded before sizes took a D8ps_v6.
    expect(roomFor(queued, [one()])).toEqual({ size: "Standard_D8pds_v6" });
    expect(roomFor(queued, [one(), one("Standard_D8pds_v6"), one("Standard_E8pds_v6")])).toEqual({ size: "Standard_E8ps_v6" });
    expect(roomFor(queued, [one("Standard_D8pds_v6"), one("Standard_E8pds_v6"), one("Standard_E8ps_v6")])).toEqual({ size: "Standard_D8ps_v6" });
    expect(roomFor(queued, [one(), one("Standard_D8pds_v6"), one("Standard_E8pds_v6"), one("Standard_E8ps_v6")])).toBeNull();
    // A three copy takes 4 of Epsv6 and 6 of Dpsv6, so a one copy beside it fits on neither.
    expect(roomFor(queued, [{ nodes: "three" }, one("Standard_D8pds_v6"), one("Standard_E8pds_v6")])).toBeNull();
    expect(roomFor({ nodes: "three" }, [one("Standard_D8pds_v6"), one("Standard_E8pds_v6")])).toEqual({});
    expect(roomFor({ nodes: "three" }, [one()])).toBeNull();
    // A family Azure refused since its last wait is passed for the next.
    expect(roomFor({ nodes: "one", roomSkips: ["StandardDpdsv6Family"] }, [])).toEqual({ size: "Standard_E8pds_v6" });
  });

  it("reads the family a quota refusal names, as AKS and Compute word it", () => {
    expect(refusedFamily(refusal("StandardDpsv6Family"))).toBe("StandardDpsv6Family");
    expect(refusedFamily("Operation could not be completed as it results in exceeding approved standardDPDSv6Family Cores quota")).toBe("StandardDpdsv6Family");
    expect(refusedFamily("Operation could not be completed as it results in exceeding approved Total Regional Cores quota")).toBeNull();
    expect(refusedFamily("REFUSED: every slot of the sandbox's network (tw0, tw1) holds a live throwaway")).toBeNull();
  });

  it("starts copies beside one already standing on families of their own, each apply naming its size, and holds one back where no family has room", async () => {
    fullCopyDeps.sandboxOf = async () => slotted;
    fullCopyDeps.buildImages = () => new Promise(() => {});
    const applied: string[] = [];
    fullCopyDeps.apply = async (_p, _s, c) => (applied.push(`${c.group} ${c.size}`), new Promise(() => {}));
    const product = (await afk()) as { id: string };
    const standing = copy({ group: "afk-tw-afk-50-kind", ref: "AFK-50", product: product.id, holder: "session:k" });
    const queued = [51, 52].map((n, i) => copy({ group: `afk-tw-afk-${n}-copy`, ref: `AFK-${n}`, product: product.id, state: "queued", holder: `session:q${n}`, requestedAt: new Date(i * 1000).toISOString() }));
    await setSettingQuietly("full_copies", JSON.stringify(Object.fromEntries([standing, ...queued].map((c) => [c.group, c]))));
    expect(await startQueued()).toBe(2);
    await vi.waitFor(() => expect(applied).toHaveLength(2));
    expect(applied).toEqual(["afk-tw-afk-51-copy Standard_D8pds_v6", "afk-tw-afk-52-copy Standard_E8pds_v6"]);
    const all = await fullCopies();
    expect(reportOf(all.find((c) => c.ref === "AFK-51")!, all).size).toBe("Standard_D8pds_v6");
    expect(reportOf(all.find((c) => c.ref === "AFK-50")!, all).size).toBe("Standard_D8ps_v6");

    // Every family full: a three copy asked now waits with no apply, though a slot is free.
    await setSettingQuietly("full_copies", "{}");
    applied.length = 0;
    const full = [one(), one("Standard_D8pds_v6"), one("Standard_E8pds_v6")].map((o, i) => copy({ ...o, group: `afk-tw-afk-6${i}-copy`, ref: `AFK-6${i}`, product: product.id, holder: `session:f${i}` }));
    const three = copy({ group: "afk-tw-afk-69-copy", ref: "AFK-69", product: product.id, state: "queued", holder: "session:t", nodes: "three" });
    await setSettingQuietly("full_copies", JSON.stringify(Object.fromEntries([...full.slice(0, 2), three].map((c) => [c.group, c]))));
    expect(await startQueued()).toBe(0);
    expect(applied).toEqual([]);
  });

  it("is tried again at once on another family where Azure refuses it one, and waits once none is left", async () => {
    fullCopyDeps.sandboxOf = async () => slotted;
    fullCopyDeps.buildImages = () => new Promise(() => {});
    fullCopyDeps.destroy = async () => "";
    const refused: string[] = [];
    fullCopyDeps.apply = async (_p, _s, c) => {
      const family = ({ Standard_D8pds_v6: "StandardDpdsv6Family", Standard_E8pds_v6: "StandardEpdsv6Family", Standard_E8ps_v6: "StandardEpsv6Family" } as Record<string, string>)[c.size ?? ""] ?? "StandardDpsv6Family";
      refused.push(c.size!);
      throw Object.assign(new Error("job failed"), { output: refusal(family) });
    };
    const product = (await afk()) as { id: string };
    // Something outside afk's count holds the Dpdsv6 family, and a copy stands on Dpsv6.
    const standing = copy({ group: "afk-tw-afk-80-copy", ref: "AFK-80", product: product.id, holder: "session:s80" });
    const c = copy({ group: "afk-tw-afk-81-copy", ref: "AFK-81", product: product.id, state: "queued", holder: "session:s81" });
    await setSettingQuietly("full_copies", JSON.stringify({ [standing.group]: standing, [c.group]: c }));
    const tryOnce = async () => {
      expect(await startQueued()).toBe(1);
      await vi.waitFor(async () => expect((await fullCopies()).find((x) => x.group === c.group)!.state).toBe("queued"));
      return (await fullCopies()).find((x) => x.group === c.group)!;
    };
    const first = await tryOnce();
    expect(first.roomSkips).toEqual(["StandardDpdsv6Family"]);
    expect(Date.parse(first.nextTryAt!)).toBeLessThanOrEqual(Date.now());
    expect(first.output).toMatch(/no room in the sandbox on StandardDpdsv6Family, so it is tried again at once on Standard_E8pds_v6/);
    await tryOnce();
    const third = await tryOnce();
    expect(refused).toEqual(["Standard_D8pds_v6", "Standard_E8pds_v6", "Standard_E8ps_v6"]);
    // Dpsv6 is the standing copy's, so none is left: it waits its turn, and every family counts again.
    expect(third.roomSkips).toBeUndefined();
    expect(Date.parse(third.nextTryAt!)).toBeGreaterThan(Date.now() + 60_000);
  });

  it("costs what its size costs an hour", () => {
    const now = Date.parse("2026-11-26T12:00:00Z");
    const madeAt = new Date(now - 10 * 3600_000).toISOString();
    expect(costSoFar({ madeAt, nodes: "one" }, now)).toBe(2.6);
    expect(costSoFar({ madeAt, nodes: "one", size: "Standard_E8ps_v6" }, now)).toBe(3.3);
    expect(fullCopyLines({ g: copy({ madeAt, size: "Standard_E8pds_v6" }) }, now)[0].cost).toBe(3.8);
  });
});

describe("a copy made (AFK-3161)", () => {
  it("builds, makes, installs base, copies the images in, installs the rest, guards and reads it ready, handing its holder only what any throwaway's holder gets", async () => {
    const steps: string[] = [];
    const ADMIN = "eyJ.admin.token";
    const seal = { publicPem: "", privateKey: {} } as never;
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.buildImages = async () => (steps.push("build"), { cellId: "c", entries: [{ name: "hub", from: "release/hub", digest: "sha256:1", to: "afk/hub", tag: "t" }], output: "" });
    fullCopyDeps.apply = async () => (steps.push("apply"), { log: 'AFK-KUBECONFIG: {"cluster":"copy"}\nAFK-ADMIN: {"cluster":"copy"}\nAFK-EGRESS-LIST: {"appliance":"192.0.2.4","seen_at":1}', seal, admin: { cluster: "copy", server: "https://g.hcp.example:443", ca: "Q0E=", sealed: "s", life: 3600 } });
    const kept: unknown[] = [];
    fullCopyDeps.keepCredential = async (_g, c) => void kept.push(c);
    const handed: string[] = [];
    fullCopyDeps.handOver = async (o) => (handed.push(o.log), { lines: ["kubeconfig for copy: /afk-secrets/files/g-copy.kubeconfig"], owed: [] });
    fullCopyDeps.packInstall = async () => (steps.push("pack"), ["copy-src-a"]);
    fullCopyDeps.copyCa = async () => ({ "ca.key": "k", "ca.crt": "c" });
    fullCopyDeps.installPhase = async (_p, _s, _c, phase, o) => (steps.push(`${phase}:${o.entries.length}`), "✓");
    fullCopyDeps.copyImages = async () => void steps.push("images");
    fullCopyDeps.guard = async () => (steps.push("guard"), false);
    fullCopyDeps.ready = async () => (steps.push("ready"), null);
    const unseal = await import("../delivery/throwaway-job");
    const spy = vi.spyOn(unseal, "unseal").mockReturnValue(ADMIN);
    try {
      const product = (await afk()) as { id: string };
      const c = copy({ group: "afk-tw-afk-80-copy", ref: "AFK-80", sha: "80".repeat(20), product: product.id, state: "queued", holder: "session:s80" });
      await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
      await makeCopy(product as never, c.group);
      const after = (await fullCopies()).find((x) => x.group === c.group)!;
      expect(after.state, after.output).toBe("ready");
      // The build runs beside the apply; the install waits for both.
      expect(steps.indexOf("build")).toBeLessThan(steps.indexOf("base:1"));
      expect(steps.indexOf("base:1")).toBeGreaterThan(steps.indexOf("pack"));
      expect(steps.slice(steps.indexOf("base:1"))).toEqual(["base:1", "images", "rest:1", "guard", "ready"]);
      expect(after.metadata).toBe("lifted and put back");
      // The sandbox's egress appliance, as its apply's AFK-EGRESS-LIST line names it, for the install's way out.
      expect(after.egress).toBe("192.0.2.4");
      expect(kept).toEqual([expect.objectContaining({ server: "https://g.hcp.example:443", token: ADMIN })]);
      // The holder is handed what its apply's KUBECONFIG lines say, through handOver, and nothing it keeps names the admin token.
      expect(handed).toHaveLength(1);
      expect(JSON.stringify(after)).not.toContain(ADMIN);
      expect(JSON.stringify(reportOf(after, [after]))).not.toContain(ADMIN);
      expect(after.handed).toEqual(["kubeconfig for copy: /afk-secrets/files/g-copy.kubeconfig"]);
      // Its holder is told to end it as pinned_copy takes it.
      expect(reportOf(after, [after]).next).toContain('full: true, end: "copy"');
      // It signs in with the signIn line's file, through a relay pod in proof, which the holder's role can reach.
      expect(reportOf(after, [after]).next).toContain("sign in to its board with the signIn line's file (through a relay pod in proof");
      expect(reportOf(after, [after]).next).not.toContain("port-forward -n afk svc/afk-hub");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("what an install phase reads from its environment (AFK-3161)", () => {
  it("hands it the sandbox's egress appliance where the copy's apply named one, and nothing in its place where it didn't", () => {
    const c = copy({ group: "afk-tw-afk-81-copy", ref: "AFK-81", sha: "81".repeat(20) });
    const entries = [{ name: "hub", from: "release/hub", digest: "sha256:1", to: "afk/hub", tag: "t" }];
    expect(installEnv({ ...c, egress: "192.0.2.4" }, "g.hcp.example", entries)).toEqual({
      AFK_COPY_SHA: c.sha,
      AFK_COPY_API: "g.hcp.example",
      AFK_COPY_NODES: c.nodes,
      AFK_COPY_IMAGES: JSON.stringify(entries),
      AFK_COPY_EGRESS: "192.0.2.4",
    });
    expect(installEnv(c, "g.hcp.example", entries)).not.toHaveProperty("AFK_COPY_EGRESS");
  });
});

describe("what a copy is made from (AFK-3161)", () => {
  it("fetches only listed hosts, by https or a registry's chart, each checked against its sha256", () => {
    const sha = "0".repeat(64);
    expect(copySources(JSON.stringify([{ name: "a-1.tgz", url: "https://github.com/x/y/releases/download/v1/a-1.tgz", sha256: sha }]))).toHaveLength(1);
    expect(copySources(JSON.stringify([{ name: "g.tgz", url: "oci://docker.io/envoyproxy/gateway-helm:v1", sha256: sha }]))).toHaveLength(1);
    expect(() => copySources(JSON.stringify([{ name: "a.tgz", url: "https://evil.example/a.tgz", sha256: sha }]))).toThrow(/isn't a host/);
    expect(() => copySources(JSON.stringify([{ name: "a.tgz", url: "http://github.com/a.tgz", sha256: sha }]))).toThrow(/only https and oci/);
    expect(() => copySources(JSON.stringify([{ name: "../a.tgz", url: "https://github.com/a.tgz", sha256: sha }]))).toThrow(/plain file name/);
    expect(() => copySources(JSON.stringify([{ name: "a.tgz", url: "https://github.com/a.tgz", sha256: "abc" }]))).toThrow(/no sha256/);
  });

  it("follows a redirect only to a listed host, and refuses bytes that don't hash as named", async () => {
    const body = Buffer.from("chart");
    const sha = createHash("sha256").update(body).digest("hex");
    const get = vi.spyOn(sourceDeps, "get").mockImplementation(async (url): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> =>
      url.startsWith("https://github.com/") ? { status: 302, headers: { location: url.includes("bad") ? "https://elsewhere.example/x" : "https://release-assets.githubusercontent.com/x" }, body: Buffer.alloc(0) } : { status: 200, headers: {}, body },
    );
    try {
      expect((await fetchSources([{ name: "c.tgz", url: "https://github.com/c.tgz", sha256: sha }]))[0].body).toEqual(body);
      await expect(fetchSources([{ name: "c.tgz", url: "https://github.com/bad.tgz", sha256: sha }])).rejects.toThrow(/elsewhere\.example, which isn't a host/);
      await expect(fetchSources([{ name: "c.tgz", url: "https://github.com/c.tgz", sha256: "f".repeat(64) }])).rejects.toThrow(/hashes/);
    } finally {
      get.mockRestore();
    }
  });

  it("packs each ConfigMap's worth, a file past the limit in ordered parts", () => {
    const bins = binPack([{ name: "big.tgz", body: Buffer.alloc(1500) }, { name: "small.tgz", body: Buffer.alloc(100) }], 600);
    const names = bins.flat().map((f) => f.name).sort();
    expect(names).toEqual(["big.tgz.part0", "big.tgz.part1", "big.tgz.part2", "small.tgz"]);
    for (const bin of bins) expect(bin.reduce((n, f) => n + f.body.length, 0)).toBeLessThanOrEqual(600);
  });

  it("fills each bin to what pack admits by default, and pack takes every one (AFK-8809)", async () => {
    const bins = binPack([{ name: "big.tgz", body: Buffer.alloc(PACK_BYTES * 2 + 1) }, { name: "small.tgz", body: Buffer.alloc(100) }]);
    expect(bins.flat().map((f) => f.name).sort()).toEqual(["big.tgz.part0", "big.tgz.part1", "big.tgz.part2", "small.tgz"]);
    const made: string[] = [];
    const k: Kube = async (args, input) => (args.includes("get") ? { ok: false, code: 1, stdout: "", out: "NotFound" } : (made.push(input ?? ""), { ok: true, code: 0, stdout: "", out: "" }));
    for (const bin of bins) await pack(k, "ns", `cm-${made.length}`, "packing", async () => ({ labels: {}, binaryData: Object.fromEntries(bin.map((f) => [f.name, f.body.toString("base64")])) }));
    expect(made).toHaveLength(bins.length);
  });

  it("names every chart and manifest the install scripts pin, at their pinned versions", () => {
    const read = (p: string) => readFileSync(path.join(process.cwd(), p), "utf8");
    const pin = (file: string, name: string) => new RegExp(`^${name}=([^\\s#]+)`, "m").exec(read(file))![1];
    const base = "deploy/cluster-base/install.sh";
    const names = (JSON.parse(read("deploy/copy/sources.json")) as { name: string }[]).map((s) => s.name).sort();
    expect(names).toEqual(
      [
        `cert-manager-${pin(base, "CERT_MANAGER_VERSION")}.tgz`,
        `cloudnative-pg-${pin(base, "CNPG_CHART_VERSION")}.tgz`,
        `plugin-barman-cloud-${pin(base, "BARMAN_CLOUD_CHART_VERSION")}.tgz`,
        `external-secrets-${pin(base, "EXTERNAL_SECRETS_CHART_VERSION")}.tgz`,
        `sandbox-with-extensions-${pin(base, "AGENT_SANDBOX_VERSION")}.yaml`,
        `gateway-crds-helm-${pin(base, "ENVOY_GATEWAY_VERSION")}.tgz`,
        `gateway-helm-${pin(base, "ENVOY_GATEWAY_VERSION")}.tgz`,
        `openbao-${pin("deploy/hub/install.sh", "OPENBAO_CHART_VERSION")}.tgz`,
      ].sort(),
    );
    expect(() => copySources(read("deploy/copy/sources.json"))).not.toThrow();
  });

  it("packs the tree its install runs in ConfigMaps' worth, and that tree holds every path the install names (AFK-11047)", async () => {
    // The suite's checkout has no .git, so each path is read off disk and
    // gzipped whole, each file behind a tar header's worth of its name.
    const groups = await treeGroups(COPY_TREE, async (p) => diskTree([p]).length, async (p) => diskChildren(p));
    expect(groups.flat().sort()).toEqual([...COPY_TREE].sort());
    for (const g of groups) expect(diskTree(g).length).toBeLessThan(PACK_BYTES);
    const install = readFileSync(path.join(process.cwd(), "deploy/copy/install.sh"), "utf8");
    const named = [...install.matchAll(/\$ROOT\/(deploy\/[\w./-]+)/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(3);
    for (const p of named) expect(COPY_TREE.some((t) => p === t || p.startsWith(`${t}/`)), p).toBe(true);
  });

  it("packs a move's tree in ConfigMaps' worth, refused only once one file outgrows a map (AFK-11730)", async () => {
    // Read off disk, as the install tree's are above: the suite's checkout has no .git.
    const groups = await treeGroups(MOVE_TREE, async (p) => diskTree([p]).length, async (p) => diskChildren(p));
    expect(groups.flat().sort()).toEqual([...MOVE_TREE].sort());
    for (const g of groups) expect(diskTree(g).length).toBeLessThan(PACK_BYTES);
  });

  it("archives a move's tree past the cap as maps that the move Job unpacks file for file (AFK-11730)", async () => {
    const files: Record<string, Buffer> = {};
    for (const t of MOVE_TREE) {
      if (t.endsWith(".sh")) files[t] = randomBytes(900);
      else for (const f of ["install.sh", "chart/a.yaml", "chart/b.yaml", "chart/templates/c.yaml"]) files[`${t}/${f}`] = randomBytes(700);
    }
    const { dir, head } = repoOf(files);
    try {
      // Within the cap, the one map of the whole, as before.
      const whole = await moveTreeMaps(dir, head);
      expect(whole).toHaveLength(1);
      expect(whole[0].tree.equals(execFileSync("git", ["archive", "--format=tar.gz", head, ...MOVE_TREE], { cwd: dir }))).toBe(true);
      const limit = 4000;
      const maps = await moveTreeMaps(dir, head, limit);
      expect(maps.length).toBeGreaterThan(2);
      for (const m of maps) expect(m.tree.length).toBeLessThanOrEqual(limit);
      expect(new Set(maps.map((m) => m.name)).size).toBe(maps.length);
      for (const m of maps) expect(m.name).toMatch(/^copy-move-[0-9a-f]{16}$/);
      // Each map where the move Job mounts it, and the tree.tgz paths its script hands UNPACK.
      const job = copyMoveJob({ job: "j", namespace: "ns", group: "g", image: "i", sources: maps.map((m) => m.name), secret: "s", env: {}, script: "true" }) as {
        spec: { template: { spec: { containers: { command: string[]; volumeMounts: { name: string; mountPath: string }[] }[] } } };
      };
      const container = job.spec.template.spec.containers[0];
      for (const m of maps) expect(container.volumeMounts).toContainEqual(expect.objectContaining({ name: m.name, mountPath: `/src/${m.name}` }));
      const handed = [...container.command.join(" ").matchAll(/\/src\/(copy-move-[0-9a-f]{16})\/tree\.tgz/g)].map((x) => x[1]);
      expect(handed).toEqual(maps.map((m) => m.name));
      const tgzs = maps.map((m) => {
        const at = path.join(dir, "src", m.name);
        mkdirSync(at, { recursive: true });
        writeFileSync(path.join(at, "tree.tgz"), m.tree);
        return path.join(at, "tree.tgz");
      });
      const work = path.join(dir, "work");
      execFileSync("python3", ["-I", "-c", UNPACK, work, ...tgzs], { cwd: dir });
      const out = readdirSync(work, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(work, path.join(e.parentPath, e.name)));
      expect(out.sort()).toEqual(Object.keys(files).sort());
      for (const f of out) expect(readFileSync(path.join(work, f)).equals(files[f]), f).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("groups whole paths first-fit under the cap, a path past it as its children, and refuses a file past it alone (AFK-11047)", async () => {
    const sizes: Record<string, number> = { a: 60, b: 50, "c/x": 50, "c/y": 40, "c/z.sh": 20, d: 10 };
    const sizeOf = async (p: string) => Object.entries(sizes).filter(([k]) => k === p || k.startsWith(`${p}/`)).reduce((n, [, v]) => n + v, 0);
    const childrenOf = async (p: string) => Object.keys(sizes).filter((k) => k.startsWith(`${p}/`));
    expect(await treeGroups(["a", "b", "c", "d"], sizeOf, childrenOf, 100)).toEqual([["a", "c/y"], ["b", "c/x"], ["c/z.sh", "d"]]);
    expect(await treeGroups(["a", "b", "c", "d"], sizeOf, childrenOf, 300)).toEqual([["c", "a", "b", "d"]]);
    await expect(treeGroups(["a"], sizeOf, childrenOf, 40)).rejects.toThrow(/^a alone packs 0 KiB, more than a ConfigMap holds$/);
  });

  it("archives a tree past the cap as groups that the install Job's UNPACK puts back file for file (AFK-11047)", async () => {
    const files: Record<string, Buffer> = {};
    for (const t of COPY_TREE) {
      if (t.endsWith(".sh")) files[t] = randomBytes(900);
      else for (const f of ["install.sh", "chart/a.yaml", "chart/b.yaml", "chart/templates/c.yaml"]) files[`${t}/${f}`] = randomBytes(700);
    }
    const { dir, head } = repoOf(files);
    const limit = 4000;
    try {
      // Within the cap, the tree is the one archive of the whole, as it is today.
      const whole = await treeArchives(dir, head, COPY_TREE, 1024 * 1024);
      expect(whole).toHaveLength(1);
      expect(whole[0].equals(execFileSync("git", ["archive", "--format=tar.gz", head, ...COPY_TREE], { cwd: dir }))).toBe(true);
      const trees = await treeArchives(dir, head, COPY_TREE, limit);
      expect(trees.length).toBeGreaterThan(2);
      for (const t of trees) expect(t.length).toBeLessThanOrEqual(limit);
      const src = path.join(dir, "src");
      const maps = trees.map((t, i) => {
        const at = path.join(src, `copy-src-${i}`);
        mkdirSync(at, { recursive: true });
        writeFileSync(path.join(at, "tree.tgz"), t);
        return path.join(at, "tree.tgz");
      });
      const work = path.join(dir, "work");
      execFileSync("python3", ["-I", "-c", UNPACK, work, ...maps], { cwd: dir });
      const out = readdirSync(work, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(work, path.join(e.parentPath, e.name)));
      expect(out.sort()).toEqual(Object.keys(files).sort());
      for (const f of out) expect(readFileSync(path.join(work, f)).equals(files[f]), f).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs its install Jobs on a tools image pinned by digest, at the hub image's kubectl and helm", () => {
    const dockerfile = readFileSync(path.join(process.cwd(), "images/hub/Dockerfile"), "utf8");
    const pinned = (arg: string) => dockerfile.match(new RegExp(`^ARG ${arg}=(\\S+)$`, "m"))?.[1];
    expect(pinned("KUBECTL_VERSION")).toBe(COPY_TOOLS.kubectl);
    expect(pinned("HELM_VERSION")).toBe(COPY_TOOLS.helm);
    // alpine/k8s is tagged by its kubectl.
    expect(COPY_TOOLS_IMAGE).toMatch(new RegExp(`^alpine/k8s:${COPY_TOOLS.kubectl.slice(1).replace(/\./g, "\\.")}@sha256:[0-9a-f]{64}$`));
    const install = readFileSync(path.join(process.cwd(), "deploy/copy/install.sh"), "utf8");
    expect(install).not.toMatch(/^\s*[^#\n]*\bopenssl\b/m);
  });

  it.skipIf(!hasOpenssl)("makes a copy's CA that signs names under afk.localhost alone", async () => {
    const ca = await copyCa();
    expect(ca["ca.key"]).toMatch(/BEGIN EC PRIVATE KEY/);
    const text = execFileSync("openssl", ["x509", "-noout", "-text"], { cwd: tmpdir(), input: ca["ca.crt"], encoding: "utf8" });
    expect(text).toMatch(/CA:TRUE, pathlen:0/);
    expect(text).toMatch(/Permitted:\s*\n\s*DNS:afk\.localhost/);
    expect(text).toMatch(/Subject: CN\s*=\s*afk full copy CA/);
  });
});

describe("a copy's install pod, watched (AFK-3161)", () => {
  const pod = (scheduledStatus: string, extra: Record<string, unknown> = {}) => ({
    status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: scheduledStatus, reason: "Unschedulable", message: "0/3 nodes are available: 3 Insufficient memory." }], ...extra },
  });
  const kube = (items: unknown[]) => (async () => ({ ok: true, code: 0, out: "", stdout: JSON.stringify({ items }), stderr: "" })) as unknown as Kube;

  it("goes on once a node takes the pod", async () => {
    await expect(scheduled(kube([pod("True")]), "afk-sandbox", "copy-base-x", 0)).resolves.toBeUndefined();
  });

  it("fails a phase whose pod no node takes, saying why, rather than waiting out its deadline", async () => {
    await expect(scheduled(kube([pod("False")]), "afk-sandbox", "copy-base-x", 0)).rejects.toThrow("copy-base-x's pod wasn't placed on a node within 0 min: 0/3 nodes are available: 3 Insufficient memory.");
    await expect(scheduled(kube([]), "afk-sandbox", "copy-base-x", 0)).rejects.toThrow(/no pod was made/);
  });

  it("reports the pod as it stands where a phase fails: unplaced, waiting, or gone", async () => {
    expect(await podReport(kube([pod("False")]), "afk-sandbox", "copy-base-x")).toBe("its pod: Pending; PodScheduled=False (Unschedulable: 0/3 nodes are available: 3 Insufficient memory.)");
    const pulling = pod("True", { containerStatuses: [{ state: { waiting: { reason: "ImagePullBackOff", message: "not found" } } }] });
    expect(await podReport(kube([pulling]), "afk-sandbox", "copy-base-x")).toBe("its pod: Pending; waiting: ImagePullBackOff: not found");
    expect(await podReport(kube([]), "afk-sandbox", "copy-base-x")).toBe("its pod: none left");
  });
});

describe("a copy's install phase, waited for (AFK-3161)", () => {
  /** A Job as kubectl reads it, and its log, which grows by two lines at each read. */
  function job(state: "running" | "succeeded" | "failed", lines: string[], startedAt = new Date().toISOString()) {
    let shown = 0;
    const k = (async (args: string[]) => {
      if (args.includes("get")) return { ok: true, code: 0, out: "", stdout: `${state === "succeeded" ? 1 : ""}/${state === "failed" ? 1 : ""}/${startedAt}/`, stderr: "" };
      if (args.includes("logs")) return { ok: true, code: 0, out: "", stdout: lines.slice(0, (shown = Math.min(lines.length, shown + 2))).join("\n"), stderr: "" };
      return { ok: true, code: 0, out: "", stdout: "", stderr: "" };
    }) as unknown as Kube;
    return { k };
  }
  const LOG = ["== The copy's CA (01:34:10)", "✓ the copy's CA", "== The cluster base (01:35:02)", "Release \"cert-manager\" installed"];

  it("tells each step the install prints once, and hands back the log of one that succeeds", async () => {
    const said: string[] = [];
    const { k } = job("succeeded", LOG);
    expect(await watchPhase(k, "afk-sandbox", "copy-base-x", async (l) => void said.push(l))).toBe(LOG.slice(0, 2).join("\n"));
    // Its peak, as the copy's output keeps it (AFK-8998): this stand-in's said none.
    expect(said).toEqual(["The copy's CA (01:34:10)", "job afk-sandbox/copy-base-x said no memory peak"]);
  });

  it("fails a phase killed at its memory limit in words naming the limit, with its peak (AFK-8998)", async () => {
    const said: string[] = [];
    const pods = { items: [{ spec: { containers: [{ name: "install", resources: { limits: { memory: "512Mi" } } }] }, status: { containerStatuses: [{ name: "install", state: { terminated: { reason: "OOMKilled", exitCode: 137 } } }] } }] };
    const k = (async (args: string[]) => {
      const stdout = args.includes("pods") ? JSON.stringify(pods) : args.includes("get") ? `/1/${new Date().toISOString()}/` : args.includes("logs") ? `${LOG.join("\n")}\n[afk] held memory peak: 503316480\n[afk] memory peak: 536870912` : "";
      return { ok: true, code: 0, out: "", stdout, stderr: "" };
    }) as unknown as Kube;
    const e = (await watchPhase(k, "afk-sandbox", "copy-base-x", async (l) => void said.push(l)).catch((x: unknown) => x)) as Error;
    expect(e.message).toBe("job afk-sandbox/copy-base-x failed: it was killed at its memory limit of 512m");
    expect(said.at(-1)).toBe("job afk-sandbox/copy-base-x's memory peaked at 512m of its 512m (held 480m)");
  });

  it("reads the log of a phase still running before its Job's deadline deletes its pod", async () => {
    const said: string[] = [];
    const { k } = job("running", LOG, new Date(Date.now() - 1000).toISOString());
    const e = (await watchPhase(k, "afk-sandbox", "copy-base-x", async (l) => void said.push(l), 0).catch((x: unknown) => x)) as Error & { output: string };
    expect(e.message).toMatch(/copy-base-x was still running 0 min after it started, so its log was read before its deadline/);
    expect(e.output).toContain("== The copy's CA");
  });

  it("fails with its log where the Job failed", async () => {
    const { k } = job("failed", LOG);
    await expect(watchPhase(k, "afk-sandbox", "copy-base-x", async () => {})).rejects.toMatchObject({ message: "job afk-sandbox/copy-base-x failed", output: LOG.slice(0, 2).join("\n") });
  });
});

describe("a copy's install and guard phases, recorded (AFK-9922)", () => {
  const LOG = ["== The copy's CA (01:34:10)", "✓ the copy's CA"];
  /** A phase's Job as kubectl reads it, ended `state`, its log ending on its peak, and its container's limit. */
  const ended = (state: "succeeded" | "failed", reason?: string) => {
    const pods = { items: [{ spec: { containers: [{ name: "install", resources: { limits: { memory: "512Mi" } } }] }, status: { containerStatuses: [{ name: "install", state: { terminated: { reason, exitCode: reason ? 137 : 0 } } }] } }] };
    return (async (args: string[]) => {
      const stdout = args.includes("pods") ? JSON.stringify(pods) : args.includes("get") ? `${state === "succeeded" ? 1 : ""}/${state === "failed" ? 1 : ""}/${new Date().toISOString()}/` : args.includes("logs") ? `${LOG.join("\n")}${reason ? "" : "\n[afk] memory peak: 157286400"}` : "";
      return { ok: true, code: 0, out: "", stdout, stderr: "" };
    }) as unknown as Kube;
  };

  it("keeps each phase's peak on a call of its own once the copy's record has gone, and a failed phase's kill beside it", async () => {
    const product = (await afk()) as { id: string };
    const since = new Date(Date.now() - 1000).toISOString();
    let running: unknown[] = [null];
    let mine: unknown[] = [];
    const c = copy({ group: "afk-tw-afk-81-copy", ref: "AFK-81", product: product.id, holder: "session:s81" });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    expect(await recordedPhase(product as never, c, "base", async (said) => ((running = await holds(product, "hub-infra")), (mine = await listToolCalls(product.id, { step: c.group, state: "running" })), watchPhase(ended("succeeded"), "afk-sandbox", "copy-base-81", said)))).toBe(`${LOG.join("\n")}\n[afk] memory peak: 157286400`);
    const killed = await recordedPhase(product as never, c, "guard", (said) => watchPhase(ended("failed", "OOMKilled"), "afk-sandbox", "copy-guard-81", said)).catch((e: unknown) => e as Error);
    expect((killed as Error).message).toBe("job afk-sandbox/copy-guard-81 failed: it was killed at its memory limit of 512m");
    // What each line said still reaches the copy's own output.
    expect((await fullCopies()).find((x) => x.group === c.group)!.output).toContain("job afk-sandbox/copy-base-81's memory peaked at 150m of its 512m");
    await setSettingQuietly("full_copies", "{}");
    // On the copy's own group, never the sandbox's step: a phase running holds no delivery to hub-infra, and its end wakes no Promote there.
    expect(running).toEqual([]);
    expect(mine).toHaveLength(1);
    expect(await callsEndedSince(product.id, "hub-infra", since)).toEqual([]);
    expect(await callsEndedSince(product.id, c.group, since)).toHaveLength(2);
    const calls = (await listToolCalls(product.id, { tool: COPY_PHASE_TOOL })).sort((a, b) => String(b.args.phase).localeCompare(String(a.args.phase)));
    expect(calls.map((x) => [x.step, x.job, x.sessionId, x.args, x.command, x.state])).toEqual([
      [c.group, "afk", "s81", { phase: "install-base", name: "copy", for: "session:s81" }, [COPY_PHASE_TOOL, "phase=install-base", `full-copy=${c.group}`], "ok"],
      [c.group, "afk", "s81", { phase: "guard", name: "copy", for: "session:s81" }, [COPY_PHASE_TOOL, "phase=guard", `full-copy=${c.group}`], "failed"],
    ]);
    expect(calls[0].output).toBe("job afk-sandbox/copy-base-81's memory peaked at 150m of its 512m");
    expect(calls[1].output).toBe(`job afk-sandbox/copy-guard-81 said no memory peak\njob afk-sandbox/copy-guard-81 failed: it was killed at its memory limit of 512m\n${LOG.join("\n")}`);
  });
});

describe("a copy's line on the Cells card (AFK-3161)", () => {
  it("names its todo, its holder, how far it has got, its age and its cost so far", () => {
    const now = Date.parse("2026-11-13T12:00:00Z");
    const lines = fullCopyLines(
      {
        a: copy({ ref: "AFK-2", madeAt: new Date(now - 2 * 3600_000).toISOString(), requestedAt: "2026-11-13T09:00:00Z" }),
        b: copy({ ref: "AFK-3", name: "verify", nodes: "three", state: "queued", requestedAt: "2026-11-13T10:00:00Z" }),
      },
      now,
    );
    expect(lines).toEqual([
      { ref: "AFK-2", holder: "Do", state: "ready", hours: 2, cost: 0.52 },
      { ref: "AFK-3", holder: "Verify", state: "queued", hours: null, cost: 0 },
    ]);
    expect(costSoFar({ madeAt: new Date(now - 3 * 3600_000).toISOString(), nodes: "three" }, now)).toBe(1.14);
  });
});

describe("a copy's board sign-in (AFK-3161)", () => {
  it("mints a password for each copy, hands it into base beside the CA, writes it for its holder on each call and withdraws it at the end", async () => {
    const seal = { publicPem: "", privateKey: {} } as never;
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.buildImages = async () => ({ cellId: "c", entries: [{ name: "hub", from: "release/hub", digest: "sha256:1", to: "afk/hub", tag: "t" }], output: "" });
    fullCopyDeps.apply = async () => ({ log: "", seal, admin: { cluster: "copy", server: "https://g.hcp.example:443", ca: "Q0E=", key: "k", sealed: "s", life: 3600 } });
    const kept: { signIn?: string }[] = [];
    fullCopyDeps.keepCredential = async (_g, c) => void kept.push(c);
    fullCopyDeps.handOver = async () => ({ lines: [], owed: [] });
    fullCopyDeps.packInstall = async () => [];
    fullCopyDeps.copyCa = async () => ({ "ca.key": "k", "ca.crt": "c" });
    fullCopyDeps.installPhase = async () => "✓";
    fullCopyDeps.copyImages = async () => {};
    fullCopyDeps.guard = async () => true;
    fullCopyDeps.ready = async () => null;
    const unseal = await import("../delivery/throwaway-job");
    const spy = vi.spyOn(unseal, "unseal").mockReturnValue("eyJ.admin.token");
    try {
      const product = (await afk()) as { id: string };
      for (const n of ["81", "82"]) {
        const c = copy({ group: `afk-tw-afk-${n}-copy`, ref: `AFK-${n}`, sha: n.repeat(20), product: product.id, state: "queued", holder: `session:s${n}` });
        await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
        await makeCopy(product as never, c.group);
      }
      // One for each copy, never the same twice, and never in the record or the report.
      expect(kept.map((c) => c.signIn)).toEqual([expect.stringMatching(/^[\w-]{24}$/), expect.stringMatching(/^[\w-]{24}$/)]);
      expect(kept[0].signIn).not.toBe(kept[1].signIn);
      const after = (await fullCopies())[0];
      expect(JSON.stringify(after)).not.toContain(kept[1].signIn!);
      expect(JSON.stringify(reportOf(after, [after]))).not.toContain(kept[1].signIn!);
    } finally {
      spy.mockRestore();
    }
    expect(boardSignInFile("afk-tw-afk-82-copy")).toBe("afk-tw-afk-82-copy-board.password");
    expect(await handBoardSignIn("afk-tw-afk-82-copy", "part:train")).toMatch(/only a session/);
    // base reads it beside the CA, and the holder gets it as a file, on each call, its words naming the file alone.
    fullCopyDeps.credentialOf = async () => ({ server: "https://g.hcp.example:443", ca: "", token: "t", expires: "", signIn: kept[1].signIn });
    expect(await baseFiles("afk-tw-afk-82-copy")).toEqual({ "ca.key": "k", "ca.crt": "c", "dex-password": kept[1].signIn });
    const put: [string, string, string][] = [];
    fullCopyDeps.putFile = async (session, name, content) => (put.push([session, name, content]), { path: `/afk-secrets/files/${name}` });
    for (let i = 0; i < 2; i++) expect(await handBoardSignIn("afk-tw-afk-82-copy", "session:s82")).toBe("board sign-in: admin@afk.localhost, with the password in /afk-secrets/files/afk-tw-afk-82-copy-board.password (mode 600, this copy's alone, gone at its end)");
    expect(put).toEqual([0, 1].map(() => ["s82", "afk-tw-afk-82-copy-board.password", kept[1].signIn]));
    // A copy made before afk minted one hands base the CA alone, and its holder nothing.
    fullCopyDeps.credentialOf = async () => ({ server: "", ca: "", token: "t", expires: "" });
    expect(await baseFiles("g")).toEqual({ "ca.key": "k", "ca.crt": "c" });
    expect(await handBoardSignIn("g", "session:s82")).toMatch(/minted none/);
  });
});

describe("a copy the hub restarted under (AFK-9985)", () => {
  let made = 0;
  /** A copy a lifetime before was making, with stand-ins for every step, recording which ran: each at a commit of its own, as buildOnce keeps a commit's build. */
  async function restarted(o: Partial<FullCopy>, left: Awaited<ReturnType<typeof fullCopyDeps.leftBehind>>) {
    const steps: string[] = [];
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.leftBehind = async () => (steps.push("left"), left);
    fullCopyDeps.buildImages = async () => (steps.push("build"), { cellId: "c", entries: [{ name: "hub", from: "release/hub", digest: "sha256:1", to: "afk/hub", tag: "t" }], output: "" });
    fullCopyDeps.apply = async () => {
      throw new Error("a copy taken up again is never applied again");
    };
    fullCopyDeps.destroy = async (_p, _s, c) => (steps.push(`destroy:${c.group}`), "AFK-DELETED: x");
    fullCopyDeps.packInstall = async () => (steps.push("pack"), ["copy-src-a"]);
    fullCopyDeps.installPhase = async (_p, _s, _c, phase, o) => (steps.push(`${phase}:${o.entries.length}`), "✓");
    fullCopyDeps.copyImages = async () => void steps.push("images");
    fullCopyDeps.guard = async () => (steps.push("guard"), true);
    fullCopyDeps.ready = async () => (steps.push("ready"), null);
    const product = (await afk()) as { id: string };
    const c = copy({ group: "afk-tw-afk-90-copy", ref: "AFK-90", sha: (++made).toString(16).padStart(40, "9"), product: product.id, madeAt: new Date().toISOString(), ...o });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    await resumeCopy(product as never, c.group);
    return { steps, after: (await fullCopies()).find((x) => x.group === c.group)! };
  }

  it("goes on from the step its record names, waiting out what the lifetime before left first", async () => {
    const { steps, after } = await restarted({ state: "installing", step: "copying images" }, null);
    expect(after.state, after.output).toBe("ready");
    expect(steps).toEqual(["left", "pack", "build", "images", "rest:1", "guard", "ready"]);
    expect(after.output).toContain('taken up again at "copying images"');
  });

  it("counts a phase the lifetime before left, done, as done, and goes on from the step after it", async () => {
    const base = await restarted({ state: "installing", step: "installing: base" }, { phase: "base", ok: true, output: "✓" });
    expect(base.steps).toEqual(["left", "pack", "build", "images", "rest:1", "guard", "ready"]);
    const rest = await restarted({ state: "installing", step: "installing: rest" }, { phase: "rest", ok: true, output: "✓" });
    expect(rest.steps).toEqual(["left", "guard", "ready"]);
    expect(rest.after.state).toBe("ready");
    // A base Job older than the step it reached is no reason to go back.
    const older = await restarted({ state: "installing", step: "installing: rest" }, { phase: "base", ok: true, output: "✓" });
    expect(older.steps).toEqual(["left", "pack", "build", "rest:1", "guard", "ready"]);
  });

  it("fails where the phase the lifetime before left failed, with that phase's output", async () => {
    const { steps, after } = await restarted({ state: "installing", step: "installing: base" }, { phase: "base", ok: false, output: "helm: timed out waiting for zot" });
    expect(after.state).toBe("failed");
    expect(after.output).toContain("base phase failed while the hub restarted");
    expect(after.output).toContain("helm: timed out waiting for zot");
    expect(steps).toEqual(["left"]);
  });

  it("goes back in the queue at its place, its group deleted and its key cleared, where the hub restarted during an apply that made nothing it can go on with", async () => {
    const forgot: string[] = [];
    fullCopyDeps.forgetCredential = async (g) => void forgot.push(g);
    // No key kept, as before AFK-10084 or once the credential replaced it.
    fullCopyDeps.sealOf = async () => null;
    const { steps, after } = await restarted({ state: "making", step: "making the cluster", madeAt: undefined, requestedAt: new Date(5).toISOString() }, null);
    expect(steps).toEqual(["left", "destroy:afk-tw-afk-90-copy"]);
    expect(after.state).toBe("queued");
    expect(after.requestedAt).toBe(new Date(5).toISOString());
    // The destroy freed what its apply held, so the queue, it included, is tried in its turns (AFK-10563).
    expect(after.roomFreedAt).toEqual(expect.any(String));
    expect(after.output).toContain("made again from its place in the queue");
    expect(forgot).toEqual(["afk-tw-afk-90-copy"]);
    // A key kept, but an apply that failed: the same.
    const seal = sealKey();
    fullCopyDeps.sealOf = async () => seal.privateKey;
    fullCopyDeps.appliedLog = async () => null;
    const failed = await restarted({ state: "making", step: "making the cluster", madeAt: undefined }, null);
    expect(failed.steps).toEqual(["left", "destroy:afk-tw-afk-90-copy"]);
    expect(failed.after.state).toBe("queued");
    expect(forgot).toHaveLength(2);
  });

  it("goes on with what its apply made where the apply ended after the hub restarted, its key read back from OpenBao and replaced there by the credential (AFK-10084)", async () => {
    const kv = new Map<string, Record<string, string>>();
    const jwtKey = path.join(tmpDir(), "jwt.pem");
    writeFileSync(jwtKey, sealKey().privateKey.export({ type: "pkcs8", format: "pem" }));
    setOpenBaoConfigForTests({ addr: "http://bao.test", scope: "board", key: jwtKey });
    setOpenBaoFetchForTests(fakeBao(kv));
    try {
      const group = "afk-tw-afk-90-copy";
      const seal = sealKey();
      // What applyCopy keeps before its Job starts.
      await real.keepSeal(group, seal.privateKey);
      expect(Object.keys(kv.get(`afk/copies/${group}`)!)).toEqual(["seal"]);
      const ADMIN = "eyJ.admin.token";
      const sealed = publicEncrypt({ key: seal.publicPem, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(ADMIN)).toString("base64");
      fullCopyDeps.sealOf = real.sealOf;
      fullCopyDeps.keepCredential = real.keepCredential;
      fullCopyDeps.appliedLog = async () => `AFK-KUBECONFIG: {"cluster":"copy"}\nAFK-ADMIN: ${JSON.stringify({ cluster: "copy", server: "https://g.hcp.example:443", ca: "Q0E=", sealed, life: 3600 })}\nApply complete!`;
      const handed: string[] = [];
      fullCopyDeps.handOver = async (o) => (handed.push(o.seal.privateKey.asymmetricKeyType ?? ""), { lines: ["kubeconfig for copy"], owed: [] });
      fullCopyDeps.destroy = async () => {
        throw new Error("a copy whose apply made its cluster is never destroyed to be made again");
      };
      const { steps, after } = await restarted({ state: "making", step: "making the cluster", madeAt: undefined }, null);
      expect(after.state, after.output).toBe("ready");
      expect(steps).toEqual(["left", "pack", "build", "base:1", "images", "rest:1", "guard", "ready"]);
      expect(after.output).toContain("which has since made the cluster");
      expect(after.api).toBe("g.hcp.example");
      expect(after.handed).toEqual(["kubeconfig for copy"]);
      expect(handed).toEqual(["rsa"]);
      // The credential replaced the key at its path, and nothing the record keeps names either.
      const kept = kv.get(`afk/copies/${group}`)!;
      expect(kept.token).toBe(ADMIN);
      expect(kept.seal).toBeUndefined();
      expect(JSON.stringify(after)).not.toContain(ADMIN);
      expect(JSON.stringify(after)).not.toContain("PRIVATE KEY");
    } finally {
      setOpenBaoConfigForTests(undefined);
      setOpenBaoFetchForTests(null);
    }
  });

  it("reads the log of the newest apply the lifetime before left, only where it succeeded (AFK-10084)", async () => {
    const g = "afk-tw-afk-93-copy";
    const ok = (stdout: string) => ({ ok: true, code: 0, out: "", stdout, stderr: "" });
    const asked: string[][] = [];
    const k = (state: string) =>
      (async (args: string[]) => {
        asked.push(args);
        if (args.includes("jobs")) return ok(JSON.stringify({ items: [{ metadata: { name: "tw-apply-g-2", creationTimestamp: "2026-11-24T10:20:00Z" } }, { metadata: { name: "tw-apply-g-1", creationTimestamp: "2026-11-24T10:00:00Z" } }] }));
        if (args.includes("job")) return ok(state);
        if (args.includes("logs")) return ok(`AFK-ADMIN: {} from ${args.at(-1)}`);
        return ok("");
      }) as unknown as Kube;
    expect(await appliedIn(k(`1//2026-11-24T10:20:00Z/`), "afk-sandbox", g)).toBe("AFK-ADMIN: {} from job/tw-apply-g-2");
    expect(asked[0]).toContain(`afk.dev/group=${g},afk.dev/throwaway=apply`);
    expect(await appliedIn(k(`/1/2026-11-24T10:20:00Z/`), "afk-sandbox", g)).toBeNull();
    const none = (async (args: string[]) => ok(args.includes("jobs") ? JSON.stringify({ items: [] }) : "")) as unknown as Kube;
    expect(await appliedIn(none, "afk-sandbox", g)).toBeNull();
  });

  it("is taken up by the clock rather than ended, and only once however often the clock comes", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    let release = () => {};
    let lefts = 0;
    fullCopyDeps.leftBehind = async () => (lefts++, await new Promise<void>((res) => (release = res)), null);
    const destroyed: string[] = [];
    fullCopyDeps.destroy = async (_p, _s, c) => (destroyed.push(c.group), "");
    fullCopyDeps.packInstall = async () => [];
    fullCopyDeps.buildImages = async () => ({ cellId: "c", entries: [], output: "" });
    fullCopyDeps.installPhase = async () => "✓";
    fullCopyDeps.copyImages = async () => {};
    fullCopyDeps.guard = async () => true;
    fullCopyDeps.ready = async () => null;
    const product = (await afk()) as { id: string };
    const c = copy({ group: "afk-tw-afk-91-copy", ref: "AFK-91", sha: "91".repeat(20), product: product.id, state: "installing", step: "installing: rest", madeAt: new Date().toISOString(), holder: "part:release-train" as never });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    expect(await sweepFullCopies()).toBe(0);
    expect(await sweepFullCopies()).toBe(0);
    await vi.waitFor(() => expect(lefts).toBe(1));
    release();
    await vi.waitFor(async () => expect((await fullCopies())[0].state).toBe("ready"));
    expect(lefts).toBe(1);
    expect(destroyed).toEqual([]);
  });

  it("waits out what the lifetime before left in the sandbox, deletes each run's credential, and hands back the newest phase", async () => {
    const poll = process.env.AFK_DELIVERY_JOB_POLL_MS;
    process.env.AFK_DELIVERY_JOB_POLL_MS = "1";
    const reads: Record<string, number> = {};
    const deleted: string[] = [];
    const g = "afk-tw-afk-92-copy";
    const items = (xs: object[]) => JSON.stringify({ items: xs });
    const k = (async (args: string[]) => {
      const ok = (stdout: string) => ({ ok: true, code: 0, out: "", stdout, stderr: "" });
      if (args.includes("jobs")) {
        const selector = args[args.indexOf("-l") + 1];
        if (selector === `afk.dev/group=${g}`) return ok(items([{ metadata: { name: "tw-apply-g-1" }, status: { active: 1 } }, { metadata: { name: "tw-plan-g-0" }, status: {} }]));
        return ok(items([
          { metadata: { name: "copy-rest-g-2", creationTimestamp: "2026-11-24T10:20:00Z", labels: { "afk.dev/copy-phase": "rest" } }, status: { active: 1 } },
          { metadata: { name: "copy-base-g-1", creationTimestamp: "2026-11-24T10:00:00Z", labels: { "afk.dev/copy-phase": "base" } }, status: {} },
        ]));
      }
      if (args.includes("job")) {
        const name = args[args.indexOf("job") + 1];
        const n = (reads[name] = (reads[name] ?? 0) + 1);
        // Each still running at its first read, ended by its next.
        return ok(n < 2 && name !== "copy-base-g-1" ? `//${new Date().toISOString()}/` : `1//${new Date().toISOString()}/`);
      }
      if (args.includes("logs")) return ok("== OpenBao\n✓ the cell");
      if (args.includes("delete")) return (deleted.push(args[args.indexOf("secret") + 1]), ok(""));
      return ok(items([]));
    }) as unknown as Kube;
    try {
      const left = await leftIn(k, "afk-sandbox", g);
      expect(left).toMatchObject({ phase: "rest", ok: true });
      expect(left!.output).toContain("✓ the cell");
      expect(reads["tw-apply-g-1"]).toBe(2);
      expect(reads["tw-plan-g-0"]).toBeUndefined();
      expect(deleted.sort()).toEqual(["copy-base-g-1-credential", "copy-rest-g-2-credential"]);
    } finally {
      if (poll === undefined) delete process.env.AFK_DELIVERY_JOB_POLL_MS;
      else process.env.AFK_DELIVERY_JOB_POLL_MS = poll;
    }
  });

  it("names every step the install's record moves through", () => {
    expect(INSTALL_STEPS).toEqual(["packing the install", "building images", "installing: base", "copying images", "installing: rest", "guarding"]);
  });
});

describe("a run's credential a restart left (AFK-10304)", () => {
  const items = (xs: object[]) => JSON.stringify({ items: xs });
  const ok = (stdout: string) => ({ ok: true, code: 0, out: stdout, stdout, stderr: "" });
  /** The sandbox runner's namespace as kubectl reads it: the copies' Jobs, and the Secrets still there, deleted by name alone. */
  function sandboxNs(jobs: object[], secrets: string[]) {
    const there = new Set(secrets);
    const calls: string[][] = [];
    const k = (async (args: string[]) => {
      calls.push(args);
      if (args.includes("get") && args.includes("jobs")) return ok(items(jobs));
      if (args.includes("delete") && args.includes("secret") && !args.includes("-l")) {
        const name = args[args.indexOf("secret") + 1];
        return ok(there.delete(name) ? `secret "${name}" deleted` : "");
      }
      return { ok: false, code: 1, out: "Forbidden", stdout: "", stderr: "Forbidden" };
    }) as unknown as Kube;
    return { k, calls, there };
  }
  const job = (name: string, group: string, status: object) => ({ metadata: { name, labels: { "afk.dev/copy-install": group, "afk.dev/copy-phase": "move" } }, status });

  it("deletes the Secret of each ended run this lifetime doesn't hold, once, through the Jobs alone, and tells only what was there", async () => {
    const ns = sandboxNs(
      [job("copy-move-keys-a-1", "g-a", { succeeded: 1 }), job("copy-move-export-b-1", "g-b", { failed: 1 }), job("copy-move-import-c-1", "g-c", { active: 1 }), job("copy-move-nightly-d-1", "g-d", { succeeded: 1 })],
      ["copy-move-keys-a-1-credential", "copy-move-import-c-1-credential", "copy-move-nightly-d-1-credential"],
    );
    const swept = new Set<string>();
    const left = await leftSecretsIn(ns.k, "afk-sandbox", new Set(["copy-move-nightly-d-1-credential"]), swept);
    expect(left).toEqual([{ group: "g-a", secret: "copy-move-keys-a-1-credential", job: "succeeded" }]);
    // The failed run's Secret was gone already; the running one's and the held one's stay.
    expect([...ns.there].sort()).toEqual(["copy-move-import-c-1-credential", "copy-move-nightly-d-1-credential"]);
    // Never a list of Secrets, which the deliverer's Role refuses.
    expect(ns.calls.filter((c) => c.includes("secrets") || c.includes("-l") && c.includes("secret"))).toEqual([]);
    // The next tick: the held run let go of its Secret without deleting it, and only that one is tried.
    const deletes = ns.calls.filter((c) => c.includes("delete")).length;
    expect(await leftSecretsIn(ns.k, "afk-sandbox", new Set(), swept)).toEqual([{ group: "g-d", secret: "copy-move-nightly-d-1-credential", job: "succeeded" }]);
    expect(ns.calls.filter((c) => c.includes("delete")).length - deletes).toBe(1);
    expect(await leftSecretsIn(ns.k, "afk-sandbox", new Set(), swept)).toEqual([]);
    expect(ns.calls.filter((c) => c.includes("delete")).length - deletes).toBe(1);
  });

  it("says each deletion in its copy's output as well as the log", async () => {
    const c = copy({ group: "afk-tw-afk-95-copy", output: "ready" });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    await tellLeftSecrets([{ group: c.group, secret: "copy-move-keys-95-1-credential", job: "failed" }]);
    expect((await fullCopies())[0].output).toBe("ready\ncopy-move-keys-95-1-credential, a run's credential a lifetime before a restart left, is deleted: its Job failed");
  });

  it("deletes every run's Secret of a copy at its end, whichever lifetime ran it and however it stands", async () => {
    const ns = sandboxNs([job("copy-base-e-1", "g-e", { succeeded: 1 }), job("copy-move-keys-e-2", "g-e", { active: 1 })], ["copy-base-e-1-credential", "copy-move-keys-e-2-credential", "other-credential"]);
    await endSecretsIn(ns.k, "afk-sandbox", "g-e");
    expect(ns.calls.find((c) => c.includes("jobs"))).toContain("afk.dev/copy-install=g-e");
    expect([...ns.there]).toEqual(["other-credential"]);
  });

  it("sweeps each sandbox a copy is in at the clock's tick", async () => {
    const products: string[] = [];
    fullCopyDeps.leftSecrets = async (p) => (products.push((p as { id: string }).id), 0);
    const product = (await afk()) as { id: string };
    const a = copy({ group: "afk-tw-afk-96-copy", product: product.id, holder: "part:release-train" as never });
    const b = copy({ group: "afk-tw-afk-96-copy2", product: product.id, holder: "part:release-train" as never });
    await setSettingQuietly("full_copies", JSON.stringify({ [a.group]: a, [b.group]: b }));
    await sweepFullCopies();
    expect(products).toEqual([product.id]);
  });
});

describe("a run's credential the store names (AFK-10342)", () => {
  const ok = (stdout: string) => ({ ok: true, code: 0, out: stdout, stdout, stderr: "" });
  const no = (out: string) => ({ ok: false, code: 1, out, stdout: "", stderr: out });
  /**
   * The sandbox runner's namespace as kubectl reads it: its Jobs by name, as
   * readJob reads one, and the Secrets still there, made and deleted by name
   * alone. A Job named in `unreadable` can't be read.
   */
  function sandboxNs(jobs: Record<string, "running" | "succeeded" | "failed">, secrets: string[], unreadable: string[] = []) {
    const there = new Set(secrets);
    const calls: string[][] = [];
    const k = (async (args: string[], input?: string) => {
      calls.push(args);
      if (args.includes("get") && args.includes("jobs")) return ok(JSON.stringify({ items: [] }));
      if (args.includes("get") && args.includes("job")) {
        const name = args[args.indexOf("job") + 1];
        if (unreadable.includes(name)) return no("Unable to connect to the server: dial tcp: i/o timeout");
        const state = jobs[name];
        if (!state) return no(`Error from server (NotFound): jobs.batch "${name}" not found`);
        return ok(state === "succeeded" ? "1///" : state === "failed" ? "/1//" : "///");
      }
      if (args.includes("delete") && args.includes("secret") && !args.includes("-l")) {
        const name = args[args.indexOf("secret") + 1];
        return ok(there.delete(name) ? `secret "${name}" deleted` : "");
      }
      if (args.includes("delete") && args.includes("networkpolicy")) return ok("");
      if (args[0] === "create" && JSON.parse(input ?? "{}").kind === "Secret") return there.add(JSON.parse(input!).metadata.name), ok("created");
      return no("Forbidden");
    }) as unknown as Kube;
    return { k, calls, there };
  }
  const standIn = (k: Kube) => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.kubeAs = (async (_spec: unknown, fn: (k: Kube) => Promise<unknown>) => fn(k)) as never;
  };

  it("names a run's Secret in the store before it makes it, held, and clears the row once it deletes it", async () => {
    const product = (await afk()) as { id: string };
    const c = copy({ group: "afk-tw-afk-97-copy", ref: "AFK-97", product: product.id });
    const ns = sandboxNs({}, []);
    const atMaking: { rows: Awaited<ReturnType<typeof copySecretRows>>; held: string[] }[] = [];
    const k = (async (args: string[], input?: string) => {
      if (args[0] === "apply") return ok("networkpolicy configured");
      if (args[0] === "create" && JSON.parse(input!).kind === "Secret") atMaking.push({ rows: await copySecretRows(), held: [...heldSecrets()] });
      // The Job is refused, so the run fails after its Secret is made.
      if (args[0] === "create" && JSON.parse(input!).kind === "Job") return no("jobs.batch is forbidden");
      return (ns.k as unknown as (a: string[], i?: string) => Promise<unknown>)(args, input);
    }) as unknown as Kube;
    standIn(k);
    fullCopyDeps.credentialOf = async () => ({ server: "https://127.0.0.1:443", ca: "Q0E=", token: "t", expires: "" });
    const run = runOnCopy(product as never, sandbox, c, "move-keys", { "archive.key": "k" }, (job, secret) => ({ kind: "Job", metadata: { name: job }, spec: { secret } }));
    await expect(run).rejects.toThrow(/starting copy-move-keys-afk-97-copy-\d+ failed: jobs.batch is forbidden/);
    expect(atMaking).toHaveLength(1);
    const [[secret, row]] = Object.entries(atMaking[0].rows);
    expect(secret).toMatch(/^copy-move-keys-afk-97-copy-\d{10}-credential$/);
    expect(row).toMatchObject({ product: product.id, group: c.group, job: secret.replace(/-credential$/, "") });
    expect(Date.now() - Date.parse(row.at)).toBeLessThan(60_000);
    expect(atMaking[0].held).toContain(secret);
    // Deleted, its row cleared, and no longer held.
    expect([...ns.there]).toEqual([]);
    expect(await copySecretRows()).toEqual({});
    expect(heldSecrets().has(secret)).toBe(false);
  });

  it("deletes, at the clock's tick, the Secret of each row this lifetime doesn't hold whose Job has ended or never came, and clears its row", async () => {
    const product = (await afk()) as { id: string };
    const now = Date.now();
    const at = (ms: number) => new Date(now - ms).toISOString();
    // As a lifetime before stored them, as text: no copy of these groups is recorded any more but one.
    const stored = `{
      "copy-move-keys-a-1-credential": {"product": "${product.id}", "group": "afk-tw-afk-98-copy", "job": "copy-move-keys-a-1", "at": "${at(COPY_SECRET_MARGIN_MS + 60_000)}"},
      "copy-move-export-b-1-credential": {"product": "${product.id}", "group": "afk-tw-afk-98-copy2", "job": "copy-move-export-b-1", "at": "${at(60_000)}"},
      "copy-base-c-1-credential": {"product": "${product.id}", "group": "afk-tw-afk-98-copy", "job": "copy-base-c-1", "at": "${at(3_600_000)}"},
      "copy-rest-d-1-credential": {"product": "${product.id}", "group": "afk-tw-afk-98-copy", "job": "copy-rest-d-1", "at": "${at(3_600_000)}"},
      "copy-guard-e-1-credential": {"product": "${product.id}", "group": "afk-tw-afk-98-copy", "job": "copy-guard-e-1", "at": "${at(3_600_000)}"},
      "copy-move-import-f-1-credential": {"product": "${product.id}", "group": "afk-tw-afk-98-copy", "job": "copy-move-import-f-1", "at": "${at(3_600_000)}"},
      "copy-move-nightly-g-1-credential": {"product": "${product.id}", "group": "afk-tw-afk-98-copy", "job": "copy-move-nightly-g-1", "at": "${at(3_600_000)}"}
    }`;
    await setSettingQuietly("full_copy_secrets", stored);
    const c = copy({ group: "afk-tw-afk-98-copy", ref: "AFK-98", product: product.id, holder: "part:release-train" as never, output: "ready" });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    const ns = sandboxNs(
      { "copy-base-c-1": "succeeded", "copy-rest-d-1": "running", "copy-move-import-f-1": "failed" },
      ["copy-move-keys-a-1-credential", "copy-move-export-b-1-credential", "copy-base-c-1-credential", "copy-rest-d-1-credential", "copy-guard-e-1-credential", "copy-move-nightly-g-1-credential"],
      ["copy-guard-e-1"],
    );
    standIn(ns.k);
    heldSecrets().add("copy-move-nightly-g-1-credential");
    try {
      await sweepFullCopies(now);
    } finally {
      heldSecrets().delete("copy-move-nightly-g-1-credential");
    }
    // Gone: the lifetime cut off between the two creates (no Job, past the margin), the ended runs.
    expect([...ns.there].sort()).toEqual(["copy-guard-e-1-credential", "copy-move-export-b-1-credential", "copy-move-nightly-g-1-credential", "copy-rest-d-1-credential"]);
    // Kept: one whose Job may still be coming, one whose Job runs, one whose Job can't be read, and the one this lifetime holds, never read.
    expect(Object.keys(await copySecretRows()).sort()).toEqual(["copy-guard-e-1-credential", "copy-move-export-b-1-credential", "copy-move-nightly-g-1-credential", "copy-rest-d-1-credential"]);
    expect(ns.calls.some((a) => a.includes("copy-move-nightly-g-1") || a.includes("copy-move-nightly-g-1-credential"))).toBe(false);
    // Never a list of Secrets, which the deliverer's Role refuses.
    expect(ns.calls.filter((a) => a.includes("secrets") || (a.includes("secret") && a.includes("-l")))).toEqual([]);
    expect((await fullCopies())[0].output.split("\n").slice(1)).toEqual([
      "copy-move-keys-a-1-credential, a run's credential a lifetime before a restart left, is deleted: no Job of it is there",
      "copy-base-c-1-credential, a run's credential a lifetime before a restart left, is deleted: its Job succeeded",
    ]);
  });

  it("deletes every Secret the store names for a copy at its end, clearing the rows no run here holds", async () => {
    const product = (await afk()) as { id: string };
    const c = copy({ group: "afk-tw-afk-99-copy", ref: "AFK-99", product: product.id, state: "failed" });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    const row = (group: string, job: string) => ({ product: product.id, group, job, at: new Date().toISOString() });
    await setSettingQuietly(
      "full_copy_secrets",
      JSON.stringify({ "copy-base-h-1-credential": row(c.group, "copy-base-h-1"), "copy-move-keys-h-2-credential": row(c.group, "copy-move-keys-h-2"), "copy-base-i-1-credential": row("afk-tw-afk-99-copy2", "copy-base-i-1") }),
    );
    const ns = sandboxNs({}, ["copy-base-h-1-credential", "copy-move-keys-h-2-credential", "copy-base-i-1-credential"]);
    standIn(ns.k);
    fullCopyDeps.destroy = async () => "AFK-DELETED: x";
    fullCopyDeps.endInSandbox = real.endInSandbox;
    // A run here between its row and its Secret, or its own delete: its Secret goes, its row stays for that run to clear.
    heldSecrets().add("copy-move-keys-h-2-credential");
    try {
      expect(await endFullCopy(product as never, c.group, "it has sat failed for 5 minutes")).toBe(true);
    } finally {
      heldSecrets().delete("copy-move-keys-h-2-credential");
    }
    expect([...ns.there]).toEqual(["copy-base-i-1-credential"]);
    expect(Object.keys(await copySecretRows()).sort()).toEqual(["copy-base-i-1-credential", "copy-move-keys-h-2-credential"]);
  });
});

describe("the commit a full copy is asked for at (AFK-9986)", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@app.localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@app.localhost" } }).trim();

  /** afk's bare repo on afk's remote, with a commit on main and one on AFK-1's own branch; `land` adds one to main. */
  function aRepo() {
    const product = { id: "p", slug: `afk-${randomUUID()}` } as never;
    const bare = bareRepoPath((product as { slug: string }).slug, "afk");
    mkdirSync(path.dirname(bare), { recursive: true });
    git(path.dirname(bare), "init", "--quiet", "--bare", "--initial-branch=main", bare);
    const work = mkdtempSync(path.join(tmpdir(), "afk-9986-"));
    git(work, "clone", "--quiet", bare, "w");
    const dir = path.join(work, "w");
    const commit = (to: string) => {
      writeFileSync(path.join(dir, "f"), `${randomUUID()}\n`);
      git(dir, "add", "f");
      git(dir, "commit", "--quiet", "-m", "c");
      git(dir, "push", "--quiet", "origin", `HEAD:${to}`);
      return git(dir, "rev-parse", "HEAD");
    };
    const first = commit("main");
    const branch = commit("s/AFK-1/b");
    git(dir, "reset", "--quiet", "--hard", first);
    return { product, first, branch, land: () => commit("main"), done: () => rmSync(work, { recursive: true, force: true }) };
  }

  it("keeps a held copy that is on main while its holder asks for main, and says where main is now", async () => {
    const r = aRepo();
    const held = copy({ sha: r.first });
    expect(await commitFor(r.product, "main", "AFK-1", held)).toEqual({ sha: r.first });
    const head = r.land();
    expect(await commitFor(r.product, "main", "AFK-1", held)).toEqual({ sha: r.first, main: head });
    expect(await commitFor(r.product, "refs/heads/main", "AFK-1", held)).toEqual({ sha: r.first, main: head });
    r.done();
  });

  it("resolves main afresh with no copy held, one failed or ending, one off main, or a sha named", async () => {
    const r = aRepo();
    const head = r.land();
    expect(await commitFor(r.product, "main", "AFK-1")).toEqual({ sha: head });
    expect(await commitFor(r.product, "main", "AFK-1", copy({ sha: r.first, state: "failed" }))).toEqual({ sha: head });
    expect(await commitFor(r.product, "main", "AFK-1", copy({ sha: r.first, state: "ending" }))).toEqual({ sha: head });
    expect(await commitFor(r.product, "main", "AFK-1", copy({ sha: r.branch }))).toEqual({ sha: head });
    expect(await commitFor(r.product, head, "AFK-1", copy({ sha: r.first }))).toEqual({ sha: head });
    expect(await commitFor(r.product, "s/AFK-1/b", "AFK-1", copy({ sha: r.first }))).toEqual({ sha: r.branch });
    r.done();
  });
});

describe("a kind copy (AFK-6948)", () => {
  it("is named apart from the todo's full copies, and sized 16 GiB and 6 CPUs unless its holder names one the node holds", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const product = await afk();
    expect(await groupFor(product, "AFK-6948", false, false, true)).toBe("afk-tw-afk-6948-kind");
    expect(await groupFor(product, "AFK-6948", true, false, true)).toBe("afk-tw-afk-6948-kindv");
    expect(kindSize()).toEqual({ memoryGiB: 16, cpus: 6 });
    expect(kindSize({ memoryGiB: 22, cpus: 8 })).toEqual({ memoryGiB: 22, cpus: 8 });
    expect(() => kindSize({ memoryGiB: 32 })).toThrow(/4 to 24 GiB/);
    expect(() => kindSize({ cpus: 9 })).toThrow(/2 to 8 CPUs/);
    expect(() => kindSize({ memoryGiB: 16.5 })).toThrow(/whole/);
  });

  it("takes the hub, runner, default and shell images the cell built, tagged at the commit as images.sh tags its own", () => {
    const built = ["hub", "runner", "default", "builder", "shell", "agent", "chart"].map((name) => ({ name, from: `release/${name}`, digest: `sha256:${name}`, to: `afk/${name}`, tag: "x" }));
    expect(kindEntries(SHA, built)).toEqual(["hub", "runner", "default", "shell"].map((name) => ({ name, from: `release/${name}`, digest: `sha256:${name}`, to: `afk/${name}`, tag: SHA.slice(0, 12) })));
    expect(() => kindEntries(SHA, built.filter((e) => e.name !== "shell"))).toThrow(/holds no shell/);
  });

  it("finds its pod by label, as a bare pod kind or a StatefulSet's kind-0, and says so where there is none yet", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-kind-ready-"));
    const was = process.env.AFK_KUBECTL;
    try {
      process.env.AFK_KUBECTL = path.join(dir, "kubectl");
      fullCopyDeps.credentialOf = async () => ({ server: "https://g.hcp.example:443", ca: "Q0E=", token: "t", expires: "" });
      // kubectl as the copy's API: the pods labelled app=kind are $PODS, each Ready, each running its sample.
      const kubectl = (pods: string) =>
        writeFileSync(
          path.join(dir, "kubectl"),
          `#!/bin/sh\necho "$*" >> "${dir}/calls"\ncase "$*" in\n  *"get pods -l app=kind"*) echo "${pods}" ;;\n  *"get pod "*) echo True ;;\n  *"docker inspect"*) echo true ;;\nesac\n`,
          { mode: 0o755 },
        );
      const c = copy({ group: "afk-tw-afk-1-kind", kind: { memoryGiB: 16, cpus: 6 } });
      for (const name of ["kind", "kind-0"]) {
        rmSync(path.join(dir, "calls"), { force: true });
        kubectl(name);
        expect(await fullCopyDeps.readyKind(c)).toBeNull();
        const calls = readFileSync(path.join(dir, "calls"), "utf8");
        expect(calls).toContain(`-n kind get pod ${name} -o`);
        expect(calls).toContain(`-n kind exec ${name} -c docker -- docker inspect`);
      }
      kubectl("");
      expect(await fullCopyDeps.readyKind(c)).toBe("the kind copy has no pod labelled app=kind yet");
    } finally {
      if (was === undefined) delete process.env.AFK_KUBECTL;
      else process.env.AFK_KUBECTL = was;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands its install the holder's size beside what any copy's install reads", () => {
    const c = copy({ kind: { memoryGiB: 22, cpus: 8 } });
    expect(installEnv(c, "g.hcp.example", [])).toMatchObject({ AFK_COPY_SHA: SHA, AFK_KIND_MEMORY_GIB: "22", AFK_KIND_CPUS: "8" });
  });

  it("builds, makes, installs its pod, copies the images into the pod's registry, hands the commit in, starts the sample, guards and reads it ready", async () => {
    const steps: string[] = [];
    const seal = { publicPem: "", privateKey: {} } as never;
    fullCopyDeps.sandboxOf = async () => sandbox;
    const built = ["hub", "runner", "default", "builder", "shell", "agent"].map((name) => ({ name, from: `release/${name}`, digest: `sha256:${name}`, to: `afk/${name}`, tag: "t" }));
    fullCopyDeps.buildImages = async () => (steps.push("build"), { cellId: "c", entries: built, output: "" });
    fullCopyDeps.apply = async () => (steps.push("apply"), { log: 'AFK-KUBECONFIG: {"cluster":"copy"}', seal, admin: { cluster: "copy", server: "https://g.hcp.example:443", ca: "Q0E=", sealed: "s", life: 3600 } });
    const kept: { signIn?: string }[] = [];
    fullCopyDeps.keepCredential = async (_g, c) => void kept.push(c);
    fullCopyDeps.handOver = async () => ({ lines: ["kubeconfig for copy: /afk-secrets/files/g-copy.kubeconfig"], owed: [] });
    fullCopyDeps.packInstall = async (_p, _s, c) => (steps.push(`pack:${!!c.kind}`), ["copy-src-a"]);
    fullCopyDeps.installPhase = async (_p, _s, c, phase, o) => (steps.push(`${phase}:${c.kind?.memoryGiB}:${o.entries.map((e) => e.name).join(",")}`), "✓");
    fullCopyDeps.copyImages = async (_p, _c, entries, _l, ns) => void steps.push(`images:${ns}:${entries.length}`);
    fullCopyDeps.handInCommit = async () => (steps.push("commit"), "the commit's bundle is in the pod: 1 bytes");
    fullCopyDeps.guard = async () => (steps.push("guard"), true);
    fullCopyDeps.ready = async () => (steps.push("ready:afk"), "not this");
    fullCopyDeps.readyKind = async () => (steps.push("ready:kind"), null);
    const unseal = await import("../delivery/throwaway-job");
    const spy = vi.spyOn(unseal, "unseal").mockReturnValue("eyJ.admin.token");
    try {
      const product = (await afk()) as { id: string };
      const c = copy({ group: "afk-tw-afk-82-kind", name: "kind", ref: "AFK-82", sha: "6948a".repeat(8), product: product.id, state: "queued", holder: "session:s82", kind: { memoryGiB: 22, cpus: 8 } });
      await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
      await makeCopy(product as never, c.group);
      const after = (await fullCopies()).find((x) => x.group === c.group)!;
      expect(after.state, after.output).toBe("ready");
      const four = "hub,runner,default,shell";
      expect(steps).toContain("pack:true");
      expect(steps.slice(steps.indexOf(`base:22:${four}`))).toEqual([`base:22:${four}`, "images:kind:4", "commit", `rest:22:${four}`, "guard", "ready:kind"]);
      // A kind copy's board is the sample's own: afk mints it no sign-in.
      expect(kept[0]).not.toHaveProperty("signIn");
      const report = reportOf(after, [after]);
      expect(report.kind).toEqual({ memoryGiB: 22, cpus: 8 });
      expect(report.next).toContain(`-n kind exec -i "$(kubectl --kubeconfig <file> -n kind get pod -l app=kind -o name)" -c docker -- /kind/sample '<command>'`);
      expect(report.next).toContain('kind: true, end: "kind"');
      expect(fullCopyLines({ [after.group]: after })[0].holder).toBe("Do");
    } finally {
      spy.mockRestore();
    }
  });

  it("is taken up again after a hub restart at its step, into its pod's registry and its pod, never by the AKS steps", async () => {
    const steps: string[] = [];
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.leftBehind = async () => (steps.push("left"), { phase: "base", ok: true, output: "✓" });
    const built = ["hub", "runner", "default", "shell"].map((name) => ({ name, from: `release/${name}`, digest: `sha256:${name}`, to: `afk/${name}`, tag: "t" }));
    fullCopyDeps.buildImages = async () => (steps.push("build"), { cellId: "c", entries: built, output: "" });
    fullCopyDeps.packInstall = async (_p, _s, c) => (steps.push(`pack:${!!c.kind}`), []);
    fullCopyDeps.installPhase = async (_p, _s, _c, phase) => (steps.push(phase), "✓");
    fullCopyDeps.copyImages = async (_p, _c, _e, _l, ns) => void steps.push(`images:${ns}`);
    fullCopyDeps.handInCommit = async () => (steps.push("commit"), "in");
    fullCopyDeps.guard = async () => (steps.push("guard"), true);
    fullCopyDeps.ready = async () => (steps.push("ready:afk"), "not this");
    fullCopyDeps.readyKind = async () => (steps.push("ready:kind"), null);
    const product = (await afk()) as { id: string };
    const c = copy({ group: "afk-tw-afk-84-kind", name: "kind", ref: "AFK-84", sha: "6948b".repeat(8), product: product.id, state: "installing", step: "installing: base", madeAt: new Date().toISOString(), kind: { memoryGiB: 16, cpus: 6 } });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    await resumeCopy(product as never, c.group);
    const after = (await fullCopies()).find((x) => x.group === c.group)!;
    expect(after.state, after.output).toBe("ready");
    expect(steps).toEqual(["left", "pack:true", "build", "images:kind", "commit", "rest", "guard", "ready:kind"]);
  });

  it("is a new copy where its holder asks for another size at the same commit", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    const ended: string[] = [];
    fullCopyDeps.destroy = async (_p, _s, c) => (ended.push(c.group), "");
    const product = (await afk()) as { id: string };
    const c = copy({ group: "afk-tw-afk-83-kind", name: "kind", ref: "AFK-83", sha: "83".repeat(20), product: product.id, state: "ready", holder: "session:s83", kind: { memoryGiB: 16, cpus: 6 } });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    vi.spyOn(await import("../gateway/throwaway-routes"), "closeThrowawayRoutes").mockResolvedValue(undefined as never);
    fullCopyDeps.apply = async () => {
      throw new Error("every slot of the sandbox holds a live throwaway");
    };
    const same = await startFullCopy(product as never, { sha: c.sha, holder: c.holder, ref: c.ref, verify: false, kind: { memoryGiB: 16, cpus: 6 } });
    expect(same.state).toBe("ready");
    expect(ended).toEqual([]);
    const bigger = await startFullCopy(product as never, { sha: c.sha, holder: c.holder, ref: c.ref, verify: false, kind: { memoryGiB: 22, cpus: 8 } });
    expect(ended).toEqual([c.group]);
    expect(bigger.kind).toEqual({ memoryGiB: 22, cpus: 8 });
  });

  it("hands the commit in as a bundle of its whole history, whose clone checks the commit out, over the copy's API with its credential", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-kind-commit-"));
    const was = process.env.AFK_KUBECTL;
    try {
      const slug = `kind-${randomUUID()}`;
      const bare = bareRepoPath(slug, "afk");
      const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@fixture.localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@fixture.localhost" } }).trim();
      git("init", "-q", "--bare", bare);
      const work = path.join(dir, "work");
      git("clone", "-q", bare, work);
      for (const n of ["one", "two"]) {
        writeFileSync(path.join(work, n), n);
        git("-C", work, "add", n);
        git("-C", work, "commit", "-q", "-m", n);
      }
      const sha = git("-C", work, "rev-parse", "HEAD");
      git("-C", work, "push", "-q", "origin", "HEAD:refs/heads/s/afk-1/x");
      // kubectl as the copy's API reaches the pod: what it was handed, written where the pod would write it.
      const got = path.join(dir, "got.bundle");
      writeFileSync(path.join(dir, "kubectl"), `#!/bin/sh\ncase "$*" in *"get pods -l app=kind"*) echo kind-0; exit 0 ;; esac\necho "$*" > "${dir}/args"\ncat > "${got}"\nwc -c < "${got}"\n`);
      chmodSync(path.join(dir, "kubectl"), 0o755);
      process.env.AFK_KUBECTL = path.join(dir, "kubectl");
      fullCopyDeps.credentialOf = async () => ({ server: "https://g.hcp.example:443", ca: "Q0E=", token: "t", expires: "" });
      const said = await fullCopyDeps.handInCommit({ slug } as never, copy({ group: "afk-tw-afk-1-kind", sha, kind: { memoryGiB: 16, cpus: 6 } }));
      expect(said).toMatch(/^the commit's bundle is in the pod: \d+ bytes$/);
      expect(readFileSync(path.join(dir, "args"), "utf8")).toContain("--context afk-tw-afk-1-kind -n kind exec -i kind-0 -c docker -- sh -c cat > /work/afk.bundle.part");
      const clone = path.join(dir, "clone");
      git("clone", "-q", got, clone);
      expect(git("-C", clone, "rev-parse", "HEAD")).toBe(sha);
      expect(git("-C", clone, "rev-list", "--count", "HEAD")).toBe("2");
      // The bundle names the commit alone, not the repo's other branches.
      expect(git("bundle", "list-heads", got)).not.toContain("s/afk-1");
    } finally {
      if (was === undefined) delete process.env.AFK_KUBECTL;
      else process.env.AFK_KUBECTL = was;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a kind copy with a second commit beside its own (AFK-11586)", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@fixture.localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@fixture.localhost" } }).trim();
  const src = (name: string, sha256: string) => ({ name, url: `https://github.com/x/${name}`, sha256 });
  const [A, B, C] = ["a", "b", "c"].map((c) => c.repeat(64));

  /** afk's bare repo, each commit pushed to `to` with the sources lists it names: deploy/copy/sources.json, and kind/sources.json beside it. */
  function aRepo() {
    const product = { id: "p", slug: `kind-${randomUUID()}` } as never;
    const bare = bareRepoPath((product as { slug: string }).slug, "afk");
    mkdirSync(path.dirname(bare), { recursive: true });
    git(path.dirname(bare), "init", "--quiet", "--bare", "--initial-branch=main", bare);
    const work = mkdtempSync(path.join(tmpdir(), "afk-11586-"));
    git(work, "clone", "--quiet", bare, "w");
    const dir = path.join(work, "w");
    mkdirSync(path.join(dir, "deploy", "copy", "kind"), { recursive: true });
    const commit = (to: string, lists: { copy: object[]; kind: object[] }) => {
      writeFileSync(path.join(dir, "deploy", "copy", "sources.json"), JSON.stringify(lists.copy));
      writeFileSync(path.join(dir, "deploy", "copy", "kind", "sources.json"), JSON.stringify(lists.kind));
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "--allow-empty", "-m", to);
      git(dir, "push", "--quiet", "origin", `HEAD:${to}`);
      return git(dir, "rev-parse", "HEAD");
    };
    return { product, work, commit, done: () => rmSync(work, { recursive: true, force: true }) };
  }

  it("takes each name both commits' lists pin once, and refuses one they pin at two sha256s", () => {
    const own = { sha: "1".repeat(40), sources: [src("chart-1.tgz", A), src("kind-v1", B)] };
    expect(sourcesUnion([own, { sha: "2".repeat(40), sources: [src("chart-1.tgz", A), src("crds.tgz", C)] }]).map((s) => s.name)).toEqual(["chart-1.tgz", "kind-v1", "crds.tgz"]);
    expect(() => sourcesUnion([own, { sha: "2".repeat(40), sources: [src("chart-1.tgz", C)] }])).toThrow(
      `afk at 111111111111 pins chart-1.tgz at sha256 aaaaaaaaaaaa and afk at 222222222222 at cccccccccccc, so one kind copy can't hold both commits`,
    );
  });

  it("reads both commits' sources.json and kind/sources.json from afk's bare repo, and refuses a pair whose pins differ", async () => {
    const r = aRepo();
    try {
      const old = r.commit("s/AFK-1/old", { copy: [src("chart-1.tgz", A)], kind: [src("kind-v1", B)] });
      const now = r.commit("main", { copy: [src("chart-1.tgz", A)], kind: [src("kind-v1", B), src("crds.tgz", C)] });
      expect((await sourcesOf(r.product, now, true)).map((s) => s.name)).toEqual(["chart-1.tgz", "kind-v1", "crds.tgz"]);
      expect((await sourcesOf(r.product, now, true, old)).map((s) => s.name)).toEqual(["chart-1.tgz", "kind-v1", "crds.tgz"]);
      const moved = r.commit("s/AFK-1/moved", { copy: [src("chart-1.tgz", C)], kind: [] });
      await expect(sourcesOf(r.product, now, true, moved)).rejects.toThrow(/pins chart-1\.tgz at sha256 aaaaaaaaaaaa and afk at \w{12} at cccccccccccc/);
    } finally {
      r.done();
    }
  });

  it("names the second commit as the copy's own is named: on main or the todo's own branches, kept at main while it is on main", async () => {
    const r = aRepo();
    try {
      const lists = { copy: [], kind: [] };
      const first = r.commit("main", lists);
      const theirs = r.commit("s/AFK-2/x", lists);
      expect(await besideFor(r.product, undefined, "AFK-1")).toBeUndefined();
      expect(await besideFor(r.product, "main", "AFK-1")).toBe(first);
      await expect(besideFor(r.product, theirs, "AFK-1")).rejects.toThrow(/^afk: /);
      const head = r.commit("main", lists);
      expect(await besideFor(r.product, "main", "AFK-1", copy({ sha: head, beside: first, kind: { memoryGiB: 16, cpus: 6 } }))).toBe(first);
      expect(await besideFor(r.product, "main", "AFK-1")).toBe(head);
    } finally {
      r.done();
    }
  });

  it("is refused before anything is stored where the two pin a name apart, beside a full copy, or beside itself", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.sourcesOf = async () => {
      throw new Error("afk at 111111111111 pins chart-1.tgz at sha256 aaaaaaaaaaaa and afk at 222222222222 at cccccccccccc, so one kind copy can't hold both commits");
    };
    const product = (await afk()) as { id: string };
    const ask = { sha: "1".repeat(40), holder: "session:s1" as const, ref: "AFK-11586", verify: false, kind: { memoryGiB: 16, cpus: 6 } };
    const refusals = [{ beside: "2".repeat(40) }, { kind: undefined, beside: "2".repeat(40) }, { beside: ask.sha }, { beside: "main" }];
    const why = await Promise.all(refusals.map((o) => startFullCopy(product as never, { ...ask, ...o }).then(() => "made", (e: Error) => e.message.split(":")[0])));
    expect(why).toEqual(["afk at 111111111111 pins chart-1.tgz at sha256 aaaaaaaaaaaa and afk at 222222222222 at cccccccccccc, so one kind copy can't hold both commits", "a second commit beside the copy's own is a kind copy's alone", "111111111111 is the copy's own commit already", "not a commit"]);
    expect(await fullCopies()).toEqual([]);
  });

  it("is a new copy where its holder asks with another commit beside it, and the same one where it asks again alike", async () => {
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.sourcesOf = async () => [];
    const ended: string[] = [];
    fullCopyDeps.destroy = async (_p, _s, c) => (ended.push(c.group), "");
    vi.spyOn(await import("../gateway/throwaway-routes"), "closeThrowawayRoutes").mockResolvedValue(undefined as never);
    fullCopyDeps.apply = async () => {
      throw new Error("every slot of the sandbox holds a live throwaway");
    };
    const product = (await afk()) as { id: string };
    const c = copy({ group: "afk-tw-afk-86-kind", name: "kind", ref: "AFK-86", sha: "86".repeat(20), beside: "68".repeat(20), product: product.id, holder: "session:s86", kind: { memoryGiB: 16, cpus: 6 } });
    await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
    const ask = { sha: c.sha, holder: c.holder, ref: c.ref, verify: false, kind: c.kind };
    const same = await startFullCopy(product as never, { ...ask, beside: c.beside });
    expect([same.state, same.beside, ended]).toEqual(["ready", c.beside, []]);
    const other = await startFullCopy(product as never, { ...ask, beside: "69".repeat(20) });
    expect(other.state).not.toBe("ready");
    expect(other.beside).toBe("69".repeat(20));
    expect(ended).toContain(c.group);
  });

  it("builds both commits, copies both commits' four images into the pod's registry, each tagged at its commit, and packs both commits' sources", async () => {
    const own = "a11586".repeat(6) + "1586";
    const beside = "b11586".repeat(6) + "1586";
    const images: string[] = [];
    const packed: (string | undefined)[] = [];
    fullCopyDeps.sandboxOf = async () => sandbox;
    fullCopyDeps.buildImages = async (_p, _r, sha) => ({ cellId: "c", entries: ["hub", "runner", "default", "shell", "agent"].map((name) => ({ name, from: `release/${name}`, digest: `sha256:${sha.slice(0, 5)}-${name}`, to: `afk/${name}`, tag: "t" })), output: "" });
    fullCopyDeps.apply = async () => ({ log: "", seal: { publicPem: "", privateKey: {} } as never, admin: { cluster: "copy", server: "https://g.hcp.example:443", ca: "Q0E=", sealed: "s", life: 3600 } });
    fullCopyDeps.keepCredential = async () => {};
    fullCopyDeps.handOver = async () => ({ lines: [], owed: [] });
    fullCopyDeps.packInstall = async (_p, _s, c) => (packed.push(c.beside), []);
    fullCopyDeps.installPhase = async () => "✓";
    fullCopyDeps.copyImages = async (_p, _c, entries) => void images.push(...entries.map((e) => `${e.to}:${e.tag}@${e.digest}`));
    fullCopyDeps.handInCommit = async () => "in";
    fullCopyDeps.guard = async () => true;
    fullCopyDeps.readyKind = async () => null;
    const spy = vi.spyOn(await import("../delivery/throwaway-job"), "unseal").mockReturnValue("eyJ.admin.token");
    try {
      const product = (await afk()) as { id: string };
      const c = copy({ group: "afk-tw-afk-87-kind", name: "kind", ref: "AFK-87", sha: own, beside, product: product.id, state: "queued", holder: "session:s87", kind: { memoryGiB: 16, cpus: 6 } });
      await setSettingQuietly("full_copies", JSON.stringify({ [c.group]: c }));
      await makeCopy(product as never, c.group);
      const after = (await fullCopies()).find((x) => x.group === c.group)!;
      expect([after.state, packed]).toEqual(["ready", [beside]]);
      expect(images).toEqual([own, beside].flatMap((sha) => ["hub", "runner", "default", "shell"].map((n) => `afk/${n}:${sha.slice(0, 12)}@sha256:${sha.slice(0, 5)}-${n}`)));
      const report = reportOf(after, [after]);
      expect([after.output.includes(`built hub:${own.slice(0, 12)}@`), report.beside]).toEqual([true, beside]);
      expect(report.next).toContain(`git checkout -q --detach ${beside.slice(0, 12)} && deploy/local/up.sh\`, then \`git checkout -q --detach ${own.slice(0, 12)} && deploy/local/up.sh`);
    } finally {
      spy.mockRestore();
    }
  });

  it("hands both commits in, in one bundle whose clone checks out either", async () => {
    const r = aRepo();
    const was = process.env.AFK_KUBECTL;
    try {
      const lists = { copy: [], kind: [] };
      const old = r.commit("s/AFK-1/old", lists);
      const now = r.commit("main", lists);
      const got = path.join(r.work, "got.bundle");
      writeFileSync(path.join(r.work, "kubectl"), `#!/bin/sh\ncase "$*" in *"get pods -l app=kind"*) echo kind-0; exit 0 ;; esac\ncat > "${got}"\nwc -c < "${got}"\n`, { mode: 0o755 });
      process.env.AFK_KUBECTL = path.join(r.work, "kubectl");
      fullCopyDeps.credentialOf = async () => ({ server: "https://g.hcp.example:443", ca: "Q0E=", token: "t", expires: "" });
      const said = await fullCopyDeps.handInCommit(r.product, copy({ group: "afk-tw-afk-1-kind", sha: now, beside: old, kind: { memoryGiB: 16, cpus: 6 } }));
      expect(said).toMatch(new RegExp(`^the commit's bundle, ${old.slice(0, 12)} beside it, is in the pod: \\d+ bytes$`));
      const clone = path.join(r.work, "clone");
      git(r.work, "clone", "-q", got, clone);
      expect(git(clone, "rev-parse", "HEAD")).toBe(now);
      git(clone, "checkout", "-q", "--detach", old);
      expect(git(clone, "rev-parse", "HEAD")).toBe(old);
    } finally {
      if (was === undefined) delete process.env.AFK_KUBECTL;
      else process.env.AFK_KUBECTL = was;
      r.done();
    }
  });
});

describe("the install maps a copy packs (AFK-11706)", () => {
  it("claims each map its install packs before reading it, so the sweep keeps a map a copy at the same commit reuses and deletes a stale one", async () => {
    const files: Record<string, Buffer> = { "deploy/copy/sources.json": Buffer.from("[]") };
    for (const t of COPY_TREE) files[t.endsWith(".sh") ? t : `${t}/install.sh`] = Buffer.from(`# ${t}\n`);
    const { dir, head } = repoOf(files);
    const slug = `maps-${randomUUID()}`;
    mkdirSync(path.dirname(bareRepoPath(slug, "afk")), { recursive: true });
    execFileSync("git", ["clone", "-q", "--bare", dir, bareRepoPath(slug, "afk")], { cwd: tmpdir() });
    const ns = mapsNs();
    fullCopyDeps.kubeAs = (async (_spec: unknown, fn: (k: Kube) => Promise<unknown>) => fn(ns.k)) as never;
    try {
      const product = { id: "p", slug } as never;
      // A copy a lifetime before packed the commit's tree, and another commit's tree is stale beside it.
      const names = await real.packInstall(product, sandbox, { sha: head });
      expect(names).toHaveLength(1);
      forgetCopyMapClaims();
      ns.maps.set("copy-src-stale", { labels: { "afk.dev/copy-install": "source" }, binaryData: { "tree.tgz": "dHJlZQ==" } });
      // This lifetime's copy at the same commit reuses the map, made nothing, and the sweep keeps it.
      expect(await real.packInstall(product, sandbox, { sha: head })).toEqual(names);
      expect(ns.calls.filter((c) => c[0] === "create")).toHaveLength(1);
      expect(await sweepMapsIn(ns.k, "afk-sandbox")).toMatchObject({ found: 2, deleted: 1, claimed: 1 });
      expect([...ns.maps.keys()]).toEqual(names);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(path.dirname(bareRepoPath(slug, "afk")), { recursive: true, force: true });
    }
  });

  it("sweeps each sandbox's maps at a lifetime's first tick and then hourly, logging the first sweep and any that deletes", async () => {
    const product = (await afk()) as { id: string };
    fullCopyDeps.sandboxOf = async (p) => {
      if ((p as { id: string }).id !== product.id) throw new Error("declares no terraform-throwaway");
      return sandbox;
    };
    const results = [
      { found: 3, deleted: 2, bytes: 3 * 1024, mounted: 1, claimed: 0, left: 0 },
      { found: 1, deleted: 0, bytes: 0, mounted: 1, claimed: 0, left: 0 },
    ];
    let swept = 0;
    fullCopyDeps.sweepMaps = async () => results[Math.min(swept++, 1)];
    const said = vi.spyOn(log, "info");
    const at = Date.parse("2026-11-29T12:00:00Z");
    const lines = () => said.mock.calls.filter(([m]) => m === "copy-maps").map(([, l]) => l);
    await sweepFullCopies(at);
    await sweepFullCopies(at + 2 * 60_000);
    expect(swept).toBe(1);
    expect(lines()).toEqual([expect.stringMatching(/: 3 install maps found in afk-sandbox, 2 deleted \(3 KiB\), 1 kept \(1 mounted by a Job, 0 claimed\)$/)]);
    // An hour on it sweeps again, and says nothing where it deleted nothing.
    await sweepFullCopies(at + MAP_SWEEP_MS);
    expect(swept).toBe(2);
    expect(lines()).toHaveLength(1);
  });
});

/** Paths of the checkout gzipped whole, each file behind a tar header's worth of its name: what their archive packs, read with no git. */
function diskTree(paths: string[]): Buffer {
  const files = paths.flatMap((t) => (statSync(t).isDirectory() ? readdirSync(t, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : [t]));
  return gzipSync(Buffer.concat(files.flatMap((f) => [Buffer.from(f.padEnd(512, "\0")), readFileSync(f)])));
}

/** A directory's children in the checkout, its files beside its folders; none for a file. */
function diskChildren(p: string): string[] {
  return statSync(p).isDirectory() ? readdirSync(p).map((c) => path.join(p, c)) : [];
}

/** A repo holding `files`, committed, and its head. */
function repoOf(files: Record<string, Buffer>): { dir: string; head: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-tree-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), body);
  }
  git("add", ".");
  git("-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "tree");
  return { dir, head: git("rev-parse", "HEAD") };
}
