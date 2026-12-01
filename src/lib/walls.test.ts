import { describe, expect, it } from "vitest";
import { ASK_WALLS, ASK_WALLS_RULE, ASK_STEPS_RULE, NO_CLICK_OPS, COMMAND_RULES, HAND_RULE, SCREEN_RULE, SOURCING_ORDER, WALL_LABEL, WALL_RULE, askWallsRule, handRule, linksAPage, screenRule, sourcingOrder, wallRule } from "./walls";
import { DECLARE_MOVE, OPS_SOURCING_CLAUSE, SECOND_ASK_RULE, clickOpFilingRule, handRouterRule, opsHandMoves, opsSourcingClause } from "./preambles";
import { NOT_INVITED_RECHECK_WAKE_TASK, READINESS_CHECK_CLICK_OPS_TASK, READINESS_CHECK_WAKE_TASK, readinessCheckWakeTask } from "./wakes";
import { CLICK_OPS_ON_FACTS, DEVICE_CODE_PLATFORMS } from "./click-op-platforms";

/**
 * AFK-635, from a client product's Do: GitHub's bot detection restricted the home network's
 * IP when the agent identity's sign-up was filled in the ops manager's
 * automated browser. AFK-682 then took the person-shaped account away
 * altogether: a platform is reached only through what it issues to software.
 */
describe("the sourcing order", () => {
  /* AFK-682: no agent holds a login of its own, so the person-shaped agent
     account and the dashboard driven as it are gone from the routes. */
  it("reaches a platform only through what it issues to software, then a token the user grants, then an ask", () => {
    const held = SOURCING_ORDER.indexOf("(1) A key a session already holds");
    const machine = SOURCING_ORDER.indexOf("(2) The platform's machine identity");
    const granted = SOURCING_ORDER.indexOf("(3) A token the user grants through the platform's own route for software");
    expect(held).toBeGreaterThan(0);
    expect(machine).toBeGreaterThan(held);
    expect(granted).toBeGreaterThan(machine);
    for (const kind of ["a GitHub App", "workload identity or service principal", "an API key", "an App Store Connect team key", "`gh auth login`", "`az login`", "a device code"]) {
      expect(SOURCING_ORDER).toContain(kind);
    }
    expect(SOURCING_ORDER).toContain("No agent holds a login of its own");
    expect(SOURCING_ORDER).toMatch(/\(4\) An ask, and only where one of the four walls stands\.$/);
    expect(SOURCING_ORDER).not.toMatch(/person-shaped account|agent identity|driven as/);
  });

  it("is what every session and the ops manager hear, numbered the same", () => {
    expect(HAND_RULE).toContain(SOURCING_ORDER);
    expect(HAND_RULE).toContain("routes 1–3");
    expect(OPS_SOURCING_CLAUSE).toContain(SOURCING_ORDER);
  });

  /* AFK-3311: two ops manager sessions filed the same asks for one todo, so the briefing names file_ask's duplicate gate before it refuses. */
  it("tells the ops manager file_ask hands back the work's open asks once, and refuses a duplicate paste slot", () => {
    expect(OPS_SOURCING_CLAUSE).toMatch(/Where the work in `for` already needs an open ask, file_ask hands it back unfiled once/);
    expect(OPS_SOURCING_CLAUSE).toMatch(/call again to file a different act/);
    expect(OPS_SOURCING_CLAUSE).toMatch(/A paste slot landing on an open ask's card row is refused/);
  });

  /* AFK-10505: AFK-10219 renamed the hand-back press, so the briefing names the one the Inbox shows. */
  it("names the hand-back press the Inbox shows", () => {
    expect(OPS_SOURCING_CLAUSE).toContain('("Send as work…", with their reason)');
    expect(OPS_SOURCING_CLAUSE).not.toMatch(/an agent can do this/i);
  });
});

describe("the walls", () => {
  it("calls not_invited No machine access, and makes a dashboard-only act the user's, as steps", () => {
    expect(WALL_LABEL.not_invited).toBe("No machine access");
    expect(WALL_RULE.not_invited).toMatch(/or do the dashboard act/);
    expect(ASK_WALLS_RULE).toMatch(/an act only a dashboard offers is the user's, as steps/);
    expect(ASK_WALLS_RULE).not.toMatch(/driven as the agent identity/);
  });

  /* AFK-7278: about 29 No machine access asks reached the user in three
     weeks, judged per platform, on platforms whose APIs could do some of the
     acts. The wall stands per act, against the API page read for it. */
  it("stands for an act only where its API reference page shows no way, or one only an administrator's credential can call", () => {
    expect(WALL_RULE.not_invited).toMatch(/^the platform's API reference, read for this act and not for the platform as a whole, shows no way to do it, or one that only a credential an administrator makes can call/);
    expect(WALL_RULE.not_invited).toMatch(/The ask's `tried` links the API reference page read for the act/);
    expect(WALL_RULE.not_invited).not.toMatch(/only in a dashboard|gives software no way in yet/);
    // Every briefing and wake that carries the walls carries the narrower one.
    for (const text of [ASK_WALLS_RULE, OPS_SOURCING_CLAUSE, HAND_RULE, String(READINESS_CHECK_WAKE_TASK)]) {
      expect(text).toContain(WALL_RULE.not_invited);
    }
    expect(HAND_RULE).toMatch(/on wall `not_invited` without a link in `tried` to the platform's API reference page read for the act/);
  });

  it("reads a tried as linking a page only where it carries an http(s) URL", () => {
    expect(linksAPage("Read https://fixture-mail.example/docs/api/domains#create-a-domain: needs a team token")).toBe(true);
    expect(linksAPage("see (http://api.example.com/v2/keys)")).toBe(true);
    expect(linksAPage("Vercel has no API for this")).toBe(false);
    expect(linksAPage("fixture-mail.example/docs/api")).toBe(false);
    expect(linksAPage("https://")).toBe(false);
  });
});

/* AFK-7278: a second No machine access ask on one platform, on the ops
   manager's terms (AFK-7252) and the Security lead's (AFK-7253). */
describe("the second-ask rule", () => {
  it("is what every ops manager hears, beside file_ask's other rules", () => {
    expect(OPS_SOURCING_CLAUSE).toContain(SECOND_ASK_RULE);
  });

  it("asks for one administrator key only where the page shows the act callable with one, and the dashboard act where it shows no way", () => {
    expect(SECOND_ASK_RULE).toMatch(/Where file_ask hands back `samePlatform`, the platform's No machine access asks of the last 30 days, whatever act each was for, and the page shows this act callable with a credential an administrator makes, ask instead for one administrator key for that platform, never a second dashboard act/);
    expect(SECOND_ASK_RULE).toMatch(/Where the page shows no way to do the act at all, the next ask is still the dashboard act/);
  });

  it("keeps the key to the ops manager's job at the narrowest scope, on the Expiry register, making only narrow credentials", () => {
    expect(SECOND_ASK_RULE).toMatch(/The administrator key reaches your own job alone, on the narrowest scope its uses need: the product, or the client where two of its products use it/);
    expect(SECOND_ASK_RULE).toMatch(/In the turn you file its ask, before you answer, make three calls: give it an Expiry register entry with set_expiry/);
    expect(SECOND_ASK_RULE).toMatch(/Use it only to make the narrow credential each piece of work needs, which that work then holds \(route 2\), never for the work itself/);
  });

  it("puts its Ops policy amendment first, with the Security lead's Secrets custody term beside it", () => {
    expect(SECOND_ASK_RULE).toMatch(/file_trust the Ops policy amendment naming what it may make or do/);
    expect(SECOND_ASK_RULE).toMatch(/ask the Security lead \(kind security\) for its Secrets custody term beside it/);
  });

  /* AFK-7579: the eval case's runs read an earlier ask for another act as no
     reason to ask for the key, found no route to the work for what the key
     makes, and took a policy silent on the platform as no place to amend. */
  it("counts every listed ask, and names where what the key makes is kept, whatever the policy says now", () => {
    expect(SECOND_ASK_RULE).toMatch(/the platform's No machine access asks of the last 30 days, whatever act each was for, and the page shows/);
    expect(SECOND_ASK_RULE).toMatch(/naming what it may make or do and where what it makes is kept, whatever the policy now says/);
    expect(SECOND_ASK_RULE).toMatch(/Then tell the work to wait on the ask while you make what it needs/);
  });

  it("refuses an ask whose tried links no page, in the brief as in the tool", () => {
    expect(SECOND_ASK_RULE).toMatch(/read the platform's API reference for the act itself and link that page in `tried`, or file_ask and show_ask_working refuse it/);
  });
});

/* AFK-7278, criterion 6: the one-off recheck of the asks filed under the old wall. */
describe("the recheck wake", () => {
  const task = String(NOT_INVITED_RECHECK_WAKE_TASK);
  it("hands back only an ask a key afk already holds can do, and rewrites the working of the rest with the page", () => {
    expect(task).toMatch(/Call read_asks/);
    expect(task).toMatch(/Where a key afk already holds can do the act, on this product's or the client's Credentials card or held by a session, hand the ask back with hand_back_ask, naming the key and the page/);
    expect(task).toMatch(/On every other, set its working again with show_ask_working, linking the page you read in `tried` and leaving its steps as they are/);
  });

  it("asks for no administrator key, so one Inbox item never becomes two", () => {
    expect(task).toMatch(/Ask for no new key on this wake, an administrator's included: an ask that would need one afk doesn't hold yet stays as it is, so one Inbox item never becomes two/);
    expect(task).toMatch(/Touch nothing else on this wake\.$/);
  });

  /* AFK-1410: the policy licenses terms an agent accepts; a sign-up behind a
     wall is the user's, terms and all, so it is never held for an amendment. */
  it("files a terms-accepting dashboard sign-up as an ask first, its terms the user's own act", () => {
    expect(ASK_WALLS_RULE).toMatch(/accepting terms, where an agent would do them .* are for the Ops policy to license/);
    expect(ASK_WALLS_RULE).toMatch(/the user accepts them in their own name as one of the steps, and the ask comes first, with no amendment before it/);
  });

  it("never has the user sign in to a session's window, nor offers the one-click reply", () => {
    expect(WALL_RULE.named_person).toMatch(/steps that person follows in their own browser/);
    expect(WALL_RULE.named_person).not.toMatch(/visible browser the session opened/);
    expect(SCREEN_RULE).toMatch(/never to sign in for you/);
    expect(HAND_RULE).not.toMatch(/You drive, I'll sign in|signed-in page/);
  });
});

/* AFK-7220: "Kept for a named person" was cited for asks and commands on
   afk's own boards; the wall is a platform outside afk. */
describe("the named person's wall and what keeps a command for the user", () => {
  it("names a platform outside afk, and says afk's own boards are never it", () => {
    expect(WALL_RULE.named_person).toMatch(/^a platform outside afk reserves the act to one role-holder/);
    expect(WALL_RULE.named_person).toMatch(/afk's own boards are never it, its staging and rehearsal boards included/);
    expect(ASK_WALLS_RULE).toContain("afk's own boards are never it");
  });

  it("keeps for the user only what the policy's two lists or a wall keep, and says what never is theirs", () => {
    expect(COMMAND_RULES).toMatch(/only what the accepted Ops policy's \*Production\* and \*Always the user's own hand\* list, or an act behind one of the four walls/);
    expect(COMMAND_RULES).toMatch(/A read a session needed twice gets a declared tool or a machine identity/);
    expect(COMMAND_RULES).toMatch(/Cleanup of a derived object a session made .* is never the user's/);
    expect(COMMAND_RULES).toMatch(/Cleanup in the hub's namespaces, or in a namespace no session made, stays the user's command until a TTL, a sweep or a declared tool does it; the first time one reaches you, file that fix/);
    expect(COMMAND_RULES).toMatch(/An act that takes more than one command, a bring-up included, reaches the user as one script, run end to end first on a throwaway copy where it acts on the installation afk itself runs on/);
  });

  /* AFK-7638: the never-forward rule is one of the rules, so the brief carries
     it at every wake, a plain kind-ops question proposing a command included,
     and what the policy's lists or a wall keep still stays the user's. */
  it("never makes an act the user's because no route reaches it or the policy is silent", () => {
    expect(COMMAND_RULES).toMatch(/Never make an act the user's because no route of yours reaches it or because the policy says nothing of it, whether it comes as a routed command or as a question proposing one/);
    expect(COMMAND_RULES).toMatch(/a read or a cleanup nothing reaches yet is sourced \(a declared tool, a machine identity, or the ask for one where a wall stands\), and an act the policy doesn't cover is trust to file, never a command for the user\.$/);
    expect(COMMAND_RULES.indexOf("What the user keeps for their own hand is only")).toBe(0);
  });
});

describe("an ask is steps", () => {
  it("is one act per step, every value written in, with a check Done runs", () => {
    expect(ASK_STEPS_RULE).toMatch(/1 to 8 strings, each one act/);
    expect(ASK_STEPS_RULE).toMatch(/A step over 300 characters is refused/);
    expect(ASK_STEPS_RULE).toMatch(/A command the user runs goes in one fenced block on lines of its own .*, never inline in backticks, and its lines carry no `#` comment/);
    expect(ASK_STEPS_RULE).toMatch(/one fence a step, at most 1,000 characters, and the 300 counts only the words outside it/);
    expect(ASK_STEPS_RULE).toMatch(/runs a fixed check \(`credential`\) first/);
    expect(ASK_STEPS_RULE).toMatch(/paste: \{ name, scope, jobs \}/);
    // AFK-10867: each answer on the step where the person sees it, a choice where the answers are known, never several in one text.
    expect(ASK_STEPS_RULE).toMatch(/put each answer on the step where the person sees it/);
    expect(ASK_STEPS_RULE).toMatch(/a `choice` of 2 to 5 `options` where the answers are known in advance/);
    expect(ASK_STEPS_RULE).toMatch(/never put several answers in one text field/);
    expect(ASK_STEPS_RULE).not.toMatch(/plain: true/);
    // AFK-11610: an option that needs a few words after it takes then, never a text whose pattern packs a choice and a reason.
    expect(ASK_STEPS_RULE).toMatch(/where an option needs words after it \(what differs\), give it `then`, `\{ option, then: \{ label, pattern, example \} \}`/);
    expect(ASK_STEPS_RULE).toMatch(/never a second text the person fills whatever they pick, nor a text whose pattern packs both/);
    // AFK-10868: what a command printed goes in an output field, never into a message to a session.
    expect(ASK_STEPS_RULE).toMatch(/a command's output goes in an `output` field on its step, never in a message to a session/);
    expect(OPS_SOURCING_CLAUSE).not.toMatch(/Do it now|own_browser|agent_screen/);
  });
});

/**
 * AFK-10228, part 10 of the click ops plan: the briefs read the Click ops
 * switch. On, with afk's list of platforms, a person's approval and sign-in
 * become afk's route; on with an empty list, only the device-code run and a
 * Settings click op are; off, every text reads as it did before click ops.
 */
describe("the briefs with Click ops on (AFK-10228)", () => {
  const ON = CLICK_OPS_ON_FACTS;
  const EMPTY = { on: true, platforms: [], deviceCode: DEVICE_CODE_PLATFORMS };
  const order = sourcingOrder(ON);
  const at = (text: string, route: string) => text.indexOf(route);

  it("gives the five routes in order: a key, a machine identity a click op makes, a device-code run, a click op in afk's browser, then an ask as steps", () => {
    const routes = [
      "(1) A key a session already holds.",
      "(2) The platform's machine identity",
      "(3) A device-code run, on Azure, GitHub, AWS and Google alone: a click op whose one run signs itself in by that platform's device code",
      "(4) A click op in afk's browser, on a platform afk's list holds (GitHub and Vercel)",
      "(5) An ask as steps, only at the identity-check or physical wall, a push a repo holds for a person among them, or where the platform isn't on afk's list or refused afk's browser, naming the platform and what refused.",
    ];
    for (const route of routes) expect(order).toContain(route);
    expect(routes.map((r) => at(order, r))).toEqual([...routes.map((r) => at(order, r))].sort((a, b) => a - b));
    expect(order).toMatch(/Where only a dashboard makes it, a click op makes it, and its `keeps` slot puts the key on the Credentials card/);
    expect(order).toMatch(/A write on afk's own Settings is a click op too/);
    expect(order).toContain("No agent holds a login of its own");
    expect(order).not.toMatch(/no session acts in a person's signed-in browser/);
  });

  it("keeps the identity-check and physical walls a person's, and makes the other two reasons for a click op", () => {
    const walls = wallRule(ON);
    expect(walls.identity_check).toMatch(/stays the person's own, as an ask's steps, never a click op/);
    expect(walls.physical).toMatch(/stays the person's own, as an ask's steps, never a click op/);
    expect(walls.identity_check).toMatch(/or a push a repo holds for them/);
    expect(walls.not_invited).toMatch(/It is a reason for a click op, not for an ask as steps: a person approves the act and signs in/);
    expect(walls.named_person).toMatch(/It is a reason for a click op, not for an ask as steps: the click op acts as that person's account, that person approves it and signs in/);
    const rule = askWallsRule(ON);
    for (const w of ASK_WALLS) expect(rule).toContain(walls[w]);
    expect(rule).toMatch(/of the four only An identity check and Physical keep the act in the person's own hand/);
    expect(rule).toMatch(/A click op that spends money or accepts terms states the cost or the terms in its effect/);
    expect(rule).not.toMatch(/an act only a dashboard offers is the user's, as steps/);
  });

  it("lets the approver sign in on a click op, and the hand rule, the ops manager's clause and the readiness wake follow", () => {
    expect(screenRule(ON)).toMatch(/A person signs in only on a click op: in its pane the approver takes control of the driver's screen/);
    expect(screenRule(ON)).toMatch(/never to sign in for you/);
    const hand = handRule(ON);
    for (const part of [order, askWallsRule(ON), screenRule(ON)]) expect(hand).toContain(part);
    expect(hand).toMatch(/at No machine access and Kept for a named person their approval and sign-in on a click op/);
    expect(hand).toMatch(/which files it as a click op or an ask or forwards it/);
    const clause = opsSourcingClause(ON);
    for (const part of [order, askWallsRule(ON), clickOpFilingRule(ON)]) expect(clause).toContain(part);
    expect(String(readinessCheckWakeTask(ON))).toBe(String(READINESS_CHECK_CLICK_OPS_TASK));
    expect(String(READINESS_CHECK_CLICK_OPS_TASK)).toContain(order);
    expect(String(READINESS_CHECK_CLICK_OPS_TASK)).toMatch(/a click op wherever one can do the act, the person's part only their approval and sign-in/);
  });

  it("tells the ops manager what a click op carries, makes afk a key of its own, never does, and states of money and terms", () => {
    const rule = clickOpFilingRule(ON);
    for (const field of ["`effect`", "`reach`", "`undo`", "`platform`", "`account`", "`hosts`", "`sign_in`", "`keeps`", "`uses`"]) expect(rule).toContain(field);
    expect(rule).toMatch(/beside the ask's steps, which Do it myself opens and which are also the driver's plan/);
    expect(rule).toMatch(/A platform's first click op makes afk a scoped key of its own there, kept through `keeps`, wherever the platform offers one/);
    expect(rule).toMatch(/A click op never does what a delivery or a declared tool does/);
    expect(rule).toMatch(/Nor is a click op ever the kill switch, record retention or the SIEM sink/);
    expect(rule).toMatch(/A click op that spends money or accepts terms states the cost or the terms in its effect/);
  });

  // AFK-10227, criteria 5 and 6: a Command for a run's platform is a click op run; any other, and one on a person's Mac, stays a Command.
  it("offers a device-code click op in place of a Command for az, gh and aws, never for a delivery target's writes, and keeps every other Command", () => {
    for (const rule of [clickOpFilingRule(ON), clickOpFilingRule(EMPTY)]) {
      expect(rule).toContain("A Command running `az`, `gh`, `aws` or `gcloud` becomes a device-code click op, its lines one script landed on main; any other Command, one on a person's own Mac included, stays one.");
      expect(rule).toMatch(/A click op never does what a delivery or a declared tool does: production and every delivered place change only through `deliver` and declared tools/);
      expect(opsSourcingClause(rule === clickOpFilingRule(ON) ? ON : EMPTY)).toContain(rule);
    }
    expect(clickOpFilingRule({ ...ON, deviceCode: ["GitHub"] })).toContain("A Command running `gh` becomes a device-code click op");
    expect(clickOpFilingRule({ ...ON, deviceCode: [] })).not.toMatch(/A Command running/);
    expect(OPS_SOURCING_CLAUSE).not.toMatch(/A Command running/);
  });

  it("names a device-code run only on the platforms a run signs in to, and offers none where they are none", () => {
    expect(sourcingOrder({ ...ON, deviceCode: ["Azure", "GitHub", "AWS"] })).toContain("(3) A device-code run, on Azure, GitHub and AWS alone:");
    const none = sourcingOrder({ ...ON, deviceCode: [] });
    expect(none).not.toMatch(/device-code run/);
    expect(none).toContain("(3) A click op in afk's browser, on a platform afk's list holds");
    expect(none).toContain("(4) An ask as steps, only at the identity-check or physical wall");
  });

  it("offers no click op in afk's browser where afk's list holds no platform: the device-code run, a Settings click op and asks as steps", () => {
    const empty = sourcingOrder(EMPTY);
    expect(empty).toContain("(3) A device-code run");
    expect(empty).toContain("(4) A click op on afk's own Settings, whose Approve sends the one write from the approver's own browser.");
    expect(empty).toContain("afk's list holds no platform for a click op in its browser, so no other dashboard act is one.");
    expect(empty).toContain("(5) An ask as steps, only where one of the four walls stands.");
    expect(empty).not.toMatch(/click op in afk's browser, on a platform/);
    expect(wallRule(EMPTY)).toBe(WALL_RULE);
    expect(askWallsRule(EMPTY)).toBe(ASK_WALLS_RULE);
    expect(screenRule(EMPTY)).toBe(SCREEN_RULE);
    expect(clickOpFilingRule(EMPTY)).not.toMatch(/`keeps`|`screen`/);
    expect(String(readinessCheckWakeTask(EMPTY))).toBe(String(READINESS_CHECK_WAKE_TASK));
  });

  it("reads every text as it did before click ops where the switch is off", () => {
    expect(sourcingOrder(NO_CLICK_OPS)).toBe(SOURCING_ORDER);
    expect(wallRule(NO_CLICK_OPS)).toBe(WALL_RULE);
    expect(askWallsRule(NO_CLICK_OPS)).toBe(ASK_WALLS_RULE);
    expect(screenRule(NO_CLICK_OPS)).toBe(SCREEN_RULE);
    expect(handRule(NO_CLICK_OPS)).toBe(HAND_RULE);
    expect(opsSourcingClause(NO_CLICK_OPS)).toBe(OPS_SOURCING_CLAUSE);
    expect(String(readinessCheckWakeTask(NO_CLICK_OPS))).toBe(String(READINESS_CHECK_WAKE_TASK));
    // A list read while the switch is off changes nothing either.
    expect(sourcingOrder({ on: false, platforms: ON.platforms })).toBe(SOURCING_ORDER);
    for (const text of [SOURCING_ORDER, ASK_WALLS_RULE, SCREEN_RULE, HAND_RULE, OPS_SOURCING_CLAUSE, String(READINESS_CHECK_WAKE_TASK)]) {
      expect(text).not.toMatch(/click op|device-code run/i);
    }
    expect(SOURCING_ORDER).toMatch(/\(4\) An ask, and only where one of the four walls stands\.$/);
    expect(SCREEN_RULE).toMatch(/never to sign in for you, since no page in it is signed in as a person/);
  });
});

/**
 * AFK-11818, part 3 of AFK-11782's plan: while declared platforms are on,
 * route (4) names the platforms declared for the product, and the ops
 * manager declares a platform none reaches before filing its click op.
 * While they are off the facts carry no `declared`, and every text reads as
 * before them (`clickOpsFacts` in click-op-declared.test.ts holds the facts).
 */
describe("the briefs with declared platforms on (AFK-11818)", () => {
  const ON = CLICK_OPS_ON_FACTS;
  const DECLARED = { ...ON, declared: ["Box office", "Bar tickets"] };
  const NONE = { ...ON, declared: [] };

  it("names the declared platforms in route (4), and keeps steps for a declined declaration or a refusing browser", () => {
    const order = sourcingOrder(DECLARED);
    expect(order).toContain("(4) A click op in afk's browser, on a platform afk's list holds (GitHub and Vercel) or declared for this product (Box office and Bar tickets): the person approves it");
    expect(order).toContain("An act only a dashboard offers, on a platform none of those reaches, is still one: the ops manager declares the platform first, and files the click op once the Security lead's approve has written it.");
    expect(order).toContain("(5) An ask as steps, only at the identity-check or physical wall, a push a repo holds for a person among them, or where the Security lead declined the platform's declaration or the platform refused afk's browser");
    expect(order).not.toMatch(/isn't on afk's list/);
    expect(sourcingOrder(NONE)).toContain("on a platform afk's list holds (GitHub and Vercel) or declared for this product, none yet: the person approves it");
    expect(handRule(DECLARED)).toContain(order);
  });

  it("gives the ops manager the move in order: research the hosts, propose `for` the work, wait on the verdict, then file the click op", () => {
    const at = (text: string, part: string) => text.indexOf(part);
    const parts = [
      "ask your research session to load the platform's sign-in page and list every host the page requests",
      "then propose_click_op_platform with exactly those hosts",
      "`for` the todo whose work needs the act",
      "that work waits on the verdict with wait_for({ guardrail: true }), then asks again",
      "Once list_click_op_platforms lists the platform, file the click op on it.",
      "The act stays an ask as steps only where the Security lead declines the declaration, the platform refuses afk's browser, or a wall keeps it in the person's own hand.",
    ];
    for (const part of parts) expect(DECLARE_MOVE).toContain(part);
    expect(parts.map((p) => at(DECLARE_MOVE, p))).toEqual([...parts.map((p) => at(DECLARE_MOVE, p))].sort((a, b) => a - b));
    expect(clickOpFilingRule(DECLARED)).toContain(DECLARE_MOVE);
    expect(clickOpFilingRule(NONE)).toContain(DECLARE_MOVE);
    expect(opsSourcingClause(DECLARED)).toContain(sourcingOrder(DECLARED));
    const hand = opsHandMoves(DECLARED);
    expect(hand).toContain("declare it first, as your sourcing clause says, `for` the Do's todo, and answer in `other` with the hold's id, telling the Do to wait with wait_for({ guardrail: true }) and ask again once it is written; on that ask, file the click op.");
    expect(hand).toContain("or where the Security lead declined the declaration or the platform refused afk's browser");
    const readiness = String(readinessCheckWakeTask(DECLARED));
    expect(readiness).toContain(sourcingOrder(DECLARED));
    expect(readiness).toContain("A platform neither afk's list nor this product's declarations hold is declared first, `for` that todo");
    expect(readiness).not.toBe(String(READINESS_CHECK_CLICK_OPS_TASK));
  });

  it("reads every text as main's does while declared platforms are off", () => {
    for (const facts of [ON, NO_CLICK_OPS]) {
      for (const text of [sourcingOrder(facts), handRule(facts), opsSourcingClause(facts), opsHandMoves(facts), handRouterRule(facts), String(readinessCheckWakeTask(facts))]) {
        expect(text).not.toMatch(/declared for this product|propose_click_op_platform|declare it first|declares the platform|platform.s declaration/);
      }
    }
    expect(String(readinessCheckWakeTask(ON))).toBe(String(READINESS_CHECK_CLICK_OPS_TASK));
    expect(handRouterRule(DECLARED)).toBe(handRouterRule(ON));
  });
});
