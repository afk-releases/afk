import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import * as wakes from "./wakes";
import { everyWakeTask, FIRST_STANDARD_PASS_TASK, isPlatformPrompt, PASS_TASK, SCHEDULED_PASS_TASK, wakePrompt, ROLE_WAKE_PROMPT, waitCarriesOutcome, type PlatformText, journeyRedirectedTask, journeyRedirectPrompt } from "./wakes";
import type { TodoWait } from "./domain/todos";
import { TODO_WAIT_KINDS, type TodoWaitKind, type WaitOf } from "./wait-kinds";
import { platformText } from "./platform-text";

/** The roll-up rule as it read before AFK-15055 rolled a small fix in rather than onto the big todo holding it. */
function beforeSmallFix(): string {
  const sentence = "A small fix inside a big filed todo, as your briefing measures them, is rolled in instead, naming that todo, and that todo, open or closed, gets a dated line (`edit_todo`) saying which part moved. ";
  expect(wakes.ROLL_UP_RULE).toContain(sentence);
  return wakes.ROLL_UP_RULE.replace(sentence, "");
}

/**
 * Registration by construction (AFK-1100): every fixed wake task `wakes.ts`
 * exports is one `isPlatformPrompt` knows, because `defineWake` is the only
 * way one is declared. Read off the module's exports, so a new `*_TASK`
 * written as a bare string fails here rather than drawing beneath its
 * session's name as though someone had typed it.
 */
describe("wakes", () => {
  const fixed = Object.entries(wakes)
    .filter(([name, value]) => typeof value === "string" && /_TASK(_FIRST)?$|^ARCH_PASS_PROMPT$/.test(name))
    .map(([, value]) => value as PlatformText);
  const tasks = [...fixed, ...Object.values(PASS_TASK), ...Object.values(SCHEDULED_PASS_TASK), ...Object.values(FIRST_STANDARD_PASS_TASK)];

  it("finds the fixed tasks it guards", () => {
    expect(fixed.length).toBeGreaterThan(15);
  });

  it("registers every fixed task it exports", () => {
    for (const task of tasks) expect([task.slice(0, 60), isPlatformPrompt(task)]).toEqual([task.slice(0, 60), true]);
    expect(new Set(everyWakeTask())).toEqual(new Set(tasks));
  });

  it("recognises each one unattended too", () => {
    for (const task of tasks) expect(isPlatformPrompt(wakePrompt(task, false))).toBe(true);
  });

  it("never recognises a person's words, or the role prompt a person sends", () => {
    expect(isPlatformPrompt("What is a preamble?")).toBe(false);
    expect(isPlatformPrompt(ROLE_WAKE_PROMPT)).toBe(false);
  });
});

/**
 * The mint stays home (AFK-1635): `sendPlatformMessage` and `wakeRole` take
 * only a `PlatformText`, and only these files make one, so a platform turn
 * written in any other module fails the typecheck and every one is where
 * `agent-prose.test.ts` reads it. A cast to the brand is the same mint by
 * another name.
 */
describe("the platform's own words", () => {
  const SRC = resolve(__dirname, "..");
  const MINTS = new Set([
    "lib/platform-text.ts",
    "lib/wakes.ts",
    "lib/preambles.ts",
    // The guardrail file keeps its texts where the hold reads them.
    "lib/guardrails/hold.ts",
    // And the scheduled passes' wakes, beside the predicate that matches them (AFK-2214).
    "lib/guardrails/scheduled-pass.ts",
    // And a delivery's verdict, whose texts the guarded verdict file keeps as the hold does (AFK-9443).
    "lib/delivery/verdict-holds.ts",
  ]);

  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return sources(path);
      return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
    });
  }

  it("are minted only in wakes.ts, preambles.ts and the guarded files that keep their texts", () => {
    const minted: string[] = [];
    for (const path of sources(SRC)) {
      const file = relative(SRC, path);
      if (MINTS.has(file)) continue;
      const text = readFileSync(path, "utf8");
      for (const m of text.matchAll(/\bplatformText\s*\(|\bas\s+PlatformText\b/g)) minted.push(`${file}: ${m[0]}`);
    }
    expect(minted).toEqual([]);
  });

  it("finds the mints it allows, so the pattern still matches", () => {
    const wakesSource = readFileSync(join(SRC, "lib/wakes.ts"), "utf8");
    expect(wakesSource.match(/\bplatformText\s*\(/g)?.length ?? 0).toBeGreaterThan(20);
  });
});

describe("the accessibility check's wake", () => {
  it("says how many places went unsettled, and apart how many it couldn't scroll through in time (AFK-2511)", () => {
    expect(wakes.a11yWords(0, 0)).toBe(wakes.A11Y_WAKE_TASK);
    const both = wakes.a11yWords(1, 2);
    expect(both).toContain("This read left 1 page and width unsettled");
    expect(both).toContain("It ran out of time before it had scrolled through 2 pages and widths, so target-size and color-contrast there");
    expect(wakes.a11yWords(0, 1)).not.toContain("unsettled:");
    // Places it couldn't read at all, apart (AFK-2750), and the unsettled words no longer blame the walk's budget.
    const failed = wakes.a11yWords(1, 0, 2);
    expect(failed).toContain("It couldn't read 2 pages and widths at all: each failed on every try");
    expect(failed).toContain("at the 15 s cap, so what draws late there may be missing");
    expect(failed).not.toContain("5 minutes");
    // Each points to the requests still out, that held the place (AFK-6723).
    expect(failed).toContain("each with the requests still `waiting` at the cap and how long each had waited");
    expect(failed).toContain("why it `failed` and the requests its page was still `waiting` on then");
  });
});

describe("the alert poll's words", () => {
  it("opens with the alert wake's task and names each group it is for, by label or else key, and a lost wake's again (AFK-4671)", () => {
    const words = wakes.alertWords([
      { groupKey: "hub-server:repack", label: "afk.git held unrepacked", state: "bad", again: false },
      { groupKey: "docs_export:afk", label: null, state: "ok", again: true },
    ]);
    expect(words.startsWith(wakes.ALERT_WAKE_TASK)).toBe(true);
    expect(words).toContain("The groups this is for:\n- afk.git held unrepacked: bad.\n- docs_export:afk: ok, again: the session last told of it ended before reading the alerts.");
  });

  /* ask_questions takes no `interrupt` mark since AFK-687, and no sitting
     holds questions since AFK-675: the words name the Inbox's routes (AFK-12617). */
  it("name the Inbox's routes, and no interrupt mark, sitting or deck, in the task and as told", () => {
    const told = wakes.alertWords([{ groupKey: "hub-server:repack", label: null, state: "bad", again: false }]);
    for (const words of [wakes.ALERT_WAKE_TASK, told]) {
      expect(words).not.toContain("interrupt");
      expect(words).not.toContain("sitting");
      expect(words).not.toContain("deck");
      expect(words).toContain("What the runbook leaves to the user goes to their Inbox, which pushes each item to them as it arrives");
      expect(words).toContain("with ask_questions marked `for_user`");
      expect(words).toContain("with file_ask");
      expect(words).toContain("with file_trust");
    }
  });

  /* What the retired entry matches is the bare task and a roll-up rule after
     it; an attended alert wake carries its groups after the task, so neither
     the live task nor the retired one matches that prompt exactly. */
  it("still reads the task as it was before AFK-12617, with the roll-up rule after it, as the platform's", () => {
    const task = wakes.ALERT_WAKE_TASK.split("\n\n")[0].replace(
      "What the runbook leaves to the user goes to their Inbox, which pushes each item to them as it arrives: a question only they can answer, with ask_questions marked `for_user`; a delivery the Ops policy reserves to them, whose confirming deliver puts it there; an act only their hand can do, with file_ask; and trust the accepted policy lacks, with file_trust.",
      "Otherwise, where this product has sittings, interrupt the user only for harm already happening that waiting for the next sitting makes worse, with ask_questions marked `interrupt: harm`, and file the rest as an ask or a trust todo for the deck; where it has none, put it to the user.",
    );
    const before = `${task}\n\n${wakes.ROLL_UP_RULE}`;
    expect(before).not.toBe(wakes.ALERT_WAKE_TASK);
    expect(isPlatformPrompt(before)).toBe(true);
    expect(isPlatformPrompt(task)).toBe(false);
  });
});

describe("the Working agreement's drafting wake (AFK-12389)", () => {
  it("quotes the security levels each issue type offers, and has the drafter name one as confidential", () => {
    const said = { issueTypes: [{ name: "Bug", required: [], securityLevels: ["Restricted"] }], labels: [] };
    const words = wakes.workingAgreementDraftTask("Acme desk", { name: "Jira", said });
    expect(words).toContain(JSON.stringify(said));
    expect(words).toContain("where the tracker lists securityLevels, confidential is one of the levels your issue_type lists, by its name, and none only where that list is empty");
  });
});

describe("the Install now failed wake (AFK-5422)", () => {
  const base = { productName: "afk", sha: "0123456789abcdef0123456789abcdef01234567", deliveryId: "dl1", tail: ["Error: not a valid chart repository (token [redacted: GitHub token …QQQQ])", "✗ deploy/hub/install.sh hub (diff) exited 1"] };

  it("says a press that failed before anything ran left the delivery evaluated, with the tail and no holdings where none stand", () => {
    const words = wakes.installFailedTask({ ...base, state: "evaluated", holds: [] });
    expect(words).toContain("Install now failed on afk's prepared release, afk 0123456789ab (delivery dl1), before anything ran, so the delivery is still evaluated and Install now still offers it to a person.");
    expect(words).toContain("```\nError: not a valid chart repository (token [redacted: GitHub token …QQQQ])\n✗ deploy/hub/install.sh hub (diff) exited 1\n```");
    expect(words).not.toContain("this delivery holds");
    expect(words).not.toContain("delivery reads failed");
    expect(words).toContain("leave the release for a person to press again");
    expect(words).toContain("prepare a release in its place with prepare_release");
    expect(words).toContain("Confirm nothing on the release target: Install now is the user's press.");
    expect(words).toContain("You are told of each delivery and cause once.");
  });

  it("says a delivery that failed while it ran reads failed, and lists what stands on it", () => {
    const words = wakes.installFailedTask({ ...base, state: "failed", holds: ["AFK-7 waits on the hub delivery", "your question to Laurence on dl1"] });
    expect(words).toContain("(delivery dl1), while the hub delivery ran, so the delivery reads failed.");
    expect(words).not.toContain("still evaluated");
    expect(words).toContain("While it stands, this delivery holds:\n- AFK-7 waits on the hub delivery\n- your question to Laurence on dl1");
    expect(words).toContain("withdraw any question or card of yours that stands on this delivery");
  });
});

describe("the wakes that send a reader to one delivery's whole record (AFK-10532)", () => {
  it("name the delivery by id, since list_deliveries summarises its evidence, change set and output", () => {
    expect(wakes.TARGETS_BREACH_WAKE_TASK).toContain("Call list_deliveries for that target, then again naming its latest delivery as `delivery`: that delivery's `targets` lines show what was read");
    expect(wakes.heldPromotionTask({ productName: "afk", held: [{ target: "prd", version: "c".repeat(40), deliveryId: "dl1", judgement: null }] })).toContain("Read each with list_deliveries, naming it as `delivery` for its change set whole.");
    expect(wakes.installFailedTask({ productName: "afk", sha: "0".repeat(40), deliveryId: "dl1", state: "failed", tail: [], holds: [] })).toContain("as the delivery's row keeps it (list_deliveries, naming it as `delivery`):");
  });

  /* The retired text carries the roll-up rule as it read then, which
     AFK-11294 reworded: the literal keeps it word for word. */
  it("still recognises the breach wake as it read before", () => {
    const task = wakes.TARGETS_BREACH_WAKE_TASK.split("\n\n")[0].replace("Call list_deliveries for that target, then again naming its latest delivery as `delivery`: that delivery's `targets` lines show", "Call list_deliveries for that target: the `targets` lines on the latest delivery show");
    const rule = beforeSmallFix().replace("its title names the work the findings ask for, opening with its verb,", "its title says what was found, in words,");
    const before = `${task}\n\n${rule}`;
    expect(before).not.toBe(wakes.TARGETS_BREACH_WAKE_TASK);
    expect(isPlatformPrompt(before)).toBe(true);
  });
});

/**
 * Each kind says whether its wait carries news (AFK-2588): a verify or
 * landing wait with its outcome, any retired `verdicts` wait, and any wait
 * marked impossible; the rest never. Keyed by every kind, so a new one fails
 * tsc here until its waits are named.
 */
describe("the release gate's lost runs wake (AFK-11878)", () => {
  const runs = [
    { id: "run-a", how: "was interrupted", tail: "[afk] afk restarted while this check ran" },
    { id: "run-b", how: "timed out", tail: "" },
  ];
  const text = wakes.releaseRunsLostTask({ product: "Fixture", repo: "app", check: "suite", sha: "1a2b3c4d5e6f", runs });

  it("names each run and how the line lost it, quoting a tail only where the run left one", () => {
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toEqual(["- run-a: was interrupted, ending `[afk] afk restarted while this check ran`", "- run-b: timed out"]);
    expect(text).toContain("The line lost Fixture's whole suite at app 1a2b3c4 2 times");
  });

  it("sends the tech lead to the endings it quotes and to add_todo, never to a read of check_runs", () => {
    expect(text).toContain("Read each run's ending above for why the line lost it");
    expect([...new Set(text.match(/\b[a-z]+_[a-z_]+\b/g))]).toEqual(["add_todo"]);
  });
});

describe("waitCarriesOutcome", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const bare: { [K in TodoWaitKind]: WaitOf<K> } = {
    todo: { kind: "todo", todoId: "t1", ref: "AFK-1" },
    session: { kind: "session", name: "afk/do/AFK-1" },
    health: { kind: "health", url: "http://localhost:1/health", commit: SHA },
    sitting: { kind: "sitting" },
    card: { kind: "card" },
    role: { kind: "role", role: "tech lead" },
    origin: { kind: "origin", sessionId: "s1", name: "afk/role/AFK-1" },
    guardrail: { kind: "guardrail", holdId: "h1" },
    verdicts: { kind: "verdicts", repo: "afk", through: SHA, roles: [] },
    verify: { kind: "verify", verificationId: "v1", repo: "afk", branch: "b", round: 1 },
    landing: { kind: "landing", landingId: "l1", repo: "afk", branch: "b" },
    accepted: { kind: "accepted", repo: "afk", branch: "b", head: "0123456789abcdef" },
    room: { kind: "room", cellId: "cell-1", holder: "session:s1", since: "2026-11-16T15:00:00.000Z", need: 5 },
    copy: { kind: "copy", group: "afk-tw-afk-1-copy", name: "copy", state: "queued", place: 1 },
    delivery: { kind: "delivery", target: "hub", repo: "afk", commit: SHA },
    install: { kind: "install", commit: SHA },
    colima_restart: { kind: "colima_restart", after: "2026-10-25T00:00:00.000Z" },
    check: { kind: "check", check: { kind: "key_vault_secret", vault: "v", secret: "s" } },
    written: { kind: "written", condition: "something holds" },
    occurrence: { kind: "occurrence", occurrence: { on: "export" }, after: "2026-11-29T10:00:00.000Z" },
    needs: { kind: "needs" },
  };
  const carrying: TodoWait[] = [
    { ...bare.verify, outcome: "passed" },
    { ...bare.verify, outcome: "sent_back" },
    { ...bare.landing, outcome: "landed" },
    { ...bare.landing, outcome: "conflict" },
    bare.verdicts,
    { ...bare.verdicts, failed: "lapsed" },
    { ...bare.sitting, impossible: "the card was withdrawn" },
    { ...bare.card, impossible: "the card was withdrawn" },
    { ...bare.role, impossible: "the role is off" },
    { ...bare.origin, impossible: "the session ended" },
    { ...bare.delivery, impossible: "the target is gone" },
  ];

  it("holds a bare wait of every kind", () => {
    expect(Object.keys(bare).sort()).toEqual([...TODO_WAIT_KINDS].sort());
  });

  it("says only a verdicts wait, and a Colima wait that can no longer happen, carry news where nothing was written onto them", () => {
    for (const kind of TODO_WAIT_KINDS) expect([kind, waitCarriesOutcome(bare[kind])]).toEqual([kind, kind === "verdicts" || kind === "colima_restart"]);
  });

  it("says a wait carries news once its outcome or impossibility is written onto it", () => {
    for (const wait of carrying) expect([wait, waitCarriesOutcome(wait)]).toEqual([wait, true]);
  });

  it("says a kind a later release wrote carries none", () => {
    expect(waitCarriesOutcome({ kind: "later", outcome: "passed", impossible: "x" } as unknown as TodoWait)).toBe(false);
  });
});

// AFK-2732: a burst's editors are named once each, in the order they edited, and the platform leads with a capital.
describe("todoEditedByMessage", () => {
  it("names each editor and asks for read_todo", () => {
    const said = wakes.todoEditedByMessage("AFK-7", ['"AFK-2596"', '"Ada"', "the platform"], "2026-10-25T17:03:20.885Z");
    expect(said).toMatch(/^"AFK-2596", "Ada" and the platform edited AFK-7's title or body, last at 2026-10-25 17:03 UTC,/);
    expect(said).toContain("read_todo AFK-7 before you carry on");
    expect(wakes.todoEditedByMessage("AFK-7", ["the platform"], "2026-10-25T17:03:20Z")).toMatch(/^The platform edited /);
  });
});

// AFK-2424: a pass woken on the schedule before the rename is still that pass, and still guarded, when an answer revives it.
describe("a scheduled pass woken before the codebase pass's rename", () => {
  it("is still the architecture job's scheduled pass", async () => {
    const { scheduledPassOf, isScheduledPassPrompt } = await import("./guardrails/scheduled-pass");
    const before = "Use the afk:improve-codebase-architecture skill to run an architecture pass on this product. This pass runs on the product's schedule: walk only what changed since its last stamp, and stamp it with record_architecture_pass as your last act, whatever it found.";
    expect(scheduledPassOf(wakePrompt(platformText(before), false))).toBe("architecture");
    expect(isScheduledPassPrompt(before)).toBe(true);
    expect(scheduledPassOf(wakePrompt(SCHEDULED_PASS_TASK.architecture, false))).toBe("architecture");
  });
});

// AFK-7266: the scheduled UX pass walks its changed range and the surfaces its rotation has due.
describe("the scheduled UX pass's wake", () => {
  it("names the changed range and the rotation", () => {
    expect(SCHEDULED_PASS_TASK.ux).toContain("This pass runs on the product's schedule: walk what changed since its last stamp and the surfaces its rotation has due");
    expect(SCHEDULED_PASS_TASK.ux).not.toContain("walk only");
  });

  it("still guards a pass woken with the text before the rotation, when an answer revives it", async () => {
    const { scheduledPassOf, isScheduledPassPrompt } = await import("./guardrails/scheduled-pass");
    const { scheduledPassGuarded } = await import("./guardrails/approval");
    const before = "Use the afk:improve-ux skill to run a UX pass on this product. This pass runs on the product's schedule: walk only what changed since its last stamp, and stamp it with record_ux_pass as your last act, whatever it found.";
    const first = wakePrompt(platformText(before), false);
    expect(scheduledPassOf(first)).toBe("ux");
    expect(isScheduledPassPrompt(first)).toBe(true);
    expect(isPlatformPrompt(first)).toBe(true);
    expect(scheduledPassGuarded({}, first).disallowedTools).toEqual(["Agent", "Task", "Workflow"]);
    expect(scheduledPassOf(wakePrompt(SCHEDULED_PASS_TASK.ux, false))).toBe("ux");
  });
});

describe("a journey's Redirect (AFK-1862)", () => {
  const said = {
    ref: "FIX-110",
    title: "A guest orders a coffee",
    sha: "a".repeat(40),
    recording: "r1",
    step: 2,
    stepTitle: "Choose oat milk",
    words: "Offer oat barista too.",
    by: "Avery Quinn",
    page: "/p/fixture/journeys/FIX-110",
  };

  it("tells the product manager to name the journey on the criteria it writes, with the words quoted", () => {
    const text = journeyRedirectedTask(said);
    expect(text).toContain('Avery Quinn said: "Offer oat barista too."');
    expect(text).toContain("set_acceptance");
    expect(text).toContain("`Journey:` line naming FIX-110");
  });

  it("asks an exploration, which writes criteria where the product manager is off (AFK-3634), to name the journey on them", () => {
    const text = journeyRedirectPrompt(said);
    expect(text).toContain('Avery Quinn said: "Offer oat barista too."');
    expect(text).toContain("add_todo");
    expect(text).toContain("set_acceptance");
    expect(text).toContain("`Journey:` line naming FIX-110");
    expect(text).not.toContain("changes its test");
  });
});

/*
 * A retired wake is kept word for word so `isPlatformPrompt` still knows the
 * sessions it started (AFK-3588's Verify, F1). One built from a live rule
 * changed whenever that rule was reworded, and stopped matching: so every
 * entry is a literal, which this reads off the source.
 */
describe("the retired wake tasks", () => {
  it("are literals, never built from a live constant", () => {
    const path = resolve(__dirname, "wakes.ts");
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const list = source.statements
      .filter(ts.isVariableStatement)
      .flatMap((s) => [...s.declarationList.declarations])
      .find((d) => ts.isIdentifier(d.name) && d.name.text === "RETIRED_WAKE_TASKS");
    expect(list?.initializer && ts.isArrayLiteralExpression(list.initializer)).toBe(true);
    const entries = (list!.initializer as ts.ArrayLiteralExpression).elements;
    expect(entries.length).toBeGreaterThan(10);
    const built = entries.filter((e) => !ts.isStringLiteral(e) && !ts.isNoSubstitutionTemplateLiteral(e));
    expect(built.map((e) => e.getText().slice(0, 80))).toEqual([]);
    for (const e of entries) expect(isPlatformPrompt((e as ts.StringLiteral).text)).toBe(true);
  });

  it("keep retired finding wakes' words as literals too (AFK-12617)", () => {
    const path = resolve(__dirname, "wakes.ts");
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const list = source.statements
      .filter(ts.isVariableStatement)
      .flatMap((s) => [...s.declarationList.declarations])
      .find((d) => ts.isIdentifier(d.name) && d.name.text === "RETIRED_FINDING_TASKS");
    expect(list?.initializer && ts.isArrayLiteralExpression(list.initializer)).toBe(true);
    const entries = (list!.initializer as ts.ArrayLiteralExpression).elements;
    expect(entries.length).toBeGreaterThan(0);
    const built = entries.filter((e) => !ts.isStringLiteral(e) && !ts.isNoSubstitutionTemplateLiteral(e));
    expect(built.map((e) => e.getText().slice(0, 80))).toEqual([]);
    for (const e of entries) expect(isPlatformPrompt(`${(e as ts.StringLiteral).text}\n\n${wakes.ROLL_UP_RULE}`)).toBe(true);
  });
});

/**
 * What a session is told after its runner was lost (AFK-4213): every revive
 * of a turn cut off partway says no person gave the cut-off call the result
 * its transcript shows (AFK-8045), and only a pod's end says /tmp went and
 * $AFK_SCRATCH, on /afk-disk (AFK-8121), did not, since a runner's death or
 * afk's restart reaches sessions outside a cell too, which keep their /tmp.
 */
describe("the revive after a runner's loss", () => {
  const cutOff = "no person declined, stopped or rejected anything";
  const tmp = "The new pod's /tmp starts empty: anything you had there is gone, while /afk-disk, $AFK_SCRATCH with it, is as it was.";
  const words = 'Usage of EmptyDir volume "tmp" exceeds the limit "4Gi".';

  it("says what a move by eviction past a cap of the disk's means for the work, and that a sessions.local disk went with its pod (AFK-9717)", () => {
    const told = wakes.runnerMovedMessage(`evicted: ${words}`, "2.0 GiB", "tmp");
    expect(told).toContain("Its words name the `tmp` volume: /tmp is on your session's own disk, /afk-disk, beside $AFK_SCRATCH and your home, so the same work writing as much there fills that disk again");
    expect(told).not.toContain("put large data");
    expect(told).toContain(tmp);
    expect(told).toContain(cutOff);
    // A sessions.local disk was an emptyDir that went with its pod, so its new pod's disk starts empty (AFK-9717).
    const local = wakes.runnerMovedMessage('evicted: Usage of EmptyDir volume "disk" exceeds the limit "16Gi".', "2.0 GiB", "disk");
    expect(local).toContain("Its words name the `disk` volume");
    expect(local).toContain(wakes.POD_DISK_GONE);
    expect(local).not.toContain(tmp);
    expect(wakes.runnerMovedMessage("evicted", "2.0 GiB")).not.toContain("Its words name");
  });

  it("says /tmp went after a move, no longer that the workspace is as it was", () => {
    const moved = wakes.runnerMovedMessage("evicted for memory", "2.5 GiB");
    expect(moved).toContain(tmp);
    expect(moved).toContain(cutOff);
    expect(moved).not.toContain("workspace and transcript are as they were");
  });

  it("says why a move by eviction went, in the kubelet's words, and what /tmp's cap means where they name it (AFK-4728)", async () => {
    const { evictionCause, moveReason } = await import("./cells/moves");
    const memory = "The node was low on resource: memory. Threshold quantity: 100Mi, available: 80Mi.";
    const advice = "/tmp is on your session's own disk, /afk-disk, beside $AFK_SCRATCH and your home, so the same work writing as much there fills that disk again: delete what you no longer need there (old clones in $AFK_SCRATCH, test runs' temp dirs in /tmp) before you run it again.";
    const told = (message: string | null) => wakes.runnerMovedMessage(moveReason("evicted", message), "2.0 GiB", evictionCause(message) === "tmp" ? "tmp" : null);
    expect(told(words)).toContain(`The pod your session ran in went (evicted: ${words}), so`);
    expect(told(words)).toContain(`Its words name the \`tmp\` volume: ${advice}`);
    expect(told(memory)).toContain("went (evicted for memory), so");
    expect(told(memory)).not.toContain(memory);
    expect(told(null)).toContain("went (evicted), so");
    for (const m of [memory, null]) expect(told(m)).not.toContain(advice);
    for (const m of [words, memory, null]) {
      expect(told(m)).toContain("which requests 2.0 GiB of memory");
      expect(told(m)).toContain(tmp);
      expect(told(m)).toContain(cutOff);
    }
  });

  it("says in every revive of a turn cut off partway that no person gave a cut-off call its result, and /tmp only after a pod's end", () => {
    const midTurn = [wakes.RUNNER_DIED_MESSAGE.mid_turn, wakes.RUNNER_DIED_RESTARTED_MESSAGE.mid_turn, wakes.RUNNER_LOST_MESSAGE.mid_turn, wakes.RUNNER_LOST_MESSAGE.cell_moved];
    for (const told of midTurn) expect(told).toContain(cutOff);
    const elsewhere = [...midTurn, wakes.RUNNER_DIED_MESSAGE.waiting_on_task, wakes.RUNNER_DIED_RESTARTED_MESSAGE.waiting_on_task, wakes.RUNNER_LOST_MESSAGE.waiting_on_task];
    for (const told of elsewhere) expect(told).not.toContain("$AFK_SCRATCH");
  });

  it("says whatever result a cut-off call shows was no person's, quoting the CLI's words, and to make it again only where it took no effect (AFK-8045)", () => {
    const told = [
      wakes.RUNNER_DIED_MESSAGE.mid_turn,
      wakes.RUNNER_DIED_RESTARTED_MESSAGE.mid_turn,
      wakes.RUNNER_LOST_MESSAGE.mid_turn,
      wakes.RUNNER_LOST_MESSAGE.cell_moved,
      wakes.runnerMovedMessage("preempted for higher-priority work", "3.0 GiB"),
      wakes.afterRestart(wakes.runnerMovedMessage("preempted for higher-priority work", "3.0 GiB")),
    ];
    for (const m of told) {
      expect(m).toContain("A call that was running when your session was lost never finished, whatever result your transcript gives it");
      expect(m).toContain(`"The user doesn't want to proceed with this tool use"`);
      expect(m).toContain(`"STOP what you are doing and wait for the user"`);
      expect(m).toContain(`"[Request interrupted by user for tool use]"`);
      expect(m).toContain("don't wait for anyone, ask anyone about that call or tell anyone they stopped it");
      expect(m).toContain("only where it did not, make it again as it was");
      expect(m).not.toContain("shows it as interrupted");
      expect(m).not.toContain("on resume");
    }
  });

  it("no longer names the store as a runner death's likeliest cause, and names a pod's end", () => {
    for (const told of Object.values(wakes.RUNNER_DIED_MESSAGE)) {
      expect(told).not.toContain("Most often");
      expect(told).toContain("the pod it ran in may have ended (evicted, killed for memory, or its node lost)");
    }
  });
});

describe("need ends the reader can't see (AFK-4540)", () => {
  it("says them once, last, and as a count where there are more than one", async () => {
    const { needsWrittenMessage, staleParkMessage } = await import("./wakes");
    const { HIDDEN_TODO } = await import("./wait-loops");
    expect(String(needsWrittenMessage("AFK-9", ["AFK-2", HIDDEN_TODO, HIDDEN_TODO], "AFK-1"))).toContain(
      `has written AFK-2 and 2 todos on products you can't see as needs of AFK-9`,
    );
    const park = String(staleParkMessage({ ref: "AFK-9", title: "Work", parkedSince: "2026-11-01", waitingOn: null, why: null, holds: [{ ref: HIDDEN_TODO, title: "" }, { ref: "AFK-3", title: "Mine" }] }));
    expect(park).toContain(`AFK-3 "Mine" and ${HIDDEN_TODO} need it`);
  });
});

/*
 * AFK-4688. Every finding wake ends with the roll-up rule, which is also the
 * text a live session spots it by; a wake that finds nothing to file, or one
 * a person starts, does not carry it.
 */
describe("a finding wake's roll-up rule", () => {
  it("rides in every finding wake's words, registered as it is told", () => {
    const fixed = [
      wakes.ALERT_WAKE_TASK,
      wakes.VULN_WAKE_TASK,
      wakes.ROUTE_WAKE_TASK,
      wakes.STALL_WAKE_TASK,
      wakes.A11Y_WAKE_TASK,
      wakes.TARGETS_BREACH_WAKE_TASK,
      wakes.TRANSCRIPT_REVIEW_WAKE_TASK,
      wakes.TRANSCRIPT_REVIEW_BY_SESSION_WAKE_TASK,
      wakes.PROPOSE_DELIVERY_WAKE_TASK,
      wakes.CONFIRM_DELIVERY_WAKE_TASK,
      wakes.PREPARE_RELEASE_WAKE_TASK,
    ];
    for (const task of fixed) {
      expect(task.endsWith(`\n\n${wakes.ROLL_UP_RULE}`)).toBe(true);
      expect(isPlatformPrompt(task)).toBe(true);
    }
    const built = [
      wakes.routeWords([]),
      wakes.stallWords([]),
      wakes.a11yWords(1),
      wakes.boardOutgrownTask([{ count: "todos", real: 10, held: 20 }]),
      wakes.workReviewedTask("AFK-1"),
    ];
    for (const task of built) expect(task).toContain(wakes.ROLL_UP_RULE);
    expect(wakes.rolledUp("x")).toBe(`x\n\n${wakes.ROLL_UP_RULE}`);
  });

  /* AFK-11294: an attended finding wake started under a roll-up rule since
     reworded is still the platform's words, for the rule AFK-15055 replaced,
     the one AFK-11260 replaced and the one AFK-9452 replaced; a typed prompt
     ending with one isn't. */
  it("still knows a finding wake started under an outgoing rule", () => {
    const task = wakes.PREPARE_RELEASE_WAKE_TASK.slice(0, -wakes.ROLL_UP_RULE.length);
    const titled = "its title names the work the findings ask for, opening with its verb, and its body names the wake, its date and the refs it read, and holds";
    const outgoing = [
      titled,
      "its title says what was found, in words, and its body names the wake, its date and the refs it read, and holds",
      "its title names the wake and what it found, and its body holds",
    ];
    for (const words of outgoing) {
      const rule = beforeSmallFix().replace(titled, words);
      expect(rule).not.toBe(wakes.ROLL_UP_RULE);
      expect(isPlatformPrompt(`${task}${rule}`)).toBe(true);
      expect(isPlatformPrompt(`Please look at this.\n\n${rule}`)).toBe(false);
    }
  });

  /* AFK-7703: a work review files what is still owed, so its words, for a
     product manager and any other filer, end with the rule as every finding
     wake's do. */
  it("ends the work review's words, for every reader", () => {
    const group = {
      plans: [],
      designs: [],
      documents: [],
      members: [{ ref: "AFK-2", title: "m", outcome: "done" as const, body: null, epic: null, filed: [] }],
      epics: [],
    };
    for (const reader of [{}, { productManager: true }]) {
      const task = wakes.workReviewTask(group, reader);
      expect(task.endsWith(`\n\n${wakes.ROLL_UP_RULE}`)).toBe(true);
      expect(task.startsWith("**Everything you filed is now closed")).toBe(true);
    }
  });

  it("is not in a wake a person starts, nor in one that files no findings", () => {
    for (const task of [PASS_TASK.architecture, PASS_TASK.ux, PASS_TASK.security, FIRST_STANDARD_PASS_TASK.attended, wakes.EXPIRY_WAKE_TASK, wakes.ASK_CHECK_WAKE_TASK, wakes.DELIVERY_LEAD_DAILY_TASK]) {
      expect(task).not.toContain(wakes.ROLL_UP_RULE);
    }
  });
});

/* AFK-9507: no ref names an earlier round's head once a push replaces it, so a later round's task names each in full, and how to fetch it. */
/* AFK-10253: a hub with no query_history connection for the platform role serves it to no one there. */
describe("the board-size wake", () => {
  it("names query_history only where the hub names its connection", () => {
    const outgrown = [{ count: "todos", real: 10, held: 20 }];
    expect(wakes.boardOutgrownTask(outgrown)).toContain("reading each with query_history");
    const without = wakes.boardOutgrownTask(outgrown, false);
    expect(without).not.toContain("query_history");
    expect(without).toContain("citing this reading of it as its source in REAL's comment");
  });
});

describe("a later Verify round's task", () => {
  const passed = "1".repeat(40);
  const sentBack = "2".repeat(40);
  const v = { round: 3, repoName: "app", branch: "b", headSha: "3".repeat(40), proof: "ran it", disputes: [], rulings: [] };
  const earlier = [
    { round: 1, state: "passed" as const, headSha: passed, findings: [], note: null },
    { round: 2, state: "sent_back" as const, headSha: sentBack, findings: [], note: null },
  ];

  it("names each earlier round's head in full, and says it is fetched by that full sha", () => {
    const task = String(wakes.verifyTask("AFK-1", v, earlier));
    expect(task).toContain(`- Round 1 passed an earlier change, at ${passed}; the branch has changed since.`);
    expect(task).toContain(`- Round 2, at ${sentBack}, sent it back with these findings`);
    expect(task).toContain("afk's remote still serves it to `git fetch origin <sha>` by the full sha above, never an abbreviated one");
    expect(task).toContain("rule 1.3");
  });

  it("says nothing of earlier heads on a first round", () => {
    expect(String(wakes.verifyTask("AFK-1", { ...v, round: 1 }, []))).not.toContain("git fetch origin");
  });
});

describe("Proof session's stored answers, as the asker hears them (AFK-9601)", () => {
  const row = (q: string, pressedBy?: string) => ({ id: `q-${q}`, question: q, labels: ["Drop it"], typed: null, ...(pressedBy ? { pressedBy } : {}) });

  it("names them as Proof session's, a proof's steps', never the user's", () => {
    const text = String(wakes.sittingAnswersMessage("FIX-1", [row("First?", "AFK-9601")], 0));
    expect(text).toContain('Proof session picked "Drop it"');
    expect(text).not.toContain("user picked");
    expect(text).toContain("None of these is the user's: Proof session is the fixture identity a proof's steps answer as");
    expect(text).not.toContain("These are the user's own answers.");
    expect(text.split("\n")[0]).toBe("Proof session answered on its card what you put to the user on FIX-1:");
    expect(text).not.toMatch(/The user answered/);
    const origin = String(wakes.originSittingAnswersMessage("FIX-2", [row("First?", "AFK-9601")], 0, "here"));
    expect(origin.split("\n")[0]).toBe("Proof session answered on its card what FIX-2 put to the user:");
    expect(text).not.toContain("AFK-9601");
  });

  it("tells the two apart where a person answered too, and says nothing new where none was Proof session's", () => {
    const mixed = String(wakes.originSittingAnswersMessage("FIX-2", [row("First?", "AFK-9601"), row("Second?")], 0));
    expect(mixed).toContain('Proof session picked "Drop it"');
    expect(mixed).toContain('user picked "Drop it"');
    expect(mixed).toContain("A line naming Proof session is not the user's");
    expect(mixed.split("\n")[0]).toBe("The user and Proof session answered on its card what FIX-2 put to the user:");
    expect(String(wakes.sittingAnswersMessage("FIX-1", [row("Second?")], 0))).toContain("These are the user's own answers.");
  });

  it("tells its message as a peer session's, taking no reply", () => {
    const text = String(wakes.proofSessionMessage("Carry on"));
    expect(text).toMatch(/^<cross-session-message from="Proof session">\nCarry on\n<\/cross-session-message>/);
    expect(text).toContain("not the user's");
    expect(text).toContain("It takes no reply.");
    expect(text).not.toContain("<afk-message");
  });
});

describe("Proof session's other answers, as the role hears them (AFK-9601)", () => {
  const amendment = (ref: string, by: string) => ({ trustRef: ref, trustTitle: "Fewer at once", outcome: "accepted" as const, note: null, by });

  it("names Proof session, never the user, on amendments it answered", () => {
    const ops = String(wakes.amendmentsAnsweredTask([amendment("FIX-9", "Proof session")]));
    expect(ops.split("\n")[0]).toBe("Proof session, the fixture identity a proof's steps answer as on this staging board (no person, and not the user), answered your Ops policy amendments, and its answers authorise nothing beyond this board's own records.");
    expect(ops).not.toMatch(/The user answered/);
    const role = String(wakes.securityAmendmentsAnsweredTask([amendment("FIX-9", "Proof session")], "Security standard"));
    expect(role.split("\n")[0]).toMatch(/^Proof session, the fixture identity .* answered your amendments to the Security standard, and its answers authorise nothing beyond this board's own records:$/);
    const mixed = String(wakes.amendmentsAnsweredTask([amendment("FIX-9", "Proof session"), amendment("FIX-10", "Laurence")]));
    expect(mixed.split("\n")[0]).toBe("Proof session answered FIX-9 of your Ops policy amendments, a proof's steps' answers and no person's word, and the user answered the rest.");
    expect(String(wakes.amendmentsAnsweredTask([amendment("FIX-10", "Laurence")])).split("\n")[0]).toBe("The user answered your Ops policy amendments.");
  });

  it("names Proof session, never the user, on an ask it sent back or declined", () => {
    const back = String(wakes.askSentBackTask("FIX-3", "the step names no key", [], { proof: true }));
    const declined = String(wakes.askDeclinedTask("FIX-3", "a fixture's", [], true));
    for (const text of [back, declined]) {
      expect(text).toMatch(/^Proof session, the fixture identity a proof's steps answer as on this staging board \(no person, and not the user\), (sent back|declined) FIX-3/);
      expect(text).not.toMatch(/^The user/);
    }
    expect(String(wakes.askSentBackTask("FIX-3", "x", []))).toMatch(/^The user sent back FIX-3/);
  });
});
