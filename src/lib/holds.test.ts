import { describe, expect, it, vi } from "vitest";
import type { OpsSettled, OpsTell } from "./ops-tell";
import { createCredential, listCredentials, markCredentialWritten } from "@/lib/store/bound/credentials";
import { addTodoNeed, needsOf } from "@/lib/store/bound/needs";
import { createProduct, getProduct, getTodo, listOpenHolds, listSweptAsks, setProductRole, setTodoHold, setTodoOnActivity } from "@/lib/store/bound/products";
import { createTodo, fileHold, setTodoState, updateTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type AskCheck, BY_PLATFORM, type Todo } from "@/lib/domain/todos";
import { KEY_VAULT_UNREAD, NOT_INVITED_RECHECK_KEY, OPS_CHECK_WAKE_MS, sweepAsks, wakeForNotInvitedRecheck, wakeForOpsChecks, type AskCheckWorld } from "./ask-check-sweep";
import { deleteSetting } from "@/lib/store/bound/settings";
import { NOT_INVITED_RECHECK_WAKE_LABEL } from "@/lib/domain/sessions";
import { NOT_INVITED_RECHECK_WAKE_TASK } from "./wakes";
import { samePlatform } from "./holds";
import { askChip, askStepsOf, doneWhen, flattenFences, hasHashComment, holdLine, holdRefusal, KEY_VAULT_REFUSAL, plainStep, readAskCheck, readAskSteps, sayAskSteps } from "./holds";
import { makeRules } from "./redaction";
import { log } from "./log";
import { closeDone } from "./ask-close";
import { tickWithAnswers } from "./ask-answers";
import { fieldsOf } from "./domain/ask-ticks";
import { lostLineBreaks, pasteKey, storeKey } from "./ask-paste";
import { handBack, handedBackLine, type HandBackWorld } from "./ask-hand-back";
import { heldBy, startable } from "./needs";
import { isStalled, readyClosure, readySelfBlock } from "./ready";
import { queue } from "./order-testing";

/** A place that fails after a hand-back's press, where `fail` says why: the only way left to fail it (AFK-12885). */
const placing = vi.hoisted(() => ({ fail: null as string | null }));
vi.mock("./place", async (actual) => {
  const real = await actual<typeof import("./place")>();
  return {
    ...real,
    placeTodo: async (...args: Parameters<typeof real.placeTodo>) => {
      if (placing.fail) throw new Error(placing.fail);
      return await real.placeTodo(...args);
    },
  };
});
import { readOrders } from "./order-read";

/** In its product's order (AFK-1184). */
async function inOrder(t: { id: string; productId: string }): Promise<boolean> {
  return (await readOrders()).byProduct.get(t.productId)!.inOrder.has(t.id);
}

/**
 * Asks and trust todos are holds (AFK-525): filed with the work's need in
 * one write, never readied or started, invisible to Ready's closure, and an
 * ask with a fixed check closed by the sweep once it passes.
 */
const VAULT: AskCheck = { kind: "key_vault_secret", vault: "platform-secrets-prod", secret: "shop-stripe" };

async function work(title = "work") {
  const product = await createProduct(`Holds ${Math.random()}`);
  return { product, todo: await createTodo(product.id, title, BY_HUMAN) };
}

async function ask(productId: string, forTodos: string[], check: AskCheck | null = VAULT) {
  return (await fileHold({
    productId,
    hold: "ask",
    title: "Stripe test key",
    body: "",
    action: "mint a test-mode restricted key; write it to platform-secrets-prod as shop-stripe",
    check,
    filedBy: { creator: "agent" },
    forTodos,
  })).hold;
}

function scripted(passed: Record<string, boolean | "error">) {
  const ran: string[] = [];
  let lifted = 0;
  const world: AskCheckWorld = {
    run: async (check) => {
      ran.push(check.secret);
      const said = passed[check.secret];
      return said === "error" ? { error: "az: not logged in" } : { passed: said ?? false };
    },
    lifted: () => {
      lifted += 1;
    },
  };
  return { world, ran, lifted: () => lifted };
}

describe("filing a hold", () => {
  it("files the mark and the work's need in one write", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    expect(hold.hold).toBe("ask");
    expect(hold.holdCheck).toEqual(VAULT);
    expect(hold.holdAction).toMatch(/shop-stripe/);
    expect((await needsOf(todo.id)).needs.map((t) => t.ref)).toEqual([hold.ref]);
    expect((await listOpenHolds(product.id)).map((t) => t.ref)).toEqual([hold.ref]);
  });

  it("refuses closed work and a hold as work, filing nothing", async () => {
    const { product, todo } = await work();
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await expect(async () => await ask(product.id, [todo.ref])).rejects.toThrow(/closed/);
    const other = await createTodo(product.id, "other", BY_HUMAN);
    const hold = await ask(product.id, [other.ref]);
    await expect(async () => await ask(product.id, [hold.ref])).rejects.toThrow(/itself a hold/);
    expect(await listOpenHolds(product.id)).toHaveLength(1);
  });
});

describe("a hold is never a Do's", () => {
  it("holds the work, refuses Start and Ready, and is never startable", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    expect(heldBy(todo, (await needsOf(todo.id)).needs).map((t) => t.ref)).toEqual([hold.ref]);
    expect(holdRefusal(hold)).toMatch(/is an ask/);
    expect(holdRefusal({ ...hold, hold: "trust" })).toMatch(/trust todo/);
    expect(holdRefusal(todo)).toBeNull();
    expect(startable(hold, [])).toBe(false);
    expect(readySelfBlock(hold)).toMatch(/an ask/);
    await expect(async () => await queue([hold.id])).rejects.toThrow(/in no order/);
  });

  it("names the document a trust todo amends on its hold line (AFK-2064)", () => {
    const trust = { hold: "trust" as const };
    expect(holdLine(trust)).toBe("Trust · waiting on an Ops policy amendment");
    expect(holdLine(trust, "ops_manager")).toBe("Trust · waiting on an Ops policy amendment");
    expect(holdLine(trust, "security_lead")).toBe("Trust · waiting on a Security standard amendment");
    expect(holdLine(trust, "tech_lead")).toBe("Trust · waiting on a Quality register amendment");
    expect(holdLine(trust, "delivery_lead")).toBe("Trust · waiting on a Balance standard amendment");
    expect(holdLine({ hold: "ask" }, "tech_lead")).toBeNull();
    expect(holdRefusal({ ref: "AFK-1", hold: "trust" })).not.toMatch(/Ops policy/);
  });

  it("is neither a mark nor a stall in the work's closure", async () => {
    const { product, todo } = await work();
    await ask(product.id, [todo.ref]);
    expect(await readyClosure(todo.id, new Set(), new Set())).toEqual({ marks: [], blockedBy: [] });
    await queue([todo.id]);
    const readied = (await getTodo(todo.id))!;
    expect(isStalled(true, await readyClosure(todo.id, new Set(), new Set()))).toBe(false);
    expect(startable(readied, (await needsOf(todo.id)).needs)).toBe(false);
  });
});

describe("the ask-check sweep", () => {
  it("closes an ask whose secret exists, lifting the work", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    await queue([todo.id]);
    const { world, lifted } = scripted({ "shop-stripe": true });
    const closed = await sweepAsks(world, new Date("2026-10-05T16:00:00Z"));
    expect(closed).toContain(hold.ref);
    const after = (await getTodo(hold.id))!;
    expect(after.state).toBe("closed");
    expect(after.outcome).toBe("done");
    expect(after.body).toMatch(/shop-stripe exists in Key Vault platform-secrets-prod/);
    expect(lifted()).toBe(1);
    expect(startable((await getTodo(todo.id))!, (await needsOf(todo.id)).needs)).toBe(true);
    expect((await listSweptAsks()).map((t) => t.ref)).not.toContain(hold.ref);
  });

  it("leaves an ask open while the secret is missing or the check cannot run", async () => {
    const { product, todo } = await work();
    const missing = await ask(product.id, [todo.ref], { ...VAULT, secret: "not-yet" } as AskCheck);
    const unreadable = await ask(product.id, [todo.ref], { ...VAULT, secret: "no-login" } as AskCheck);
    const { world, ran, lifted } = scripted({ "not-yet": false, "no-login": "error" });
    const closed = await sweepAsks(world);
    expect(closed).not.toContain(missing.ref);
    expect(closed).not.toContain(unreadable.ref);
    expect(ran).toEqual(expect.arrayContaining(["not-yet", "no-login"]));
    expect((await getTodo(missing.id))!.state).toBe("open");
    expect((await getTodo(unreadable.id))!.state).toBe("open");
    expect(lifted()).toBe(0);
  });

  /* AFK-654. A check takes up to a minute; what happened to the ask
     meanwhile wins, and only a close that landed is counted. */
  it("keeps an edit made while the check ran, and leaves an ask closed meanwhile as it was", async () => {
    const { product, todo } = await work();
    const edited = await ask(product.id, [todo.ref], { ...VAULT, secret: "edited-meanwhile" } as AskCheck);
    const dropped = await ask(product.id, [todo.ref], { ...VAULT, secret: "dropped-meanwhile" } as AskCheck);
    let lifted = 0;
    const world: AskCheckWorld = {
      run: async (check) => {
        if (check.secret === "edited-meanwhile") await updateTodo(BY_PLATFORM, edited.id, { body: "Added by the user mid-check." });
        else if (check.secret === "dropped-meanwhile") await setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");
        else return { passed: false };
        return { passed: true };
      },
      lifted: () => {
        lifted += 1;
      },
    };
    const closed = await sweepAsks(world, new Date("2026-10-05T16:00:00Z"));
    expect(closed).toContain(edited.ref);
    expect(closed).not.toContain(dropped.ref);
    const kept = (await getTodo(edited.id))!;
    expect(kept.state).toBe("closed");
    expect(kept.body).toMatch(/^Added by the user mid-check\.\n\nClosed by the platform's ask check, 2026-10-05 16:00 UTC/);
    const left = (await getTodo(dropped.id))!;
    expect(left.outcome).toBe("wont_do");
    expect(left.body).toBe("");
    expect(lifted).toBe(1);
  });

  it("never runs an assembly check or an ask with none", async () => {
    const { product, todo } = await work();
    const atAssembly = await ask(product.id, [todo.ref], { kind: "assembly", check: "the entitlement shows in Stripe" });
    const byHand = await ask(product.id, [todo.ref], null);
    const swept = (await listSweptAsks()).map((t) => t.ref);
    expect(swept).not.toContain(atAssembly.ref);
    expect(swept).not.toContain(byHand.ref);
  });
});

/* AFK-1906: the checks the ops manager reads itself rode on a demo's
   assembly, so a product with no cadence never had them run. The ask-check
   sweep wakes it for them on every product, at most once a day. */
describe("wakeForOpsChecks", () => {
  /** The ops manager's door (AFK-4905), scripted: told, or refused where `ok` is false. */
  function waker(ok = true) {
    const woken: string[] = [];
    const tell: OpsTell = async (id, _how, say, settled) => {
      const r: OpsSettled = ok ? { told: "ops" } : { refused: "role-off" };
      if (ok && (await say("ops"))) woken.push(id);
      await settled(r);
      return r;
    };
    return { woken, world: { tell } };
  }

  it("wakes a product's ops manager for an at-assembly ask with no cadence, once a day", async () => {
    const { product, todo } = await work();
    await setProductRole(product.id, "ops_manager", true);
    await ask(product.id, [todo.ref], { kind: "assembly", check: "the entitlement shows in Stripe" });
    const at = new Date("2026-10-25T09:00:00.000Z");
    const first = waker();
    expect(await wakeForOpsChecks(first.world, at)).toContain(product.id);
    const again = waker();
    expect(await wakeForOpsChecks(again.world, new Date(at.getTime() + OPS_CHECK_WAKE_MS - 1))).not.toContain(product.id);
    expect(again.woken).not.toContain(product.id);
    expect(await wakeForOpsChecks(waker().world, new Date(at.getTime() + OPS_CHECK_WAKE_MS))).toContain(product.id);
  });

  it("wakes nobody for a fixed check, or where the ops manager is off, and tries again after a refused wake", async () => {
    const fixed = await work();
    await setProductRole(fixed.product.id, "ops_manager", true);
    await ask(fixed.product.id, [fixed.todo.ref]);
    const off = await work();
    await ask(off.product.id, [off.todo.ref], { kind: "assembly", check: "x" });
    const at = new Date("2026-10-25T09:00:00.000Z");
    const w = waker();
    await wakeForOpsChecks(w.world, at);
    expect(w.woken).not.toContain(fixed.product.id);
    expect(w.woken).not.toContain(off.product.id);

    const refused = await work();
    await setProductRole(refused.product.id, "ops_manager", true);
    await ask(refused.product.id, [refused.todo.ref], { kind: "assembly", check: "x" });
    expect(await wakeForOpsChecks(waker(false).world, at)).not.toContain(refused.product.id);
    expect(await wakeForOpsChecks(waker().world, new Date(at.getTime() + 60_000))).toContain(refused.product.id);
  });

  it("carries on past a product whose wake throws, and puts the thrower's stamp back (AFK-2920)", async () => {
    const thrower = await work();
    await setProductRole(thrower.product.id, "ops_manager", true);
    await ask(thrower.product.id, [thrower.todo.ref], { kind: "assembly", check: "x" });
    const next = await work();
    await setProductRole(next.product.id, "ops_manager", true);
    await ask(next.product.id, [next.todo.ref], { kind: "assembly", check: "x" });
    const at = new Date("2026-10-25T09:00:00.000Z");
    const { woken, world } = waker();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const tell: OpsTell = async (id, how, say, settled) => {
      if (id === thrower.product.id) throw new Error("door down");
      return world.tell(id, how, say, settled);
    };
    try {
      const out = await wakeForOpsChecks({ tell }, at);
      expect(out).toContain(next.product.id);
      expect(out).not.toContain(thrower.product.id);
      expect(woken).toContain(next.product.id);
      expect(warn).toHaveBeenCalledWith("ask-check", expect.stringContaining("door down"));
    } finally {
      warn.mockRestore();
    }
    // The thrower's stamp is put back, so the next tick wakes it; the one woken waits its day.
    const again = waker();
    const later = new Date(at.getTime() + 60_000);
    expect(await wakeForOpsChecks(again.world, later)).toContain(thrower.product.id);
    expect(again.woken).not.toContain(next.product.id);
  });
});

/* AFK-7278: the No machine access asks filed while the wall was judged per
   platform are read again once, at the first boot carrying the narrower
   wall, and never at a later one. */
describe("wakeForNotInvitedRecheck", () => {
  function waker(ok = true) {
    const woken: { id: string; label: string; message: string }[] = [];
    const tell: OpsTell = async (id, how, say, settled) => {
      const r: OpsSettled = ok ? { told: "ops" } : { refused: "start-failed" };
      const said = ok ? await say("ops") : null;
      if (said) woken.push({ id, label: how.label, message: String(said.message) });
      await settled(r);
      return r;
    };
    return { woken, world: { tell } };
  }
  const NOT_INVITED = { wall: "not_invited" as const, platform: "Vercel", why: "only a team owner makes a token", tried: "https://fixture-mail.example/docs/api" };
  async function notInvitedAsk(productId: string, forTodos: string[]) {
    return (await fileHold({ productId, hold: "ask", title: "Vercel token", body: "", action: "make a token", check: null, working: NOT_INVITED, filedBy: { creator: "agent" }, forTodos })).hold;
  }

  it("wakes each product's ops manager with an open No machine access ask once, under its own label, and none at a later boot", async () => {
    await deleteSetting(NOT_INVITED_RECHECK_KEY);
    const owed = await work();
    await setProductRole(owed.product.id, "ops_manager", true);
    await notInvitedAsk(owed.product.id, [owed.todo.ref]);
    const physical = await work();
    await setProductRole(physical.product.id, "ops_manager", true);
    await ask(physical.product.id, [physical.todo.ref], null);
    const boot = new Date();

    const first = waker();
    expect(await wakeForNotInvitedRecheck(first.world, boot)).toContain(owed.product.id);
    expect(first.woken.filter((w) => w.id === owed.product.id)).toEqual([
      { id: owed.product.id, label: NOT_INVITED_RECHECK_WAKE_LABEL, message: String(NOT_INVITED_RECHECK_WAKE_TASK) },
    ]);
    expect(first.woken.map((w) => w.id)).not.toContain(physical.product.id);

    // A later boot: the same product is not woken again, and an ask filed since the first boot wakes nobody.
    const later = await work();
    await setProductRole(later.product.id, "ops_manager", true);
    await notInvitedAsk(later.product.id, [later.todo.ref]);
    const again = waker();
    expect(await wakeForNotInvitedRecheck(again.world, new Date(boot.getTime() + 86_400_000))).toEqual([]);
    expect(again.woken.map((w) => w.id)).not.toContain(owed.product.id);
    expect(again.woken.map((w) => w.id)).not.toContain(later.product.id);
  });

  it("tries a product again after a start that failed", async () => {
    await deleteSetting(NOT_INVITED_RECHECK_KEY);
    const owed = await work();
    await setProductRole(owed.product.id, "ops_manager", true);
    await notInvitedAsk(owed.product.id, [owed.todo.ref]);
    const boot = new Date();
    expect(await wakeForNotInvitedRecheck(waker(false).world, boot)).not.toContain(owed.product.id);
    expect(await wakeForNotInvitedRecheck(waker().world, new Date(boot.getTime() + 60_000))).toContain(owed.product.id);
  });
});

/* AFK-7278: ask_platform is free text, so one platform is matched on its own name. */
describe("samePlatform", () => {
  it("matches case-insensitively, one name's words whole inside the other's", () => {
    expect(samePlatform("Azure", "Microsoft Azure")).toBe(true);
    expect(samePlatform("microsoft azure", "AZURE")).toBe(true);
    expect(samePlatform("Grafana Cloud", "grafana")).toBe(true);
    expect(samePlatform("GitHub", "github.com")).toBe(true);
    expect(samePlatform(" stripe ", "Stripe")).toBe(true);
    expect(samePlatform("Azure", "Azured")).toBe(false);
    expect(samePlatform("Vercel", "Grafana Cloud")).toBe(false);
    expect(samePlatform("", "Azure")).toBe(false);
    expect(samePlatform("AWS (IAM and Amazon Bedrock)", "AWS")).toBe(true);
    expect(samePlatform("AWS (devsquad-afk-bedrock)", "afk")).toBe(false);
    expect(samePlatform("GitHub and AWS", "Claude Console and AWS")).toBe(true);
    expect(samePlatform("Vercel and Grafana Cloud", "Grafana")).toBe(true);
  });
});

/* AFK-4533. The hub holds no `az` and no client's Azure sign-in, so the
   platform runs no Key Vault check: a stored one is skipped without a log
   line every tick, and closing its ask says it cannot run. */
describe("a stored Key Vault check on the platform", () => {
  it("is skipped by the sweep, unlogged, and only the user's close anyway closes its ask", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      expect(await sweepAsks({ lifted: () => {} })).not.toContain(hold.ref);
      expect(warned.mock.calls.filter(([, line]) => String(line).includes(hold.ref))).toEqual([]);
    } finally {
      warned.mockRestore();
    }
    expect((await getTodo(hold.id))!.state).toBe("open");
    expect(await closeDone(hold.ref, { world: { lifted: () => {} } })).toEqual({
      closed: false,
      outcome: "cannot_check",
      message: `afk couldn't run this ask's check: ${KEY_VAULT_UNREAD}.`,
    });
    expect(await closeDone(hold.ref, { anyway: true, world: { lifted: () => {} } })).toMatchObject({ closed: true });
  });
});

describe("readAskSteps", () => {
  it("lets a paste slot name the todos whose Dos alone its key reaches, on the product and for Do only (AFK-1780)", () => {
    const check = { kind: "credential" as const, scope: "product" as const, name: "MAC_KEY" };
    expect(readAskSteps([{ text: "Paste it here.", paste: { name: "MAC_KEY", scope: "product", jobs: ["do"], todos: ["AFK-12", "AFK-12"] } }], check)).toEqual({
      steps: [{ text: "Paste it here.", paste: { name: "MAC_KEY", scope: "product", jobs: ["do"], todos: ["AFK-12"] } }],
    });
    expect(readAskSteps([{ text: "Paste it here.", paste: { name: "MAC_KEY", scope: "product", jobs: ["do", "ops_manager"], todos: ["AFK-12"] } }], check)).toHaveProperty("error");
    expect(
      readAskSteps([{ text: "Paste it here.", paste: { name: "MAC_KEY", scope: "client", jobs: ["do"], todos: ["AFK-12"] } }], { ...check, scope: "client" }),
    ).toHaveProperty("error");
  });

  const CRED: AskCheck = { kind: "credential", scope: "product", name: "STRIPE_TEST_KEY" };
  it("takes 1 to 8 one-act steps, and one paste slot only under its own credential check", () => {
    expect(readAskSteps([{ text: " Open the page. " }], null)).toEqual({ steps: [{ text: "Open the page." }] });
    expect(readAskSteps(Array.from({ length: 9 }, () => ({ text: "x" })), null)).toHaveProperty("error");
    expect(readAskSteps([{ text: "x".repeat(301) }], null)).toHaveProperty("error");
    const paste = { name: "STRIPE_TEST_KEY", scope: "product", jobs: ["do", "do"] };
    expect(readAskSteps([{ text: "Paste it here.", paste }], CRED)).toEqual({
      steps: [{ text: "Paste it here.", paste: { name: "STRIPE_TEST_KEY", scope: "product", jobs: ["do"] } }],
    });
    expect(readAskSteps([{ text: "Paste it here.", paste }], VAULT)).toHaveProperty("error");
    expect(readAskSteps([{ text: "Paste it here.", paste: { ...paste, scope: "client" } }], CRED)).toHaveProperty("error");
    expect(readAskSteps([{ text: "Paste it here.", paste: { ...paste, jobs: ["chef"] } }], CRED)).toHaveProperty("error");
    expect(readAskSteps([{ text: "a", paste }, { text: "b", paste }], CRED)).toHaveProperty("error");
  });

  /* AFK-10865: a step's command is one fence on lines of its own. */
  const fenced = (code: string) => `Run this in your terminal:\n\n\`\`\`bash\n${code}\n\`\`\``;
  it("counts a step's 300 characters outside its fence, and takes one fence of at most 1,000", () => {
    const words = "w".repeat(290);
    expect(readAskSteps([{ text: `${words}\n\`\`\`\n${"c".repeat(1000)}\n\`\`\`` }], null)).toHaveProperty("steps");
    expect(readAskSteps([{ text: `${words}x\n\`\`\`\n${"c".repeat(1001)}\n\`\`\`` }], null)).toEqual({
      error: "step 1's command is 1001 characters — at most 1000; split it across steps, or have a session make it one script",
    });
    expect(readAskSteps([{ text: `${"w".repeat(301)}\n\`\`\`\nls\n\`\`\`` }], null)).toEqual({
      error: "step 1 is 301 characters outside its command — a step is one act, at most 300; split it, or move the why to the body",
    });
  });

  it("refuses a second fence in one step, a fence never closed, and a command line with a # comment, naming the step", () => {
    expect(readAskSteps([{ text: "Open it." }, { text: `${fenced("az login")}\n\nThen:\n\`\`\`\naz account show\n\`\`\`` }], null)).toEqual({
      error: "step 2 has 2 fenced blocks — a step holds one command; join them in one fence, or split the step",
    });
    expect(readAskSteps([{ text: "Run:\n```\naz login" }], null)).toEqual({
      error: "step 1 opens a fenced block it never closes — end the command with a line of three backticks",
    });
    expect(readAskSteps([{ text: "Open it." }, { text: fenced("az login\naz account show # which subscription") }], null)).toEqual({
      error: "step 2's command line 2 carries a # comment — a shell without interactive comments passes its words to the command; move the note to the step's words",
    });
    expect(readAskSteps([{ text: fenced('git commit -m "fix #12"\necho ${#PATH} http://x/#top') }], null)).toHaveProperty("steps");
  });

  it("reads a # comment only at a line's start or after a space, outside quotes", () => {
    expect(hasHashComment("# set up")).toBe(true);
    expect(hasHashComment("  ls -la   # long")).toBe(true);
    expect(hasHashComment("echo 'a # b' \"c # d\"")).toBe(false);
    expect(hasHashComment("echo a\\ #b")).toBe(false);
    expect(hasHashComment("curl https://x.example/#/keys")).toBe(false);
  });

  /* AFK-1173: a value that is no key. */
  it("refuses a plain slot, a text field since AFK-10867, and a key slot with a pattern", () => {
    const plain = { name: " OVH_PROJECT_ID ", plain: true };
    expect(readAskSteps([{ text: "Paste it here.", paste: plain }], null)).toEqual({
      error: 'step 1\'s plain slot is a text field now: give the step fields: [{ kind: "text", name: "OVH_PROJECT_ID", label, pattern, example }], which the person\'s tick saves and Done sends',
    });
    expect(readAskSteps([{ text: "x", paste: { name: "STRIPE_TEST_KEY", scope: "product", jobs: ["do"], pattern: "x" } }], CRED)).toHaveProperty("error");
  });

  it("takes a text field with a pattern that compiles and an example it matches (AFK-10867)", () => {
    const text = { kind: "text", name: " OVH_PROJECT_ID ", label: " The project id ", pattern: "^[0-9a-f]{32}$", example: "0".repeat(32) };
    expect(readAskSteps([{ text: "Paste it here.", fields: [text] }], null)).toEqual({
      steps: [{ text: "Paste it here.", fields: [{ kind: "text", name: "OVH_PROJECT_ID", label: "The project id", pattern: "^[0-9a-f]{32}$", example: "0".repeat(32) }] }],
    });
    expect(readAskSteps([{ text: "x", fields: [text] }], CRED)).toHaveProperty("error");
    expect(readAskSteps([{ text: "x", fields: [{ ...text, pattern: "([" }] }], null)).toHaveProperty("error");
    expect(readAskSteps([{ text: "x", fields: [{ ...text, name: "a value" }] }], null)).toHaveProperty("error");
  });
});

describe("readAskCheck", () => {
  it("takes one check, and never a Key Vault (AFK-4533)", () => {
    expect(readAskCheck({ key_vault: { vault: "platform-secrets-prod", secret: "shop-stripe" } })).toEqual({ error: KEY_VAULT_REFUSAL });
    expect(readAskCheck({ at_assembly: " the entitlement is granted " })).toEqual({
      check: { kind: "assembly", check: "the entitlement is granted" },
    });
    expect(readAskCheck({})).toEqual({ check: null });
    expect(readAskCheck({ credential: { scope: "client", name: " STRIPE_KEY " } })).toEqual({
      check: { kind: "credential", scope: "client", name: "STRIPE_KEY" },
    });
    expect(readAskCheck({ credential: { scope: "team", name: "X" } })).toHaveProperty("error");
    expect(readAskCheck({ credential: { scope: "product", name: "stripe-key" } })).toHaveProperty("error");
    expect(readAskCheck({ credential: { scope: "product", name: "X" }, at_assembly: "y" })).toHaveProperty("error");
  });
});

/* AFK-464, Decided 5: "an agent can do this" — the user hands an ask back as work. */
describe("handing an ask back", () => {
  /** The ops manager's ear: what was kept for it, and what was said; `hang` never ends a say, as a wake behind adoption can outlast the door. */
  function opsWorld(opts: { hang?: boolean } = {}) {
    const told: { productId: string; task: string }[] = [];
    const kept: string[] = [];
    const world: HandBackWorld = {
      keep: async (productId, task, ref) => {
        kept.push(ref);
        return async () => {
          told.push({ productId, task });
          if (opts.hang) await new Promise(() => {});
          return "message";
        };
      },
    };
    return { world, told, kept };
  }

  /** A hand-back and what it does after its own writes, as hand_back_ask runs it. */
  async function handBackAll(...args: Parameters<typeof handBack>) {
    const { todo, rest } = await handBack(...args);
    return { todo: (await getTodo(todo.id))!, ...(await rest()) };
  }

  it("takes the hold off, puts it in the order where its work is, dates the body, and tells the ops manager", async () => {
    const { product, todo } = await work();
    await setProductRole(product.id, "ops_manager", true);
    const hold = await ask(product.id, [todo.ref]);
    await queue([todo.id]);
    const { world, told } = opsWorld();
    const { todo: back, readied, opsTold } = await handBackAll(hold.ref, "user", "  the agent can mint this key itself ", {
      world,
      now: new Date("2026-10-07T15:00:00Z"),
    });
    expect(back).toMatchObject({ hold: null, holdAction: null, holdCheck: null, issue: null, handedBackBy: "user" });
    expect(back.handedBackAt).not.toBeNull();
    expect(back.body).toContain(
      "**Handed back as work** by the user, 2026-10-07 15:00 UTC: the agent can mint this key itself. It was an ask: mint a test-mode restricted key",
    );
    expect(readied).toBe(true);
    expect(await inOrder(back)).toBe(true);
    // A product that holds no sitting checks no readiness, so the ops manager is told directly.
    expect(opsTold).toBe("message");
    expect(told).toHaveLength(1);
    expect(told[0].task).toContain(`handed back ${hold.ref} as work`);
    expect(told[0].task).toContain("the agent can mint this key itself");
    // The work still needs it, now as work a Do can do.
    expect(heldBy((await getTodo(todo.id))!, (await needsOf(todo.id)).needs).map((t) => t.ref)).toEqual([hold.ref]);
    expect(startable((await getTodo(hold.id))!, [])).toBe(true);
    expect(await listOpenHolds(product.id)).toEqual([]);
  });

  /* AFK-1184: put in the order by the hand-back where the work that needs it is moving. */
  it("goes into the order where the work that needs it is in the order or on Activity", async () => {
    const { world } = opsWorld();
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    await queue([todo.id]);
    await (await handBack(hold.ref, "user", "an agent can", { world })).rest();
    expect(await inOrder(hold)).toBe(true);

    const started = await work("started");
    const startedHold = await ask(started.product.id, [started.todo.ref]);
    await setTodoOnActivity(BY_PLATFORM, started.todo.id, true);
    await (await handBack(startedHold.ref, "user", "an agent can", { world })).rest();
    expect(await inOrder(startedHold)).toBe(true);
  });

  it("leaves it out of the order where its work is not moving, and tells nobody where there is no ops manager", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    const { world, told } = opsWorld();
    const { readied, opsTold, todo: back } = await handBackAll(hold.ref, "user", "a session can do it", { world });
    expect(readied).toBe(false);
    expect(await inOrder(back)).toBe(false);
    expect(opsTold).toBeNull();
    expect(told).toHaveLength(0);
  });

  /* AFK-8908: the press waits on its own writes alone; the place and the words come after. */
  it("hands back with its writes and the words kept, however long saying them waits, and places it after", async () => {
    const { product, todo } = await work();
    await setProductRole(product.id, "ops_manager", true);
    const hold = await ask(product.id, [todo.ref]);
    await queue([todo.id]);
    const { world, told, kept } = opsWorld({ hang: true });
    const { todo: back, rest } = await handBack(hold.ref, "user", "an agent can", { world });
    expect(back).toMatchObject({ hold: null, handedBackBy: "user" });
    expect(kept).toEqual([hold.ref]);
    expect(told).toEqual([]);
    expect(await inOrder(back)).toBe(false);
    void rest();
    await vi.waitFor(() => expect(told).toHaveLength(1));
    expect(await inOrder(back)).toBe(true);
  });

  /* AFK-12885: until then a need closed as won't do refused this place, which was logged and the hold left out of the order. */
  it("places a hold whose own need is closed as won't do, leaving that need as it was, and tells the ops manager", async () => {
    const { product, todo } = await work();
    await setProductRole(product.id, "ops_manager", true);
    const hold = await ask(product.id, [todo.ref]);
    const dropped = await createTodo(product.id, "dropped", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, hold.id, dropped.ref);
    await setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");
    await queue([todo.id]);
    const { world, told } = opsWorld();
    const { readied, refused, opsTold, todo: back } = await handBackAll(hold.ref, "user", "an agent can", { world });
    expect({ hold: back.hold, readied, refused, opsTold, told: told.length, inOrder: await inOrder(back) }).toEqual({
      hold: null,
      readied: true,
      refused: undefined,
      opsTold: "message",
      told: 1,
      inOrder: true,
    });
    expect(await getTodo(dropped.id)).toMatchObject({ state: "closed", outcome: "wont_do" });
  });

  it("logs a place that failed after the press, and still tells the ops manager", async () => {
    const { product, todo } = await work();
    await setProductRole(product.id, "ops_manager", true);
    const hold = await ask(product.id, [todo.ref]);
    await queue([todo.id]);
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    const { world, told } = opsWorld();
    placing.fail = "the store went away";
    try {
      const { readied, refused, opsTold, todo: back } = await handBackAll(hold.ref, "user", "an agent can", { world });
      expect({ hold: back.hold, readied, refused, opsTold, told: told.length }).toEqual({
        hold: null,
        readied: false,
        refused: "the store went away",
        opsTold: "message",
        told: 1,
      });
      expect(errors.mock.calls.filter(([from]) => from === "hand-back").map(([, line]) => line)).toEqual([`${hold.ref} was handed back but not placed: the store went away`]);
    } finally {
      placing.fail = null;
      errors.mockRestore();
    }
  });

  it("refuses without a reason, and anything but an open ask — and never takes the hold again", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    await expect(async () => await handBack(hold.ref, "user", "  ")).rejects.toThrow(/say why/);
    await expect(async () => await handBack(todo.ref, "user", "x")).rejects.toThrow(/is not an ask/);
    await handBack(hold.ref, "user", "an agent can");
    await expect(async () => await handBack(hold.ref, "user", "again")).rejects.toThrow(/is not an ask/);
    await expect(async () => await setTodoHold(hold.id, "ask", "again", null)).rejects.toThrow(/can never be a hold again/);
  });

  it("says the wall in the chip by its ref, and reads an ask filed before steps as one step", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    expect(askChip(hold)).toBe("Ask");
    expect(askChip({ ...hold, askWorking: { wall: "not_invited", platform: "Stripe", why: "w", tried: "t" } })).toBe(
      "Ask · No machine access · Stripe",
    );
    expect(askStepsOf(hold)).toEqual([{ text: expect.stringMatching(/^mint a test-mode/) }]);
    expect(doneWhen(hold)).toMatch(/^the secret shop-stripe exists in platform-secrets-prod/);
    expect(doneWhen({ ...hold, holdCheck: null })).toBe("you press Done. Nothing can check this for you.");
  });

});

/* AFK-684, the plan's Decided 6 and 17: Done never bypasses the check. */
describe("closing an ask done", () => {
  function closeWorld(said: boolean | "error") {
    let lifted = 0;
    return {
      world: {
        check: { run: async () => (said === "error" ? { error: "az: not logged in" } : { passed: said }) },
        lifted: () => {
          lifted += 1;
        },
      },
      lifted: () => lifted,
    };
  }

  it("stays open, saying what the check found, until the secret exists — then closes and lifts the work", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    const missing = closeWorld(false);
    const refused = await closeDone(hold.ref, { world: missing.world });
    expect(refused).toEqual({
      closed: false,
      outcome: "not_yet",
      message: "platform-secrets-prod has no secret named shop-stripe, so this stays open.",
    });
    expect((await getTodo(hold.id))!.state).toBe("open");
    expect(missing.lifted()).toBe(0);

    const present = closeWorld(true);
    const closed = await closeDone(hold.ref, { world: present.world, now: new Date("2026-10-10T18:00:00Z") });
    expect(closed.closed).toBe(true);
    const after = (await getTodo(hold.id))!;
    expect(after).toMatchObject({ state: "closed", outcome: "done" });
    expect(after.body).toMatch(/Closed on Done after the platform's ask check, 2026-10-10 18:00 UTC: the secret shop-stripe exists/);
    expect(present.lifted()).toBe(1);
  });

  it("refuses where the check cannot run, and Close anyway closes it with the line saying so", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    const broken = closeWorld("error");
    expect(await closeDone(hold.ref, { world: broken.world })).toMatchObject({ closed: false, outcome: "cannot_check" });
    const anyway = await closeDone(hold.ref, { world: broken.world, anyway: true, now: new Date("2026-10-10T18:05:00Z") });
    expect(anyway.closed).toBe(true);
    expect((await getTodo(hold.id))!.body).toMatch(
      /Closed anyway by the user, 2026-10-10 18:05 UTC: the platform's ask check could not run \(az: not logged in\)\./,
    );
    // Close anyway never closes one whose check runs and fails.
    const other = await ask(product.id, [todo.ref]);
    expect(await closeDone(other.ref, { world: closeWorld(false).world, anyway: true })).toMatchObject({ outcome: "not_yet" });
  });

  it("closes an ask with no fixed check on Done", async () => {
    const { product, todo } = await work();
    const byHand = await ask(product.id, [todo.ref], null);
    const atAssembly = await ask(product.id, [todo.ref], { kind: "assembly", check: "the entitlement shows" });
    const w = closeWorld("error");
    expect((await closeDone(byHand.ref, { world: w.world })).closed).toBe(true);
    expect((await closeDone(atAssembly.ref, { world: w.world })).closed).toBe(true);
    expect(w.lifted()).toBe(2);
  });

  it("checks a credential on the product's or the client's card, and the sweep closes it once it is there", async () => {
    const { product, todo } = await work();
    const own = await ask(product.id, [todo.ref], { kind: "credential", scope: "product", name: "STRIPE_TEST_KEY" });
    const client = await ask(product.id, [todo.ref], { kind: "credential", scope: "client", name: "STRIPE_LIVE_KEY" });
    expect(await closeDone(own.ref, { world: closeWorld(true).world })).toMatchObject({
      closed: false,
      message: "STRIPE_TEST_KEY is not on this product's Credentials card yet, so this stays open.",
    });
    await createCredential({ productId: product.id }, "STRIPE_TEST_KEY", ["do"], "/nonexistent/stripe");
    const { clientId } = (await getProduct(product.id))!;
    await createCredential({ clientId }, "STRIPE_LIVE_KEY", ["do"], "/nonexistent/stripe-live");
    const closed = await sweepAsks(scripted({}).world);
    expect(closed).toEqual(expect.arrayContaining([own.ref, client.ref]));
    expect((await getTodo(client.id))!.body).toMatch(/STRIPE_LIVE_KEY is on the client's Credentials card/);
  });

  /*
   * AFK-3856: a row left from an earlier ask under the same variable, such
   * as a spent one-time code, never closes a new one. A key saved after
   * filing does, whether on the Credentials card or through the ask.
   */
  it("keeps an ask filed over an earlier row open until a key is saved on the card after filing", async () => {
    const { product, todo } = await work();
    const earlier = await createCredential({ productId: product.id }, "MAC_JOIN_CODE", ["do"], "/nonexistent/join");
    const own = await ask(product.id, [todo.ref], { kind: "credential", scope: "product", name: "MAC_JOIN_CODE" });
    expect(Date.parse(earlier.writtenAt)).toBeLessThan(Date.parse(own.createdAt));
    expect(await sweepAsks(scripted({}).world)).not.toContain(own.ref);
    expect(await sweepAsks(scripted({}).world)).not.toContain(own.ref);
    expect(await closeDone(own.ref, { world: closeWorld(true).world })).toMatchObject({ closed: false, outcome: "not_yet" });
    expect((await getTodo(own.id))!.state).toBe("open");
    await markCredentialWritten(earlier.id);
    expect(await sweepAsks(scripted({}).world)).toContain(own.ref);
    expect((await getTodo(own.id))!.state).toBe("closed");
  });

  it("closes an ask filed over an earlier row once a key is pasted into it", async () => {
    const { product, todo } = await work();
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/afk-paste-`);
    const file = `${dir}/join`;
    writeFileSync(file, "spent-code");
    await createCredential({ productId: product.id }, "MAC_JOIN_CODE", ["do"], file);
    const hold = (await fileHold({
      productId: product.id,
      hold: "ask",
      title: "A Mac join code",
      body: "",
      action: null,
      check: { kind: "credential", scope: "product", name: "MAC_JOIN_CODE" },
      steps: [{ text: "Paste the code here.", paste: { name: "MAC_JOIN_CODE", scope: "product", jobs: ["do"] } }],
      filedBy: { creator: "agent" },
      forTodos: [todo.ref],
    })).hold;
    try {
      expect(await sweepAsks(scripted({}).world)).not.toContain(hold.ref);
      expect((await pasteKey(hold.ref, "fresh-code", { world: { lifted: () => {} }, dir })).closed).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("fresh-code");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/*
 * AFK-1173, then AFK-10867 (decision 16): an ask filed with a plain slot,
 * as before fields, reads as one text field of the slot's name on its
 * step, saved on the step's tick and closed on Done with the value on its
 * closing line; the paste route no longer takes it.
 */
describe("an ask filed with a plain slot", () => {
  async function plainAsk(pattern?: string) {
    const { product, todo } = await work();
    const hold = (await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Read the bill",
      body: "Why the work needs it.",
      action: null,
      check: null,
      steps: [{ text: "Read the figure." }, { text: "Paste the figure here.", paste: { name: "BILL_13OCT", plain: true, ...(pattern ? { pattern } : {}) } }],
      filedBy: { creator: "agent" },
      forTodos: [todo.ref],
    })).hold;
    return { product, todo, hold };
  }
  const rules = makeRules([]);
  const you = { id: "person-you", name: "Ada Fixture" };

  it("reads as one text field on its step, saved on tick and closed on Done, and writes no credential", async () => {
    const { product, todo, hold } = await plainAsk();
    expect(fieldsOf(askStepsOf(hold)[1])).toEqual([{ kind: "text", name: "BILL_13OCT", label: "BILL_13OCT" }]);
    expect(doneWhen(hold)).toBe("you press Done with every step answered. Nothing can check this for you.");
    await expect(pasteKey(hold.ref, "13 Oct $1.06")).rejects.toThrow(/is an answer on its step: type it there and tick the step/);
    expect(await closeDone(hold.ref, { by: "user", person: you })).toMatchObject({ closed: false, message: "Step 2 has no answer for BILL_13OCT yet." });
    await tickWithAnswers(hold.id, { step: 2, done: true, answers: { BILL_13OCT: "  13 Oct $1.06 " } }, you, { rules });
    expect((await getTodo(hold.id))!.state).toBe("open");
    let lifted = 0;
    const now = new Date("2026-10-19T21:40:00Z");
    const result = await closeDone(hold.ref, { by: "user", person: you, now, world: { lifted: () => void (lifted += 1) } });
    expect(result.closed).toBe(true);
    expect(lifted).toBe(1);
    const closed = (await getTodo(hold.id))!;
    expect(closed).toMatchObject({ state: "closed", outcome: "done" });
    expect(closed.body).toContain("Why the work needs it.");
    expect(closed.body).toContain("Closed on Done, 2026-10-19 21:40 UTC: BILL_13OCT is `13 Oct $1.06`.");
    expect(await listCredentials(product.id)).toEqual([]);
    expect(startable((await getTodo(todo.id))!, (await needsOf(todo.id)).needs)).toBe(true);
  });

  it("refuses a value that looks like a key, more than one line or past 200 characters, and the ask stays open", async () => {
    const { hold } = await plainAsk();
    const tick = (value: string) => tickWithAnswers(hold.id, { step: 2, done: true, answers: { BILL_13OCT: value } }, you, { rules });
    await expect(tick(`sk-ant-api03-${"a".repeat(40)}`)).rejects.toThrow("That looks like a key, so afk didn't save it. This answer is kept in plain text on the Ask.");
    await expect(tick("a\nb")).rejects.toThrow(/one line/);
    await expect(tick("x".repeat(201))).rejects.toThrow(/at most 200/);
    await expect(tick("  ")).rejects.toThrow("Give BILL_13OCT.");
    expect((await getTodo(hold.id))!.askTicks).toBeNull();
  });

  it("refuses a value its pattern doesn't match", async () => {
    const { hold } = await plainAsk("^C[0-9a-z]+$");
    await expect(tickWithAnswers(hold.id, { step: 2, done: true, answers: { BILL_13OCT: "abc123" } }, you, { rules })).rejects.toThrow("That doesn't look like BILL_13OCT: it should match ^C[0-9a-z]+$.");
    await tickWithAnswers(hold.id, { step: 2, done: true, answers: { BILL_13OCT: "C01abc" } }, you, { rules });
    expect((await closeDone(hold.ref, { by: "user", person: you })).closed).toBe(true);
  });
});

/* AFK-684, the plan's Decided 18: an ask that ends in a key takes it itself. */
describe("the paste step", () => {
  it("writes the key to the card for its jobs, closes the ask and lifts its work", async () => {
    const { product, todo } = await work();
    const check: AskCheck = { kind: "credential", scope: "product", name: "POSTMARK_TOKEN" };
    const hold = (await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Make a Postmark token",
      body: "",
      action: null,
      check,
      steps: [{ text: "Paste it here.", paste: { name: "POSTMARK_TOKEN", scope: "product", jobs: ["do", "ops_manager"] } }],
      filedBy: { creator: "agent" },
      forTodos: [todo.ref],
    })).hold;
    let lifted = 0;
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/afk-paste-`);
    const result = await pasteKey(hold.ref, "pm-token-1", { world: { lifted: () => void (lifted += 1) }, dir });
    expect(result.closed).toBe(true);
    expect(lifted).toBe(1);
    const [credential] = await listCredentials(product.id);
    expect(credential).toMatchObject({ envVar: "POSTMARK_TOKEN", jobs: ["do", "ops_manager"] });
    try {
      expect(readFileSync(credential.filePath, "utf8")).toBe("pm-token-1");
      expect(startable((await getTodo(todo.id))!, (await needsOf(todo.id)).needs)).toBe(true);
      await expect(async () => await pasteKey(hold.ref, "again")).rejects.toThrow(/not an open ask/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes a key a click op's driver kept from a page through the same path, under the slot's name, jobs and todos (AFK-10225, criterion 1)", async () => {
    const { product, todo } = await work();
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/afk-keep-`);
    try {
      await storeKey(product, { name: "STAND_IN_APP_KEY", scope: "product", jobs: ["do"], todos: [todo.ref] }, "kept-key-1", { dir });
      const [credential] = await listCredentials(product.id);
      expect(credential).toMatchObject({ envVar: "STAND_IN_APP_KEY", jobs: ["do"], todos: [todo.id] });
      expect(readFileSync(credential.filePath, "utf8")).toBe("kept-key-1");
      // Kept again, the row reaching exactly the slot's jobs and todos has its file replaced in place.
      await storeKey(product, { name: "STAND_IN_APP_KEY", scope: "product", jobs: ["do"], todos: [todo.ref] }, "kept-key-2", { dir });
      expect((await listCredentials(product.id)).map((c) => c.id)).toEqual([credential.id]);
      expect(readFileSync(credential.filePath, "utf8")).toBe("kept-key-2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /*
   * AFK-4005: a slot replaces only a row reaching exactly its jobs and todos.
   * A row reaching every Do is never narrowed to a slot's todos (AFK-2102's
   * narrowing is the card's act), and a missing todo writes nothing.
   */
  it("refuses a slot naming todos over a row that reaches every Do, and writes nothing", async () => {
    const { product, todo } = await work();
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/afk-paste-`);
    const file = `${dir}/mac-key`;
    writeFileSync(file, "old-key");
    await createCredential({ productId: product.id }, "MAC_KEY", ["do"], file);
    const check: AskCheck = { kind: "credential", scope: "product", name: "MAC_KEY" };
    const slotAsk = async (todos: string[]) =>
      (await fileHold({
        productId: product.id,
        hold: "ask",
        title: "Mac key",
        body: "",
        action: null,
        check,
        steps: [{ text: "Paste it here.", paste: { name: "MAC_KEY", scope: "product", jobs: ["do"], todos } }],
        filedBy: { creator: "agent" },
        forTodos: [todo.ref],
      })).hold;
    try {
      // Filed before AFK-2102's check, or its todo gone since: the paste is refused, and the key goes nowhere.
      const stale = await slotAsk(["AFK-999999"]);
      await expect(async () => await pasteKey(stale.ref, "new-key", { world: { lifted: () => {} }, dir })).rejects.toThrow(/No todo AFK-999999/);
      expect(readFileSync(file, "utf8")).toBe("old-key");
      expect((await listCredentials(product.id))[0].todos).toEqual([]);

      const named = await slotAsk([todo.ref]);
      await expect(async () => await pasteKey(named.ref, "new-key", { world: { lifted: () => {} }, dir })).rejects.toThrow(
        "MAC_KEY on this product's Credentials card already reaches Do, and this key is for Do on one todo. Change that row's reach on the card, or remove it, then save the key again.",
      );
      expect(readFileSync(file, "utf8")).toBe("old-key");
      expect(await listCredentials(product.id)).toMatchObject([{ jobs: ["do"], todos: [] }]);
      expect((await getTodo(named.id))!.state).toBe("open");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds a second row for another job, leaves the first job's file as it was, and its check waits for that row (AFK-4005)", async () => {
    const { product, todo } = await work();
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/afk-paste-`);
    const doFile = `${dir}/kubeconfig-do`;
    writeFileSync(doFile, "do's kubeconfig\n");
    const doRow = await createCredential({ productId: product.id }, "KUBECONFIG", ["do"], doFile);
    const check: AskCheck = { kind: "credential", scope: "product", name: "KUBECONFIG" };
    const slotAsk = async (jobs: ("do" | "ops_manager" | "tech_lead")[]) =>
      (await fileHold({
        productId: product.id,
        hold: "ask",
        title: "The ops manager's kubeconfig",
        body: "",
        action: null,
        check,
        steps: [{ text: "Paste it here.", paste: { name: "KUBECONFIG", scope: "product", jobs } }],
        filedBy: { creator: "agent" },
        forTodos: [todo.ref],
      })).hold;
    try {
      const hold = await slotAsk(["ops_manager"]);
      // The Do's row is not the key this ask is for: Done and the sweep leave it open.
      expect(await closeDone(hold.ref, { world: { check: { run: async () => ({ passed: true }) }, lifted: () => {} } })).toMatchObject({ closed: false });
      expect(await sweepAsks(scripted({}).world)).not.toContain(hold.ref);

      expect((await pasteKey(hold.ref, "ops manager's kubeconfig\n", { world: { lifted: () => {} }, dir })).closed).toBe(true);
      const rows = await listCredentials(product.id);
      expect(rows.map((c) => c.jobs)).toEqual(expect.arrayContaining([["do"], ["ops_manager"]]));
      expect(rows).toHaveLength(2);
      const ops = rows.find((c) => c.id !== doRow.id)!;
      expect(readFileSync(doFile, "utf8")).toBe("do's kubeconfig\n");
      expect(readFileSync(ops.filePath, "utf8")).toBe("ops manager's kubeconfig\n");

      // A second paste for the ops manager replaces only its own row's file.
      const again = await slotAsk(["ops_manager"]);
      expect((await pasteKey(again.ref, "rotated\n", { world: { lifted: () => {} }, dir })).closed).toBe(true);
      expect(readFileSync(ops.filePath, "utf8")).toBe("rotated\n");
      expect(readFileSync(doFile, "utf8")).toBe("do's kubeconfig\n");
      expect(await listCredentials(product.id)).toHaveLength(2);

      // A slot reaching the Do beside another job would take the Do's row too: refused, naming it.
      const wide = await slotAsk(["do", "tech_lead"]);
      await expect(async () => await pasteKey(wide.ref, "wide", { world: { lifted: () => {} }, dir })).rejects.toThrow(
        /^KUBECONFIG on this product's Credentials card already reaches Do, and this key is for Do, Tech lead\./,
      );
      const both = await slotAsk(["do", "ops_manager"]);
      await expect(async () => await pasteKey(both.ref, "both", { world: { lifted: () => {} }, dir })).rejects.toThrow(
        /already reaches Do and Ops manager[\s\S]*Change those rows' reach on the card, or remove them/,
      );
      expect(readFileSync(doFile, "utf8")).toBe("do's kubeconfig\n");
      expect(readFileSync(ops.filePath, "utf8")).toBe("rotated\n");

      // A kubeconfig whose line breaks the one-line field dropped (AFK-12132) is refused, writing nothing.
      const flat = await slotAsk(["ops_manager"]);
      const lines = "apiVersion: v1\nkind: Config\nclusters:\n  - name: c\n    cluster:\n      server: https://k\nusers:\n  - name: u\n    user:\n      token: t\n";
      await expect(async () => await pasteKey(flat.ref, lines.replace(/\n/g, " "), { world: { lifted: () => {} }, dir })).rejects.toThrow(
        /^KUBECONFIG came in as one line, and reads as a file that lost its line breaks: this field keeps only one line\. Save the file on this product's Credentials card instead/,
      );
      expect(readFileSync(ops.filePath, "utf8")).toBe("rotated\n");
      expect((await pasteKey(flat.ref, lines, { world: { lifted: () => {} }, dir })).closed).toBe(true);
      expect(readFileSync(ops.filePath, "utf8")).toBe(lines);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an ask with no paste step, and an empty key", async () => {
    const { product, todo } = await work();
    const hold = await ask(product.id, [todo.ref]);
    await expect(async () => await pasteKey(hold.ref, "x")).rejects.toThrow(/takes no key in place/);
  });
});

describe("lostLineBreaks (AFK-12132)", () => {
  it("reads a one-line YAML document or PEM block as flattened, and a secret, a JSON key or a file with its lines as whole", () => {
    expect(lostLineBreaks("apiVersion: v1 kind: Config clusters: - name: c   cluster: { server: https://k }")).toBe(true);
    expect(lostLineBreaks("-----BEGIN PRIVATE KEY----- MIIEvQ -----END PRIVATE KEY-----")).toBe(true);
    expect(lostLineBreaks("sk-ant-api03-abc_DEF-123\n")).toBe(false);
    expect(lostLineBreaks(JSON.stringify({ apiKey: "k", region: "eu" }))).toBe(false);
    expect(lostLineBreaks("apiVersion: v1\nkind: Config\n")).toBe(false);
    // One-line secrets YAML can't parse as they stand are no flattened file.
    for (const secret of ["*Xy9-kQ2", "@abc123", "%token", "{not-json", "[x", "`tick", "|pipe", "a: b: c"]) expect(lostLineBreaks(secret)).toBe(false);
  });
});

describe("plainStep", () => {
  it("reads a link as its text and drops emphasis and code marks", () => {
    expect(plainStep("Open [API keys](https://x.example/k) and press **Create** for `afk test`.")).toBe(
      "Open API keys and press Create for afk test.",
    );
  });
});

/* AFK-920: a pasted key proves itself with its provider before its ask closes. */
describe("a probed key", () => {
  const PROBED: AskCheck = { kind: "credential", scope: "product", name: "PROBE_KEY", probe: { provider: "anthropic" } };

  async function probedAsk() {
    const { product, todo } = await work();
    const hold = (await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Make a Claude API key",
      body: "",
      action: null,
      check: PROBED,
      steps: [{ text: "Paste it here.", paste: { name: "PROBE_KEY", scope: "product", jobs: ["do"] } }],
      filedBy: { creator: "agent" },
      forTodos: [todo.ref],
    })).hold;
    return { product, todo, hold };
  }

  function probing(said: "accept" | "refuse" | "error") {
    const tried: string[] = [];
    let lifted = 0;
    return {
      world: {
        check: {
          run: async () => ({ error: "no vault here" }),
          probe: async (_probe: unknown, value: string) => {
            tried.push(value);
            return said === "accept"
              ? { accepted: true as const }
              : said === "refuse"
                ? { accepted: false as const, reason: "Your credit balance is too low to access the Anthropic API." }
                : { error: "Anthropic could not be reached (ENOTFOUND)" };
          },
        },
        lifted: () => void (lifted += 1),
      },
      tried,
      lifted: () => lifted,
    };
  }

  it("keeps the ask open and the key saved when the provider refuses it, and Done tries the same key again", async () => {
    const { product, todo, hold } = await probedAsk();
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/afk-probe-`);
    try {
      const refusing = probing("refuse");
      const saved = await pasteKey(hold.ref, "sk-ant-pasted", { world: refusing.world, dir });
      expect(saved).toEqual({
        closed: false,
        outcome: "not_yet",
        message:
          "Anthropic refused PROBE_KEY: Your credit balance is too low to access the Anthropic API. The key stays saved, so you needn't make a new one.",
      });
      expect(refusing.tried).toEqual(["sk-ant-pasted"]);
      expect(refusing.lifted()).toBe(0);
      expect((await getTodo(hold.id))!.state).toBe("open");
      expect((await listCredentials(product.id)).map((c) => c.envVar)).toEqual(["PROBE_KEY"]);
      expect(startable((await getTodo(todo.id))!, (await needsOf(todo.id)).needs)).toBe(false);

      // Close anyway never closes one the provider refused.
      expect(await closeDone(hold.ref, { world: refusing.world, anyway: true })).toMatchObject({ outcome: "not_yet" });

      const accepting = probing("accept");
      const closed = await closeDone(hold.ref, { world: accepting.world, now: new Date("2026-10-14T09:00:00Z") });
      expect(closed.closed).toBe(true);
      expect(accepting.tried).toEqual(["sk-ant-pasted"]);
      expect(accepting.lifted()).toBe(1);
      expect((await getTodo(hold.id))!.body).toMatch(
        /Closed on Done after the platform's ask check, 2026-10-14 09:00 UTC: PROBE_KEY is on the product's Credentials card, and Anthropic accepted it\./,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes on the paste where the provider accepts the key", async () => {
    const { hold } = await probedAsk();
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/afk-probe-`);
    try {
      const accepting = probing("accept");
      expect((await pasteKey(hold.ref, "sk-ant-good", { world: accepting.world, dir })).closed).toBe(true);
      expect((await getTodo(hold.id))!.body).toMatch(/Closed when the key was saved on the ask.*and Anthropic accepted it\./);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("offers Close anyway where the probe cannot run, and the sweep leaves a refused key's ask open", async () => {
    const { hold } = await probedAsk();
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/afk-probe-`);
    try {
      const down = probing("error");
      expect(await pasteKey(hold.ref, "sk-ant-x", { world: down.world, dir })).toEqual({
        closed: false,
        outcome: "cannot_check",
        message: "afk couldn't run this ask's check: Anthropic could not be reached (ENOTFOUND).",
      });
      const refusing = probing("refuse");
      expect(await sweepAsks({ ...scripted({}).world, probe: refusing.world.check.probe })).not.toContain(hold.ref);
      expect(refusing.tried).toEqual(["sk-ant-x"]);
      const anyway = await closeDone(hold.ref, { world: down.world, anyway: true });
      expect(anyway.closed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is named on the check by provider, with a Region for AWS, and the pane says what it asks", () => {
    expect(readAskCheck({ credential: { scope: "product", name: "K", probe: { provider: "anthropic" } } })).toEqual({
      check: { kind: "credential", scope: "product", name: "K", probe: { provider: "anthropic" } },
    });
    expect(readAskCheck({ credential: { scope: "product", name: "K", probe: { provider: "aws_iam", region: " eu-north-1 " } } })).toEqual({
      check: { kind: "credential", scope: "product", name: "K", probe: { provider: "aws_iam", region: "eu-north-1" } },
    });
    expect(readAskCheck({ credential: { scope: "product", name: "K", probe: { provider: "bedrock_api_key" } } })).toHaveProperty("error");
    expect(readAskCheck({ credential: { scope: "product", name: "K", probe: { provider: "bedrock_api_key", region: "evil.com/x" } } })).toHaveProperty("error");
    expect(readAskCheck({ credential: { scope: "product", name: "K", probe: { provider: "stripe" } } })).toHaveProperty("error");
    expect(
      doneWhen({
        hold: "ask",
        holdAction: null,
        holdCheck: PROBED,
        askSteps: [{ text: "Paste it.", paste: { name: "PROBE_KEY", scope: "product", jobs: ["do"] } }],
      }),
    ).toMatch(/^the key is saved and Anthropic accepts it for a one-token Claude call\./);
  });
});

/* AFK-10865: a one-line view shows a fence as its first line of code. */
describe("flattenFences", () => {
  it("reads a fence as its first line of code, without the info string, with \" …\" where more lines follow", () => {
    expect(flattenFences("Run this:\n\n```bash\naz login\naz account show\n```\n\nThen come back.")).toBe("Run this: `az login` … Then come back.");
    expect(flattenFences("Run:\n~~~\n\n  kubectl get pods\n\n~~~")).toBe("Run: `kubectl get pods`");
    expect(flattenFences("Run:\n```sh\necho `date`\n```")).toBe("Run: `` echo `date` ``");
    expect(flattenFences("Open [the page](https://x.example).\nPress **Save**.")).toBe("Open [the page](https://x.example). Press **Save**.");
  });

  it("flattens each step in the hand-back's numbered line", () => {
    const todo = { hold: "ask" as const, holdAction: null, askSteps: [{ text: "Open a terminal." }, { text: "Run:\n```bash\naz login\naz account show\n```" }] };
    expect(sayAskSteps(todo)).toBe("1. Open a terminal. 2. Run: `az login` …");
    expect(handedBackLine({ ...todo, askWorking: null } as unknown as Todo, "user", "a session can do this", new Date("2026-11-26T12:00:00Z"))).toBe(
      "**Handed back as work** by the user, 2026-11-26 12:00 UTC: a session can do this. It was an ask: 1. Open a terminal. 2. Run: `az login` …",
    );
  });
});
