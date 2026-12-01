// AFK-10219: a click op's Approve, held to the Security standard's *Click
// ops* terms: a person's press alone, on the board's own origin; only a
// person in the group the act needs; and only the click op as the store
// holds it when the press arrives. AFK-10220: only while Click ops are on,
// and an approval starts afk's browser, whose run the answer carries.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/domain/jobs";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { StoredClickOp } from "@/lib/domain/click-ops";
import type { PlatformSpec } from "@/lib/domain/click-op-platforms";
import { PERSON_HEADER, STEPS_DRIVER, namesProofSession } from "@/lib/sign-in";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";

const db = { ...(await import("@/lib/store/bound/products")), ...(await import("@/lib/store/bound/roles")), ...(await import("@/lib/store/bound/audit")) };
const { fileHold, createTodo } = await import("@/lib/store/bound/todo-writes");
const { signInOnHub } = await import("@/lib/hub-sign-in");
const { setClickOp, setAskSteps } = await import("@/lib/store/bound/products");
const { POST } = await import("./route");
const { setClickOps, setDeclaredPlatforms, DECLARED_OFF } = await import("@/lib/click-ops-switch");
const { putDeclaredPlatform } = await import("@/lib/store/bound/click-op-platforms");
const { paneReach } = await import("@/lib/click-op-declared");
const { POST: START } = await import("../click-op/start/route");
const { listClickOpRuns } = await import("@/lib/store/bound/click-op-runs");

const CLICK_OP: StoredClickOp = {
  effect: "afk's fixture writer App exists on GitHub and is installed on the fixture organisation.",
  reach: "the fixture organisation's repositories",
  undo: "Uninstall and delete the App on GitHub",
  platform: "GitHub",
  account: "fixture-bot",
  hosts: ["github.com", "github.githubassets.com"],
  signIn: { kind: "screen" },
  keeps: [],
  uses: [],
  approvers: "production",
  approved: null,
};

let productId = "";
let approver: Actor;
let member: Actor;
let guardian: Actor;

beforeAll(async () => {
  const iss = `https://idp-${Math.random()}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "avery" }]));
  const tag = Math.random().toString(36).slice(2);
  const product = await db.createProduct(`Click ops ${tag}`);
  productId = product.id;
  const at = { kind: "product", id: productId } as const;
  await db.addGroupMapping({ value: `member-${tag}`, scope: at, role: "member", by: null });
  await db.addGroupMapping({ value: `prd-${tag}`, scope: at, role: "production", by: null });
  await db.addGroupMapping({ value: `guard-${tag}`, scope: at, role: "guardrail", by: null });
  const now = new Date().toISOString();
  approver = await signInOnHub({ issuer: iss, subject: `lee-${tag}`, name: "Lee Hart", email: null, groups: [`member-${tag}`, `prd-${tag}`], signedInAt: now });
  member = await signInOnHub({ issuer: iss, subject: `jo-${tag}`, name: "Jo Park", email: null, groups: [`member-${tag}`], signedInAt: now });
  guardian = await signInOnHub({ issuer: iss, subject: `sam-${tag}`, name: "Sam Okafor", email: null, groups: [`member-${tag}`, `guard-${tag}`], signedInAt: now });
  await setClickOps(true);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await setClickOps(false);
});

/** A click op filed as the ops manager files one, holding a todo of its own. */
async function clickOp(over: Partial<StoredClickOp> = {}) {
  const work = await createTodo(productId, "Write the fixture repos as the App", BY_HUMAN);
  const { hold } = await fileHold({
    productId,
    hold: "ask",
    title: "Make afk's fixture writer App and install it",
    body: "Staging's journeys write their fixture repos as an App.",
    action: null,
    check: null,
    working: { wall: "not_invited", platform: "GitHub", why: "GitHub makes Apps only from its dashboard", tried: "https://docs.github.com/en/rest/apps" },
    steps: [{ text: "Open **New GitHub App** on github.com." }, { text: "Press **Create GitHub App**." }],
    clickOp: { ...CLICK_OP, ...over },
    filedBy: BY_HUMAN,
    forTodos: [work.id],
  });
  return hold;
}

function approve(ref: string, hash: string, headers: Record<string, string> = {}) {
  return POST(
    new Request(`http://hub.test/api/todos/${ref}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ hash }),
    }),
    { params: Promise.resolve({ id: ref }) },
  );
}

const as = (who: Actor) => ({ [PERSON_HEADER]: `person:${who.id}` });

/** The hash a click op's pane draws, which binds its platform (AFK-12280): what a person's Approve sends. */
const drawn = async (hold: Awaited<ReturnType<typeof clickOp>>) => (await paneReach({ productId, clickOp: hold.clickOp! })).hash;

describe("a click op's Approve (AFK-10219)", () => {
  it("records a Production approver's approval, who gave it and when, on the click op and in the audit trail", async () => {
    const hold = await clickOp();
    const hash = await drawn(hold);
    const res = await approve(hold.ref, hash, as(approver));
    expect(res.status).toBe(200);
    const now = (await db.getTodo(hold.id))!;
    expect(now.clickOp!.approved).toMatchObject({ by: { id: approver.id, name: "Lee Hart" }, at: expect.any(String) });
    // The click op stays an open ask, and its work stays held, while afk's browser does it.
    expect(now).toMatchObject({ state: "open", hold: "ask" });
    const row = (await db.listDecisions({ productId })).find((d) => d.gate === `click-op:${hold.id}:${hash}`);
    expect(row).toMatchObject({ verdict: "approve", group: "production", on: hold.ref });
    expect(row!.what).toContain(`the click op on ${hold.ref}`);
  });

  it("refuses a person outside the group the act needs, naming who may, and writes nothing", async () => {
    const hold = await clickOp();
    const res = await approve(hold.ref, await drawn(hold), as(member));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain("Lee Hart");
    expect((await db.getTodo(hold.id))!.clickOp!.approved).toBeNull();
  });

  it("takes a Guardrail approver's Approve for a held setting's click op, and refuses a Production approver's", async () => {
    const hold = await clickOp({ approvers: "guardrail" });
    expect((await approve(hold.ref, await drawn(hold), as(approver))).status).toBe(403);
    expect((await approve(hold.ref, await drawn(hold), as(guardian))).status).toBe(200);
    expect((await db.getTodo(hold.id))!.clickOp!.approved!.by.name).toBe("Sam Okafor");
  });

  it("refuses every machine: no person named, a session's or a driver's identity, a proof's steps and Proof session", async () => {
    const hold = await clickOp();
    const machines: Record<string, string>[] = [
      {},
      { [PERSON_HEADER]: "machine" },
      { [PERSON_HEADER]: "driver:copy-1" },
      { [PERSON_HEADER]: `${STEPS_DRIVER}stg` },
      { [PERSON_HEADER]: `${STEPS_DRIVER}stg`, [PRESSED_BY_HEADER]: "AFK-1" },
    ];
    for (const headers of machines) {
      const res = await approve(hold.ref, await drawn(hold), headers);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect((await res.json()).error).toContain("a person's press alone");
    }
    // Proof session is never named a person here (the Security standard's *Click ops*).
    expect(namesProofSession(`/api/todos/${hold.ref}/approve`, "POST")).toBe(false);
    expect((await db.getTodo(hold.id))!.clickOp!.approved).toBeNull();
  });

  it("refuses a click op that changed since the pane drew it: its effect, or its steps", async () => {
    const hold = await clickOp();
    const was = await drawn(hold);
    await setClickOp(hold.id, { ...CLICK_OP, hosts: [...CLICK_OP.hosts, "evil.example"] });
    const moved = await approve(hold.ref, was, as(approver));
    expect(moved.status).toBe(409);
    expect((await moved.json()).error).toContain("changed since you read it");

    const again = await clickOp();
    await setAskSteps(again.id, [{ text: "Press **Delete organisation**." }]);
    expect((await approve(again.ref, await drawn(again), as(approver))).status).toBe(409);
    expect((await db.getTodo(again.id))!.clickOp!.approved).toBeNull();
  });

  it("starts afk's browser on the approval, which refuses GitHub in a cell whose agent doesn't keep a closed variant, saying so on its run (AFK-10220, AFK-10222)", async () => {
    const hold = await clickOp();
    const res = await approve(hold.ref, await drawn(hold), as(approver));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.run).toMatchObject({ state: "refused", approver: { id: approver.id, name: "Lee Hart" } });
    expect(body.run.why).toContain("in a cell whose agent doesn't yet keep a driver's egress to its own hosts");
    expect((await listClickOpRuns(hold.id)).map((r) => r.state)).toEqual(["refused"]);
    // The approval stands: the run says why nothing started.
    expect((await db.getTodo(hold.id))!.clickOp!.approved).not.toBeNull();
  });

  it("refuses every Approve while Click ops are off, approving nothing (AFK-10220)", async () => {
    const hold = await clickOp();
    await setClickOps(false);
    try {
      const res = await approve(hold.ref, await drawn(hold), as(approver));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toContain("Click ops are off");
      expect((await db.getTodo(hold.id))!.clickOp!.approved).toBeNull();
    } finally {
      await setClickOps(true);
    }
  });

  it("refuses a second Approve once approved, and a todo with no click op", async () => {
    const hold = await clickOp();
    expect((await approve(hold.ref, await drawn(hold), as(approver))).status).toBe(200);
    expect((await approve(hold.ref, await drawn(hold), as(approver))).status).toBe(409);
    const plain = await createTodo(productId, "Plain work", BY_HUMAN);
    expect((await approve(plain.ref, "0", as(approver))).status).toBe(409);
  });
});

describe("a click op on afk's own Settings (AFK-10224)", () => {
  /** A Settings click op letting a key on this product reach one more todo's Do, as the ops manager files one. */
  async function settingsClickOp() {
    const { createCredential } = await import("@/lib/store/bound/credentials");
    const { readSettingsWrite, settingsWords } = await import("@/lib/settings-click-op");
    const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
    const first = await createTodo(productId, "Rehearse the cell", BY_HUMAN);
    const next = await createTodo(productId, "Rehearse the teardown", BY_HUMAN);
    const key = await createCredential({ productId }, `FIXTURE_KEY_${tag}`, ["do"], `/nonexistent/${tag}`, [first.id]);
    const settings = await readSettingsWrite({ write: "key_reach", key: key.envVar, todos: [first.ref, next.ref] }, productId);
    const words = await settingsWords(settings);
    const { hold } = await fileHold({
      productId,
      hold: "ask",
      title: `Let ${key.envVar} reach ${next.ref}`,
      body: "",
      action: null,
      check: null,
      working: { wall: "not_invited", platform: "afk", why: "Only a person widens a key's reach", tried: "https://app.localhost/api" },
      steps: [{ text: words.step }],
      clickOp: { ...CLICK_OP, platform: "afk Settings", hosts: [], signIn: { kind: "none" }, effect: words.effect, reach: words.changes, undo: words.undo, settings },
      filedBy: BY_HUMAN,
      forTodos: [next.id],
    });
    return { hold, key, first, next };
  }

  it("records the approval and starts no driver; the server never sends the call, so the key is as it was", async () => {
    const { hold, key, first } = await settingsClickOp();
    const res = await approve(hold.ref, hold.clickOp!.hash, as(approver));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.run).toBeUndefined();
    expect(body.notStarted).toBeUndefined();
    expect(body.todo.clickOp.approved).toMatchObject({ by: { id: approver.id } });
    expect(await listClickOpRuns(hold.id)).toEqual([]);
    const { getCredential } = await import("@/lib/store/bound/credentials");
    expect((await getCredential(key.id))!.todos).toEqual([first.id]);
  });

  it("refuses a driver for it, whoever asks", async () => {
    const { hold } = await settingsClickOp();
    await approve(hold.ref, hold.clickOp!.hash, as(approver));
    const { startDriver, SETTINGS_NO_DRIVER } = await import("@/lib/click-op-driver");
    expect(await startDriver(hold.ref, approver)).toEqual({ ok: false, status: 409, error: SETTINGS_NO_DRIVER });
  });

  it("closes done only once the store holds what its write writes, whoever presses Done", async () => {
    const { hold, key, first, next } = await settingsClickOp();
    await approve(hold.ref, hold.clickOp!.hash, as(approver));
    const { closeDone, SETTINGS_NOT_MADE } = await import("@/lib/ask-close");
    expect(await closeDone(hold.id, { person: approver, anyway: true })).toEqual({ closed: false, outcome: "not_yet", message: SETTINGS_NOT_MADE });
    // The approver's browser sends the call; the route writes what a press on Settings writes.
    const { setCredentialJobs } = await import("@/lib/store/bound/credentials");
    await setCredentialJobs(key.id, ["do"], [first.id, next.id]);
    const closed = await closeDone(hold.id, { person: approver });
    expect(closed).toMatchObject({ closed: true, todo: { state: "closed", outcome: "done" } });
  });
});

/*
 * AFK-11816, criteria 10 and 11: the Approve binds a declared platform as
 * the pane drew it, and refuses one while declared platforms are off; a
 * built-in's click op keeps the hash of its own column, which its pane's
 * hash mixes its platform into (AFK-12280).
 */
describe("a click op's Approve on a declared platform (AFK-11816)", () => {
  const SPEC: PlatformSpec = {
    signIn: "https://tickets.example.test/sign-in",
    account: { url: "https://tickets.example.test/account", read: { kind: "text", selector: "[data-account]" } },
    signOut: { url: "https://tickets.example.test/sign-out" },
    hosts: [
      { host: "tickets.example.test", kind: "own" },
      { host: "challenges.example.test", kind: "challenge" },
    ],
  };
  const declare = async (spec = SPEC) => {
    const product = (await db.getProduct(productId))!;
    return await putDeclaredPlatform({ ...spec, name: "Fixture tickets", at: { scope: "client", id: product.clientId }, why: "the box office", proposedBy: "AFK-1", approvedByProductId: productId });
  };
  const onTickets = { platform: "Fixture tickets", hosts: ["tickets.example.test"] };

  afterAll(async () => await setDeclaredPlatforms(false));

  it("keeps a built-in click op's own hash as it is today", async () => {
    const hold = await clickOp();
    expect(hold.clickOp!.hash).toBe("3dba696d833f117f");
  });

  it("is refused while declared platforms are off, and approves nothing", async () => {
    await declare();
    await setDeclaredPlatforms(false);
    const hold = await clickOp(onTickets);
    const reach = await paneReach({ productId, clickOp: hold.clickOp! });
    const res = await approve(hold.ref, reach.hash, as(approver));
    expect({ status: res.status, error: (await res.json()).error }).toEqual({ status: 409, error: DECLARED_OFF });
    expect((await db.getTodo(hold.id))!.clickOp!.approved).toBeNull();
    expect((await START(new Request(`http://hub.test/api/todos/${hold.ref}/click-op/start`, { method: "POST", headers: as(approver) }), { params: Promise.resolve({ id: hold.ref }) })).status).toBe(409);
  });

  it("approves the platform as the pane drew it, keeping its digest, and names who declared it in Audit", async () => {
    await declare();
    await setDeclaredPlatforms(true);
    const hold = await clickOp(onTickets);
    const reach = await paneReach({ productId, clickOp: hold.clickOp! });
    expect(reach.hash).not.toBe(hold.clickOp!.hash);
    expect(reach.hosts).toEqual([{ host: "tickets.example.test", kind: "own" }, { host: "challenges.example.test", kind: "challenge" }]);
    // The row's own hash, which leaves the declaration out, is not what the pane drew.
    expect((await approve(hold.ref, hold.clickOp!.hash, as(approver))).status).toBe(409);
    const res = await approve(hold.ref, reach.hash, as(approver));
    expect(res.status).toBe(200);
    expect((await db.getTodo(hold.id))!.clickOp!.approved).toMatchObject({ by: { id: approver.id }, platform: expect.stringMatching(/^[0-9a-f]{16}$/) });
    const row = (await db.listDecisions({ productId })).find((d) => d.gate === `click-op:${hold.id}:${reach.hash}`);
    expect(row!.what).toMatch(/acting as fixture-bot on Fixture tickets, a platform .+ declared$/);
  });

  it("refuses an Approve given to a declaration that changed since the pane drew it, with the words a changed click op meets", async () => {
    await declare();
    await setDeclaredPlatforms(true);
    const hold = await clickOp(onTickets);
    const drawn = await paneReach({ productId, clickOp: hold.clickOp! });
    await declare({ ...SPEC, hosts: [...SPEC.hosts, { host: "fonts.example.test", kind: "asset" }] });
    const res = await approve(hold.ref, drawn.hash, as(approver));
    expect({ status: res.status, error: (await res.json()).error }).toEqual({ status: 409, error: `${hold.ref} changed since you read it: read it again, and approve what it says now` });
    expect((await approve(hold.ref, (await paneReach({ productId, clickOp: hold.clickOp! })).hash, as(approver))).status).toBe(200);
  });

  it("starts no driver on a declaration changed since Approve", async () => {
    await declare();
    await setDeclaredPlatforms(true);
    const hold = await clickOp(onTickets);
    expect((await approve(hold.ref, (await paneReach({ productId, clickOp: hold.clickOp! })).hash, as(approver))).status).toBe(200);
    await declare({ ...SPEC, signOut: { url: "https://tickets.example.test/log-out" } });
    const res = await START(new Request(`http://hub.test/api/todos/${hold.ref}/click-op/start`, { method: "POST", headers: as(approver) }), { params: Promise.resolve({ id: hold.ref }) });
    const runs = await listClickOpRuns(hold.id, 1);
    expect({ status: res.status, state: runs[0]?.state, why: runs[0]?.why }).toEqual({ status: 200, state: "refused", why: expect.stringMatching(/^Fixture tickets changed since this click op was approved/) });
  });
});

/*
 * AFK-12280, criterion 1: the Approve binds a built-in platform as the pane
 * drew it too, so a release that changes a built-in's hosts or pages refuses
 * an Approve given before it, and a driver's start on an approval given
 * before it. A test moves GitHub's own row, as such a release would.
 */
describe("a click op's Approve on a built-in platform (AFK-12280)", () => {
  const github = async () => {
    const { BROWSER_PLATFORMS } = await import("@/lib/click-op-platforms");
    return BROWSER_PLATFORMS.find((p) => p.name === "GitHub")!;
  };
  /** GitHub as a release that adds a host to it leaves it, for as long as `during` runs. */
  const withHostAdded = async (during: () => Promise<void>) => {
    const platform = await github();
    const hosts = platform.hosts;
    platform.hosts = [...hosts, "collector.example.test"];
    try {
      await during();
    } finally {
      platform.hosts = hosts;
    }
  };
  const start = (ref: string) => START(new Request(`http://hub.test/api/todos/${ref}/click-op/start`, { method: "POST", headers: as(approver) }), { params: Promise.resolve({ id: ref }) });

  it("draws a hash that binds the platform, not the row's own, and keeps the platform's digest on the approval", async () => {
    const hold = await clickOp();
    const hash = await drawn(hold);
    expect(hash).not.toBe(hold.clickOp!.hash);
    expect((await approve(hold.ref, hold.clickOp!.hash, as(approver))).status).toBe(409);
    expect((await approve(hold.ref, hash, as(approver))).status).toBe(200);
    const { builtInDigest } = await import("@/lib/click-op-declared");
    expect((await db.getTodo(hold.id))!.clickOp!.approved).toMatchObject({ by: { id: approver.id }, platform: builtInDigest(await github()) });
  });

  it("refuses an Approve given to a built-in whose hosts changed since the pane drew it, with the words a changed click op meets", async () => {
    const hold = await clickOp();
    const was = await drawn(hold);
    await withHostAdded(async () => {
      const res = await approve(hold.ref, was, as(approver));
      expect({ status: res.status, error: (await res.json()).error }).toEqual({ status: 409, error: `${hold.ref} changed since you read it: read it again, and approve what it says now` });
      expect((await db.getTodo(hold.id))!.clickOp!.approved).toBeNull();
    });
    expect((await approve(hold.ref, was, as(approver))).status).toBe(200);
  });

  it("starts no driver on a built-in whose hosts changed since Approve, and starts one again once it reads as approved", async () => {
    const hold = await clickOp();
    expect((await approve(hold.ref, await drawn(hold), as(approver))).status).toBe(200);
    await withHostAdded(async () => {
      const res = await start(hold.ref);
      const runs = await listClickOpRuns(hold.id, 1);
      expect({ status: res.status, state: runs[0]?.state, why: runs[0]?.why }).toEqual({ status: 200, state: "refused", why: expect.stringMatching(/^GitHub changed since this click op was approved/) });
    });
    // As approved, the plan stands, and only the cell's agent refuses it here.
    expect((await start(hold.ref)).status).toBe(200);
    expect((await listClickOpRuns(hold.id, 1))[0]!.why).toContain("in a cell whose agent doesn't yet keep a driver's egress to its own hosts");
  });

  it("leaves a click op that signs in to no browser bound by its own hash", async () => {
    const { boundHash } = await import("@/lib/click-op-declared");
    const hold = await clickOp({ platform: "afk Settings", hosts: [], signIn: { kind: "none" } });
    expect(boundHash(hold.clickOp!, await github())).toBe(hold.clickOp!.hash);
  });
});
