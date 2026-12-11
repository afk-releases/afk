import { writeFileSync } from "node:fs";
import path from "node:path";
import { askHeldSetting, openHeldSettings, settleHeldSetting } from "../store/bound/audit";
import { putByEyeCheck } from "../store/bound/by-eye";
import { createCredential } from "../store/bound/credentials";
import { deferQuestion } from "../store/bound/deferred-questions";
import { setTodoEpic } from "../store/bound/epics";
import { addTodoNeed } from "../store/bound/needs";
import { approveClickOp, getTodo, setProductRole, setTodoAwait, setTodoIced, setTodoOnActivity, setTodoRest, setTodoSurfacesOn, setTodoOwner } from "../store/bound/products";
import { placeRow } from "../store/bound/roadmap";
import { addGroupMapping } from "../store/bound/roles";
import { createSession, setSessionStatus } from "../store/bound/sessions";
import { deleteSetting, setSetting } from "../store/bound/settings";
import { createTodo, fileHold, setTodoState } from "../store/bound/todo-writes";
import { isLiveStatus } from "../domain/sessions";
import { BY_HUMAN, type AskCheck, type AskStep, BY_PLATFORM } from "../domain/todos";
import type { StoredClickOp } from "../domain/click-ops";
import { markSeen } from "../inbox-push";
import { sharedInbox } from "../inbox";
import { neededKey } from "../approvals";
import { signInOnHub } from "../hub-sign-in";
import { macPerson } from "../people";
import { REVIVE_HOLD_KEY } from "../revive-hold";
import { PERSON_HEADER } from "../sign-in";
import { sessionStarts } from "../session-starts";
import { setClickOps } from "../click-ops-switch";
import { startClickOpRun } from "../store/bound/click-op-runs";
import { paneReach } from "../click-op-declared";
import { approvalPlatform } from "../click-op-approval.fixture";
import { type ActionBudget, type Board, type Call } from "./harness";

/** A fresh open todo on the first product, nobody on it. */
async function todo(b: Board, what = "Edited") {
  return await createTodo(b.products[0].id, `${what} ${b.step}`, BY_HUMAN, "A todo a page acts on.");
}

/** What an ask's working says. */
const WORKING = { wall: "physical" as const, platform: "A device", why: "Only a person holds the device.", tried: "The vault and the board's own keys." };

/**
 * A fresh open ask on the first product, filed by its hub's Do as a unit's
 * asks are, so its asker is a session: three steps and a wall, `check`
 * where one closes it, and `forTodos` the work it holds.
 */
async function ask(b: Board, opts: { check?: AskCheck | null; steps?: AskStep[]; forTodos?: string[]; what?: string; clickOp?: StoredClickOp } = {}) {
  const p = b.products[0];
  const { hold } = await fileHold({
    productId: p.id,
    hold: "ask",
    title: `${opts.what ?? "Ask"} ${b.step}`,
    body: "Its steps are the user's: the platform cannot take them.",
    action: null,
    steps: opts.steps ?? [1, 2, 3].map((i) => ({ text: `Step ${i}: what the user does, and where.` })),
    check: opts.check ?? null,
    working: WORKING,
    clickOp: opts.clickOp ?? null,
    filedBy: { creator: "agent", sessionId: p.hubSession },
    forTodos: opts.forTodos ?? [],
  });
  return hold;
}

/** An open click op (AFK-10219), holding a todo, as the ops manager files one. */
async function clickOp(b: Board) {
  const work = await todo(b, "Held work");
  return await ask(b, {
    what: "Make the App",
    forTodos: [work.id],
    clickOp: {
      effect: "The App exists on the platform and is installed on the fixture organisation.",
      reach: "the fixture organisation's repositories",
      undo: "Uninstall and delete the App",
      platform: "GitHub",
      account: "fixture-bot",
      hosts: ["github.com", "github.githubassets.com"],
      signIn: { kind: "screen" },
      keeps: [],
      uses: [],
      approvers: "production",
      approved: null,
    },
  });
}

/**
 * An open ask whose step takes a key, as a paste ask's pane saves it, and
 * whose check is that key on the product's Credentials card, so saving it
 * closes the ask through its check, as a real one's does.
 */
async function pasteAsk(b: Board) {
  const name = `BUDGET_KEY_${b.step}`;
  return await ask(b, {
    what: "Paste a key",
    steps: [{ text: "Make a key on the provider's console." }, { text: "Paste the key", paste: { name, scope: "product", jobs: ["do"] } }],
    check: { kind: "credential", scope: "product", name },
  });
}

/** A day `days` on, as the pane's day picker sends it. */
function dayOn(days: number) {
  return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

/** An ended Do on `todoId`, as a past run leaves one. */
async function endedDo(todoId: string) {
  const s = await createSession("todo", todoId, "Do", "do");
  await setSessionStatus(s.id, "ended");
  return s;
}

/** A card on Activity whose Do is live, on the quiet CLI. */
async function liveOnActivity(b: Board) {
  const t = await todo(b, "Live");
  const s = await sessionStarts.startTodoSession(t.id, undefined, "do", undefined, { by: null });
  // Up, as a card's Do is by the time a person closes it: a close ends only a live one, and a busy suite can be slower than the press.
  for (let i = 0; i < 500 && (s.status === "starting" || !isLiveStatus(s.status)); i++) await new Promise((r) => setTimeout(r, 10));
  return t;
}

/** A parked card: on Activity, its Do ended and resting a year out, as a unit's Active one. */
async function parked(b: Board) {
  const t = await todo(b, "Parked");
  await setTodoOnActivity(BY_PLATFORM, t.id, true);
  await endedDo(t.id);
  await setTodoRest(BY_PLATFORM, t.id, { at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(), why: "Waits on the world.", for: "blocked" });
  return t;
}

/** A todo placed at the end of the first product's order. */
async function placed(b: Board) {
  const t = await todo(b, "Placed");
  await placeRow(BY_PLATFORM, b.products[0].id, `todo:${t.id}`);
  return t;
}

/** An Inbox item's key, read off the Inbox as the page lists it. */
async function inboxKey(ref: string): Promise<string> {
  // Past the Inbox's settle (AFK-9105): what the arrange just wrote is the line's, which a settled read can leave out.
  const item = (await sharedInbox({ fresh: true })).items.find((i) => i.ref === ref);
  if (!item) throw new Error(`${ref} is not in the Inbox`);
  return item.key;
}

/** A question for the user, stored by `sessionId`, as a unit's are. */
async function storedQuestion(b: Board, sessionId: string, todoId: string | null) {
  return await deferQuestion({
    productId: b.products[0].id,
    todoId,
    sessionId,
    question: `Question ${b.step}: which way should this go, and why does it matter now?`,
    options: [
      { label: "Yes", description: "Go on as planned.", recommended: true },
      { label: "No", description: "Stop and say why." },
    ],
  });
}

/** A by-eye check waiting on the first product, its UX manager on. */
async function byEyeCheck(b: Board) {
  const p = b.products[0];
  if (!b.kept.uxOn) {
    await setProductRole(p.id, "ux_manager", true);
    b.kept.uxOn = "1";
  }
  const check = await putByEyeCheck({
    productId: p.id,
    item: `Drawer ${b.step}`,
    title: "Removing a drawer reads as one act",
    question: "Does removing a drawer read as one act?",
    bring: ["Your phone"],
    steps: ["Open Drawers", "Press Remove"],
    picture: null,
    surfaceRef: null,
    line: null,
    environment: "integration",
    setUp: "ux_manager",
    sessionId: null,
  });
  if (!check) throw new Error("the by-eye check was not put");
  return check;
}

/* ---------------------------------------------------------------------------
 * A hub, for the held settings and the approvals card: only a hub has them.
 * ------------------------------------------------------------------------- */

const ISSUER = "https://idp.budget.example";
const HUB_ENV: Record<string, string> = {
  AFK_HUB: "1",
  AFK_OIDC_ISSUER: ISSUER,
  AFK_HUB_ADMINS: JSON.stringify([{ subject: "budget-admin" }]),
};

function onHub() {
  Object.assign(process.env, HUB_ENV);
}

function offHub() {
  for (const k of Object.keys(HUB_ENV)) delete process.env[k];
}

/**
 * The area's setup: two people on a hub, the chart's Admin at All clients,
 * who asks for held settings, and a Guardrail approver, who answers them;
 * one lowering waiting, as `#lower` leaves one after each measure; and a
 * Do live on the first product, as the board always has one, so the ready
 * sweep a close nudges reads the same board from the first measure on (the
 * Starts measured add more).
 */
export async function todoSetup(b: Board) {
  await placed(b);
  // Click ops on, as Approve and its driver's presses need them (AFK-10220).
  await setClickOps(true);
  // Owned by the Mac's own person, who holds the subscription it runs on: unowned, it may not start once the hub's people are signed in.
  const live = await todo(b, "Live from the start");
  await setTodoOwner(BY_PLATFORM, live.id, await macPerson());
  await sessionStarts.startTodoSession(live.id, undefined, "do", undefined, { by: null });
  onHub();
  try {
    const guard = "budget-guardrail";
    await addGroupMapping({ value: guard, scope: { kind: "all" }, role: "guardrail", by: null });
    const sign = (subject: string, name: string) =>
      signInOnHub({ issuer: ISSUER, subject, name, email: null, groups: [guard], signedInAt: new Date().toISOString() });
    const admin = await sign("budget-admin", "Avery Quinn");
    const approver = await sign("budget-approver", "Jo Bell");
    b.kept.admin = admin.id;
    b.kept.adminName = admin.name;
    b.kept.approver = approver.id;
    await heldLowering(b);
  } finally {
    offHub();
  }
}

const byPerson = (personId: string) => ({ [PERSON_HEADER]: `person:${personId}` });

/** A lowering of the first product's Production approvals, asked for by the Admin and waiting. */
async function heldLowering(b: Board) {
  return await askHeldSetting({
    what: "approvals_needed",
    scope: { kind: "product", id: b.products[0].id },
    group: "production",
    value: "1",
    was: "2",
    by: { id: b.kept.admin, name: b.kept.adminName },
    byName: b.kept.adminName,
  });
}

/** The first product's Production approvals put back to `n`, nothing waiting on them; its scope's key. */
async function approvalsAt(b: Board, n: number) {
  const scope = { kind: "product" as const, id: b.products[0].id };
  for (const h of await openHeldSettings()) if (h.what === "approvals_needed") await settleHeldSetting(h.id, "withdrawn", null, null);
  if (n === 1) await deleteSetting(neededKey(scope, "production"));
  else await setSetting(neededKey(scope, "production"), String(n));
  return `product:${scope.id}`;
}

/** The actions only a hub has: each is arranged and called with `HUB_ENV` set, and every other on a Mac. */
const HUB_ACTIONS = new Set(["POST /api/held-settings/[id]", "DELETE /api/held-settings/[id]", "POST /api/approvals-needed#raise", "POST /api/approvals-needed#lower"]);

/* ---------------------------------------------------------------------------
 * The table.
 * ------------------------------------------------------------------------- */

// Every close also reads the credentials that name the todo, one statement, to take it off them (AFK-11139).
const ACTIONS: Record<string, ActionBudget> = {
  // Done, from the pane's menu (`useTodoActions`).
  "PATCH /api/todos/[id]#done": { most: { statements: 3 }, arrange: async (b) => ({ params: { id: (await todo(b)).id }, body: { state: "closed", outcome: "done" } }) },
  // Done on a todo every unit's open todo needs: the second product's hub,
  // opened again before each, so what its close frees grows with the board.
  "PATCH /api/todos/[id]#done-needed": { most: { statements: 3 },
    arrange: async (b) => {
      const hub = b.products[1].hub;
      if ((await getTodo(hub.id))?.state === "closed") await setTodoState(BY_PLATFORM, hub.id, "open");
      return { params: { id: hub.id }, body: { state: "closed", outcome: "done" } };
    },
  },
  // Done on a card on Activity whose Do is live: the close ends the Do.
  "PATCH /api/todos/[id]#done-live": { most: { statements: 4 }, arrange: async (b) => ({ params: { id: (await liveOnActivity(b)).id }, body: { state: "closed", outcome: "done" } }) },
  "PATCH /api/todos/[id]#wont-do": { most: { statements: 3 }, arrange: async (b) => ({ params: { id: (await todo(b)).id }, body: { state: "closed", outcome: "wont_do" } }) },
  // Won't do… on an open ask (`ask-reasons.ts`): a decline, with its reason.
  "PATCH /api/todos/[id]#decline": { most: { statements: 6 },
    arrange: async (b) => ({ params: { id: (await ask(b)).id }, body: { state: "closed", outcome: "wont_do", reason: "Moot now: the work went another way." } }),
  },
  // Done on an ask's pane (`AskPane`) whose check is a credential now on the card: it closes through the check.
  "PATCH /api/todos/[id]#ask-done": { most: { statements: 6 },
    arrange: async (b) => {
      const name = `BUDGET_DONE_${b.step}`;
      const a = await ask(b, { check: { kind: "credential", scope: "product", name } });
      // On disk too, as a saved key is: a Do on the product reads every credential it is given at its start.
      const file = path.join(/*turbopackIgnore: true*/ process.env.AFK_HOME!, `${name}.key`);
      writeFileSync(file, "budget-not-a-key\n", { mode: 0o600 });
      await createCredential({ productId: b.products[0].id }, name, ["do"], file);
      return { params: { id: a.id }, body: { state: "closed", outcome: "done" } };
    },
  },
  // Close anyway on an ask whose stored Key Vault check can't run: the platform reads no Key Vault (AFK-4533).
  "PATCH /api/todos/[id]#ask-anyway": { most: { statements: 4 },
    arrange: async (b) => ({
      params: { id: (await ask(b, { check: { kind: "key_vault_secret", vault: "budget-vault", secret: `budget-${b.step}` } })).id },
      body: { state: "closed", outcome: "done", anyway: true },
    }),
  },
  // Reopen, from the pane (`TodoDetail`).
  "PATCH /api/todos/[id]#reopen": { most: { statements: 2 },
    arrange: async (b) => {
      const t = await todo(b, "Closed");
      await setTodoState(BY_PLATFORM, t.id, "closed", "done", "user", null);
      return { params: { id: t.id }, body: { state: "open" } };
    },
  },
  // Schedule for a day, and Surface now on a scheduled one.
  "PATCH /api/todos/[id]#schedule": { most: { statements: 2 }, arrange: async (b) => ({ params: { id: (await todo(b)).id }, body: { surfacesOn: dayOn(30) } }) },
  "PATCH /api/todos/[id]#surface-now": { most: { statements: 2 },
    arrange: async (b) => {
      const t = await todo(b, "Scheduled");
      await setTodoSurfacesOn(BY_PLATFORM, t.id, dayOn(30));
      return { params: { id: t.id }, body: { surfacesOn: null } };
    },
  },
  // Ice and Thaw, from the pane's menu.
  "PATCH /api/todos/[id]#ice": { most: { statements: 2 }, arrange: async (b) => ({ params: { id: (await todo(b)).id }, body: { iced: true } }) },
  "PATCH /api/todos/[id]#thaw": { most: { statements: 2 },
    arrange: async (b) => {
      const t = await todo(b, "Iced");
      await setTodoIced(BY_PLATFORM, t.id, true);
      return { params: { id: t.id }, body: { iced: false } };
    },
  },
  // Lift the stop, from the todo's menu (AFK-5674): a todo a person took off Activity.
  "PATCH /api/todos/[id]#lift-stop": {
    arrange: async (b) => {
      const t = await todo(b, "Stopped");
      await setTodoOnActivity(BY_PLATFORM, t.id, true);
      await setTodoOnActivity(BY_PLATFORM, t.id, false);
      return { params: { id: t.id }, body: { stopped: false } };
    },
  },
  // Upkeep's Lift N stops on Plan (AFK-5674): three stopped todos at once.
  "POST /api/todos/bulk#lift-stops": {
    arrange: async (b) => {
      const ids: string[] = [];
      for (const n of [1, 2, 3]) {
        const t = await todo(b, `Stopped ${n}`);
        await setTodoOnActivity(BY_PLATFORM, t.id, true);
        await setTodoOnActivity(BY_PLATFORM, t.id, false);
        ids.push(t.ref);
      }
      return { params: {}, body: { ids, stopped: false } };
    },
  },
  // A milestone, last on its product's strip, on a todo in the product's epic.
  "PATCH /api/todos/[id]#milestone": { most: { statements: 3 },
    arrange: async (b) => {
      const t = await todo(b, "Milestone");
      await setTodoEpic(BY_PLATFORM, t.id, b.products[0].epic);
      return { params: { id: t.id }, body: { milestone: true } };
    },
  },
  // Lift, on a written wait (`WaitLine`).
  "PATCH /api/todos/[id]#lift": { most: { statements: 2 },
    arrange: async (b) => {
      const t = await todo(b, "Waiting");
      await setTodoAwait(BY_PLATFORM, t.id, { kind: "written", condition: "The supplier says the line is live." });
      return { params: { id: t.id }, body: { awaits: null } };
    },
  },
  // Save a key on a paste ask, which closes it through its credential check.
  "POST /api/todos/[id]/paste": { most: { statements: 15 }, arrange: async (b) => ({ params: { id: (await pasteAsk(b)).id }, body: { value: "budget-not-a-key" } }) },
  // Take off Activity, on a parked card's ⋯.
  "DELETE /api/todos/[id]/activity": { arrange: async (b) => ({ params: { id: (await parked(b)).id } }) },
  // A need chip's ×, cutting the need to a won't-do so the todo behind it may start.
  "DELETE /api/todos/[id]/needs": {
    arrange: async (b) => {
      const need = await todo(b, "Won't do");
      await setTodoState(BY_PLATFORM, need.id, "closed", "wont_do", "user", null);
      const t = await todo(b, "Behind");
      await addTodoNeed(BY_PLATFORM, t.id, need.id);
      return { params: { id: t.id }, query: `ref=${encodeURIComponent(need.ref)}` };
    },
  },
  // Place, with nothing outside the order to bring.
  "POST /api/todos/[id]/place#place": { arrange: async (b) => ({ params: { id: (await todo(b, "To place")).id }, body: { with: [] } }) },
  // Place, bringing an open need nobody has placed, as the press names it.
  "POST /api/todos/[id]/place#with-needs": {
    arrange: async (b) => {
      const need = await todo(b, "Need");
      const t = await todo(b, "To place");
      await addTodoNeed(BY_PLATFORM, t.id, need.id);
      return { params: { id: t.id }, body: { with: [need.ref] } };
    },
  },
  // Ice a placed row.
  "POST /api/todos/[id]/place#ice-row": { arrange: async (b) => ({ params: { id: (await placed(b)).id }, body: { ice: true } }) },
  "DELETE /api/todos/[id]/place": { arrange: async (b) => ({ params: { id: (await placed(b)).id } }) },
  // Can't do this… and Send as work… on an ask's pane (`ask-reasons.ts`); the hand-back's ask holds a todo, which it readies.
  "POST /api/todos/[id]/send-back": { arrange: async (b) => ({ params: { id: (await ask(b)).id }, body: { reason: "Step 2 names a page the console no longer has." } }) },
  // A tick on an ask's step (AFK-10866): one guarded write of the ask's ticks, which wakes nobody.
  "POST /api/todos/[id]/tick": { arrange: async (b) => ({ params: { id: (await ask(b)).id }, body: { step: 2, done: true }, headers: { [PERSON_HEADER]: `person:${(await macPerson()).id}` } }) },
  "POST /api/todos/[id]/hand-back": {
    arrange: async (b) => {
      const work = await todo(b, "Held work");
      return { params: { id: (await ask(b, { forTodos: [work.id] })).id }, body: { reason: "The CLI does this; an agent can run it." } };
    },
  },
  // A click op's Approve (AFK-10219): a vote on its gate, then its approval written on the click op.
  "POST /api/todos/[id]/approve": {
    arrange: async (b) => {
      const op = await clickOp(b);
      // The hash the pane draws, which binds the click op's platform (AFK-12280).
      return { params: { id: op.ref }, body: { hash: (await paneReach({ productId: op.productId, clickOp: op.clickOp! })).hash }, headers: { [PERSON_HEADER]: `person:${(await macPerson()).id}` } };
    },
  },
  // Open the sign-in, or Try again, on an approved click op (AFK-10220): a run, refused here for GitHub until its driver's guards are all in.
  "POST /api/todos/[id]/click-op/start": {
    arrange: async (b) => {
      const op = await clickOp(b);
      await approveClickOp(op.id, op.clickOp!.hash, { at: new Date().toISOString(), by: { id: (await macPerson()).id, name: "Avery" }, ...(await approvalPlatform(op)) });
      return { params: { id: op.ref }, headers: { [PERSON_HEADER]: `person:${(await macPerson()).id}` } };
    },
  },
  // Stop on a click op whose driver is starting (AFK-10220).
  "POST /api/todos/[id]/click-op/stop": {
    arrange: async (b) => {
      const op = await clickOp(b);
      await startClickOpRun(op.id, { id: null, name: "Avery" });
      return { params: { id: op.ref }, headers: { [PERSON_HEADER]: `person:${(await macPerson()).id}` } };
    },
  },
  // A code-back run's pasted code (AFK-11666), on a run still starting: the route reads the click op and its run, and refuses it, sending nothing, since no cell is watched here.
  "POST /api/todos/[id]/click-op/code": {
    status: 409,
    arrange: async (b) => {
      const op = await clickOp(b);
      await startClickOpRun(op.id, { id: null, name: "Avery" });
      return { params: { id: op.ref }, body: { code: `4/0Ab${"q".repeat(40)}` }, headers: { [PERSON_HEADER]: `person:${(await macPerson()).id}` } };
    },
  },
  // ▶ Start: a Do on a fresh todo, on the quiet CLI.
  "POST /api/todos/[id]/sessions": { status: 201, most: { statements: 31, by: "AFK-5394" }, arrange: async (b) => ({ params: { id: (await todo(b, "To start")).ref }, body: { mode: "do" } }) },
  // Reassign, to the Mac's one person (`OwnerLine`).
  // A person's press alone (AFK-13841): a machine is refused.
  "PATCH /api/todos/[id]/owner": { arrange: async (b) => ({ params: { id: (await todo(b)).id }, body: { personId: (await macPerson()).id }, headers: byPerson((await macPerson()).id) }) },
  // Runs on, given back to the product's pool (`RunsOnLine`, AFK-7264).
  "PATCH /api/todos/[id]/account": {
    arrange: async (b) => ({ params: { id: (await todo(b)).id }, body: { accountId: null }, headers: { [PERSON_HEADER]: `person:${(await macPerson()).id}` } }),
  },
  // Tools, set back to the account's way (`ToolsLine`, AFK-7507).
  "PATCH /api/todos/[id]/tools": {
    arrange: async (b) => ({ params: { id: (await todo(b)).id }, body: { toolsByCommand: false }, headers: { [PERSON_HEADER]: `person:${(await macPerson()).id}` } }),
  },
  // An epic's pill (`EpicPill`): its label and colour, on the first product's epic, whose members grow with the board.
  "PATCH /api/epics/[id]": {
    arrange: async (b) => ({ params: { id: b.products[0].epic }, body: { label: `Label ${b.step}`, colour: b.step % 2 ? "petrol" : "red" } }),
  },
  // A stored card's answer in the Inbox, an exploration's and a Do's: each goes back to its session, revived on the quiet CLI.
  "POST /api/questions/[id]/answer#exploration": {
    arrange: async (b) => {
      const s = await createSession("product", b.products[0].id, `Exploration ${b.step}`);
      await setSessionStatus(s.id, "ended");
      const q = await storedQuestion(b, s.id, null);
      return { params: { id: q.id }, body: { labels: ["Yes"], here: false } };
    },
  },
  "POST /api/questions/[id]/answer#do": {
    arrange: async (b) => {
      const t = await todo(b, "Asking");
      const s = await endedDo(t.id);
      const q = await storedQuestion(b, s.id, t.id);
      return { params: { id: q.id }, body: { labels: ["Other"], otherText: "Neither: do it the third way.", here: false } };
    },
  },
  // The Inbox's listed keys, each told once: the whole list as the page
  // opens, which the push tick has recorded; and one new item it has not
  // yet, whose sight alone is recorded (AFK-2806).
  "POST /api/inbox/seen#listed": {
    arrange: async () => {
      const keys = (await sharedInbox({ fresh: true })).items.filter((i) => i.settled === null).map((i) => i.key).slice(0, 500);
      await markSeen(keys);
      return { params: {}, body: { keys } };
    },
  },
  "POST /api/inbox/seen#fresh": {
    arrange: async (b) => ({ params: {}, body: { keys: [await inboxKey((await ask(b)).ref)] } }),
  },
  // An ask assigned to the Mac's one person, an Admin, from its pane's Assign… (AFK-13841): its push goes to nobody's device.
  "PATCH /api/inbox/assigned": {
    arrange: async (b) => {
      const hold = await ask(b);
      const me = (await macPerson()).id;
      return { params: {}, query: `scope=product:${b.products[0].id}`, body: { key: `ask:${hold.id}`, personId: me }, headers: byPerson(me) };
    },
  },
  // An item opened, already listed and so seen.
  "POST /api/inbox/opened": {
    arrange: async (b) => {
      const key = await inboxKey((await ask(b)).ref);
      await markSeen([key]);
      return { params: {}, body: { key } };
    },
  },
  // A held setting answered by a Guardrail approver, and one withdrawn by its asker, on a hub.
  "POST /api/held-settings/[id]": {
    arrange: async (b) => ({ params: { id: (await heldLowering(b)).id }, body: { approve: true }, headers: byPerson(b.kept.approver) }),
  },
  "DELETE /api/held-settings/[id]": { arrange: async (b) => ({ params: { id: (await heldLowering(b)).id }, headers: byPerson(b.kept.admin) }) },
  // The Approvals needed card, by an Admin on a hub: a raise is written; a lowering waits.
  "POST /api/approvals-needed#raise": {
    arrange: async (b) => ({ params: {}, body: { scope: await approvalsAt(b, 1), group: "production", value: 2 }, headers: byPerson(b.kept.admin) }),
  },
  "POST /api/approvals-needed#lower": {
    status: 202,
    arrange: async (b) => ({ params: {}, body: { scope: await approvalsAt(b, 3), group: "production", value: 2 }, headers: byPerson(b.kept.admin) }),
  },
  // A by-eye check's three presses, each telling the UX manager (woken on the quiet CLI).
  "POST /api/by-eye/[id]/accept": { arrange: async (b) => ({ params: { id: (await byEyeCheck(b)).id }, body: {} }) },
  "POST /api/by-eye/[id]/redirect": { arrange: async (b) => ({ params: { id: (await byEyeCheck(b)).id }, body: { words: "The confirm step reads as a second act." } }) },
  "POST /api/by-eye/[id]/set-up": { arrange: async (b) => ({ params: { id: (await byEyeCheck(b)).id }, body: {} }) },
  // Release the hold a restore put on revives, with why: on a Mac, by its one person.
  "POST /api/revive-hold": {
    arrange: async () => {
      await setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: new Date().toISOString(), why: "a restore", pending: true, uncarried: [] }));
      return { params: {}, body: { act: "release", why: "The carry ran by hand." } };
    },
  },
};

/** A todo's actions (AFK-3676): what its pane, its row, its card and an ask's pane send, and the Inbox's presses; a hub's on a hub. */
export const TODO_ACTIONS: Record<string, ActionBudget> = Object.fromEntries(
  Object.entries(ACTIONS).map(([key, budget]): [string, ActionBudget] => [key, HUB_ACTIONS.has(key) && !("exempt" in budget) ? { ...budget, env: HUB_ENV } : budget]),
);
