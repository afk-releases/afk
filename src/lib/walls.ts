/**
 * The four walls and the sourcing order (AFK-464, as amended by AFK-557,
 * AFK-561 and AFK-682): the one wording of what makes an act the user's,
 * shared by every writer that says it — `file_ask`'s gate, the ops manager's
 * briefing, the readiness task, the information slide, and AFK-566's `hand`
 * on `ask_questions`. Pure and store-free, so any of them imports it.
 *
 * The user's rule (9 Oct, AFK-675): agents don't pretend to be people. No
 * agent holds a login of its own, and no session drives a person's
 * signed-in browser, so a session reaches a platform only through what the
 * platform issues to software. Where it issues nothing, or the act is only
 * in its dashboard, the act is the user's, as an ask's steps; a missing
 * secret is still not a wall where a token a session holds can make it.
 * No machine access is judged per act, against the API reference page read
 * for it (AFK-7278): about 29 such asks reached the user in three weeks,
 * judged per platform, on platforms whose APIs could do some of the acts.
 */

export const ASK_WALLS = ["not_invited", "named_person", "identity_check", "physical"] as const;

/** Which of the four walls stopped an act. */
export type AskWall = (typeof ASK_WALLS)[number];

/**
 * What the briefs read of the Click ops switch (AFK-10228, part 10 of the
 * click ops plan): whether an Admin turned click ops on, and the platforms
 * afk's list holds for a click op in its browser. Read once at spawn, so a
 * session keeps the text it started with; where `on` is false every text
 * here reads as it did before click ops, so a board with the switch off is
 * told exactly what it always was (decision 35).
 */
export interface ClickOpsFacts {
  on: boolean;
  /** The platforms a click op in afk's browser may name (`BROWSER_PLATFORMS`), by name. */
  platforms: readonly string[];
  /** The platforms a click op's run signs in to by device code, by name: those switched on. Absent reads as none. */
  deviceCode?: readonly string[];
  /**
   * Declared platforms (AFK-11818, part 3 of AFK-11782's plan): present only
   * while the declared-platforms switch is on, naming those that reach the
   * session's product, its client's and its own. Absent reads as off, and
   * every text then reads as it did before declared platforms.
   */
  declared?: readonly string[];
}

/** The switch off, as every board has it until part 12 turns it on by default. */
export const NO_CLICK_OPS: ClickOpsFacts = { on: false, platforms: [] };

/** Whether afk's browser does click ops here: the switch on, and a platform on its list. */
export function inBrowser(facts: ClickOpsFacts): boolean {
  return facts.on && facts.platforms.length > 0;
}

/** Whether afk's browser does click ops here and declared platforms are on too (AFK-11818). */
export function declaringInBrowser(facts: ClickOpsFacts): boolean {
  return inBrowser(facts) && facts.declared !== undefined;
}

/** The platforms by name, as a sentence lists them. */
export function platformList(platforms: readonly string[]): string {
  return platforms.length < 2 ? platforms.join("") : `${platforms.slice(0, -1).join(", ")} and ${platforms[platforms.length - 1]}`;
}

/**
 * The declared platforms beside afk's list, as route (4) names them while
 * declared platforms are on (AFK-11818); nothing while they are off.
 */
export function declaredOn(facts: ClickOpsFacts): string {
  if (!facts.declared) return "";
  return facts.declared.length > 0 ? ` or declared for this product (${platformList(facts.declared)})` : " or declared for this product, none yet";
}

/** Each wall's name as the pane, a row on Plan and the slide print it. */
export const WALL_LABEL: Record<AskWall, string> = {
  not_invited: "No machine access",
  named_person: "Kept for a named person",
  identity_check: "An identity check",
  physical: "Physical",
};

/** What each wall is, and the narrow ask it allows, with click ops off: the text every board had before them. */
const WALL_RULE_OFF: Record<AskWall, string> = {
  not_invited:
    "the platform's API reference, read for this act and not for the platform as a whole, shows no way to do it, or one that only a credential an administrator makes can call (an app installation, an API key, a service principal). The ask's `tried` links the API reference page read for the act. The ask is the user's steps, in their own browser or terminal: make that credential and leave it where the ask's check sees it, or do the dashboard act — never the work the credential would let a session do",
  named_person:
    "a platform outside afk reserves the act to one role-holder — Apple's Account Holder accepting an agreement or requesting an entitlement, Stripe's owner changing the bank account, a tenant's only Global Administrator giving consent. afk's own boards are never it, its staging and rehearsal boards included: a session reaches them as software does. The ask is the act itself, as steps that person follows in their own browser; no session's window is signed in for it",
  identity_check: "a live ID check, a call with a person, or a signature in their own name",
  physical: "a hand, a device, or presence at the venue",
};

/**
 * What each wall is with click ops on and a platform on afk's list (AFK-10228,
 * decisions 1 and 3): No machine access and Kept for a named person become
 * reasons for a click op, which the person approves and signs in for, and
 * only the identity-check and physical walls stay a person's own hand.
 */
const WALL_RULE_ON: Record<AskWall, string> = {
  not_invited:
    "the platform's API reference, read for this act and not for the platform as a whole, shows no way to do it, or one that only a credential an administrator makes can call (an app installation, an API key, a service principal). The working's `tried` links the API reference page read for the act. It is a reason for a click op, not for an ask as steps: a person approves the act and signs in, and afk makes that credential and keeps it on the Credentials card, or does the dashboard act — never the work the credential would let a session do",
  named_person:
    "a platform outside afk reserves the act to one role-holder — Apple's Account Holder accepting an agreement or requesting an entitlement, Stripe's owner changing the bank account, a tenant's only Global Administrator giving consent. afk's own boards are never it, its staging and rehearsal boards included: a session reaches them as software does. It is a reason for a click op, not for an ask as steps: the click op acts as that person's account, that person approves it and signs in, and afk does the act",
  identity_check: "a live ID check, a call with a person, a signature in their own name, or a push a repo holds for them. It stays the person's own, as an ask's steps, never a click op",
  physical: "a hand, a device, or presence at the venue. It stays the person's own, as an ask's steps, never a click op",
};

/** What each wall is, and the narrow act it leaves a person, as the Click ops switch has it. */
export function wallRule(facts: ClickOpsFacts): Record<AskWall, string> {
  return inBrowser(facts) ? WALL_RULE_ON : WALL_RULE_OFF;
}

/** What each wall is, and the narrow ask it allows, with click ops off. */
export const WALL_RULE: Record<AskWall, string> = WALL_RULE_OFF;

/**
 * The four walls, and what is not one, as one paragraph a briefing or a tool description carries.
 * Terms are the Ops policy's only where an agent accepts them: a dashboard-only sign-up that
 * accepts them is an ask first, its terms the user's own act (AFK-1410, on the user's call,
 * after AFK-199's pilot split between filing the ask and forwarding for an amendment). With
 * click ops on, a click op may accept terms or spend money on the person's Approve, its effect
 * stating them (decision 30 of the click ops plan, the Ops policy's *Always the user's own hand*).
 */
export function askWallsRule(facts: ClickOpsFacts): string {
  const walls = wallRule(facts);
  const listed = ASK_WALLS.map((w) => `**${WALL_LABEL[w]}** (\`${w}\`): ${walls[w]}.`).join(" ");
  if (!inBrowser(facts)) {
    return [
      "Only four walls make an act the user's:",
      listed,
      "Nothing else is a wall. A missing secret is minted wherever a token a session holds can make it. Paying, acting in the company's name and accepting terms, where an agent would do them — through an API, a machine identity or a card on file — are for the Ops policy to license, a trust change, never an ask. No session signs in as a person or acts in a person's signed-in browser, so an act only a dashboard offers is the user's, as steps, under No machine access; where that act accepts terms, as a sign-up does, the user accepts them in their own name as one of the steps, and the ask comes first, with no amendment before it.",
    ].join(" ");
  }
  return [
    "Only four walls make an act need a person:",
    listed,
    "Nothing else is a wall, and of the four only An identity check and Physical keep the act in the person's own hand; at No machine access and Kept for a named person the person's part is their approval and their sign-in, and afk does the act. A missing secret is minted wherever a token a session holds can make it. Paying, acting in the company's name and accepting terms, where an agent would do them through an API, a machine identity or a card on file, are for the Ops policy to license, a trust change, never an ask. A click op that spends money or accepts terms states the cost or the terms in its effect, so the person accepts them by approving it. A session acts in a person's signed-in browser only as a click op's driver, for the one act that person approved.",
  ].join(" ");
}

/** The four walls, and what is not one, with click ops off. */
export const ASK_WALLS_RULE = askWallsRule(NO_CLICK_OPS);

/**
 * The order every act from outside is sourced in, before anything reaches
 * the user (AFK-682). No agent holds a login of its own: its credentials are
 * only those a platform issues to software. The person-shaped agent identity
 * went because it joined no platform — GitHub (whose bot detection
 * restricted the home network's IP, AFK-635), Stripe and Apple each
 * stopped its sign-up at the step kept for a person.
 *
 * With click ops on (AFK-10228, part 10 of the click ops plan), a person's
 * approval and sign-in become afk's route: a device-code run, then a click
 * op in afk's browser on a platform its list holds, and an ask as steps only
 * at the identity-check or physical wall, or where the platform isn't on
 * that list or refused the browser. Where the list holds none, the routes
 * left are the device-code run, a click op on afk's own Settings, and asks
 * as steps.
 */
export function sourcingOrder(facts: ClickOpsFacts): string {
  if (!facts.on) {
    return "For any act a session needs from outside, try these routes in order. No agent holds a login of its own — no password, authenticator seed, phone number or browser sign-in — and no session acts in a person's signed-in browser: a session reaches a platform only through what the platform issues to software. (1) A key a session already holds. (2) The platform's machine identity — the identity it gives software rather than a person: a GitHub App, a cloud's workload identity or service principal, an API key, an App Store Connect team key. The ops manager makes it where a token it holds can, scoped as the Ops policy allows, keeps it in the vault the policy names and gives it to the jobs that need it; from then on the platform is reached by route 1. Where no token it holds can, it is an ask whose steps have the user make it and leave it where the ask's check sees it. (3) A token the user grants through the platform's own route for software — `gh auth login`, `az login`, a device code, an OAuth or admin-consent link — done in the user's own terminal or browser, as an ask's steps. (4) An ask, and only where one of the four walls stands.";
  }
  const browser = inBrowser(facts);
  const deviceCode = facts.deviceCode ?? [];
  const opening =
    "For any act a session needs from outside, try these routes in order. No agent holds a login of its own — no password, authenticator seed, phone number or browser sign-in. Where an act needs a person, afk's route is a click op wherever one can do it: an ask the ops manager files with `click_op`, stating the act's effect, which a person in the group the act needs approves and signs in for, and which afk then does, each press held to what they approved.";
  const routes = [
    "A key a session already holds.",
    `The platform's machine identity — the identity it gives software rather than a person: a GitHub App, a cloud's workload identity or service principal, an API key, an App Store Connect team key. The ops manager makes it where a token it holds can, scoped as the Ops policy allows, keeps it in the vault the policy names and gives it to the jobs that need it; from then on the platform is reached by route 1. ${
      browser
        ? "Where only a dashboard makes it, a click op makes it, and its `keeps` slot puts the key on the Credentials card without any session seeing it."
        : "Where no token it holds can, it is an ask whose steps have the user make it and leave it where the ask's check sees it."
    }`,
    ...(deviceCode.length > 0
      ? [
          `A device-code run, on ${platformList(deviceCode)} alone: a click op whose one run signs itself in by that platform's device code, which the person completes on their own phone or computer, runs a script fixed at a commit on main, and drops the token when it ends — for an act that platform's command line does.`,
        ]
      : []),
    ...(browser
      ? [
          `A click op in afk's browser, on a platform afk's list holds (${platformList(facts.platforms)})${declaredOn(facts)}: the person approves it, signs in on the driver's screen and walks away, and afk does its steps. ${
            facts.declared ? "An act only a dashboard offers, on a platform none of those reaches, is still one: the ops manager declares the platform first, and files the click op once the Security lead's approve has written it. " : ""
          }A write on afk's own Settings is a click op too, whose Approve sends the one write from the approver's own browser.`,
          facts.declared
            ? "An ask as steps, only at the identity-check or physical wall, a push a repo holds for a person among them, or where the Security lead declined the platform's declaration or the platform refused afk's browser, naming the platform and what refused."
            : "An ask as steps, only at the identity-check or physical wall, a push a repo holds for a person among them, or where the platform isn't on afk's list or refused afk's browser, naming the platform and what refused.",
        ]
      : [
          "A click op on afk's own Settings, whose Approve sends the one write from the approver's own browser. afk's list holds no platform for a click op in its browser, so no other dashboard act is one.",
          "An ask as steps, only where one of the four walls stands.",
        ]),
  ];
  return [opening, ...routes.map((route, i) => `(${i + 1}) ${route}`)].join(" ");
}

/** The sourcing order with click ops off. */
export const SOURCING_ORDER = sourcingOrder(NO_CLICK_OPS);

/**
 * Whether a No machine access working's tried links the page it read
 * (AFK-7278): an http(s) URL anywhere in it. file_ask, show_ask_working and
 * a hand question each refuse a not_invited one without.
 */
export function linksAPage(tried: string): boolean {
  return /\bhttps?:\/\/[^\s<>()]+\.[^\s<>()]+/i.test(tried);
}

/** Whether a string names one of the four walls. */
export function isAskWall(value: unknown): value is AskWall {
  return typeof value === "string" && (ASK_WALLS as readonly string[]).includes(value);
}

/** Where a product has no ops manager, what a hand question's card says beside the wall. */
export const NO_OPS_MANAGER_LINE =
  "This product has no ops manager to source the act first — switch one on from the Ops manager page.";

/** Said on the card of a kind-ops question the ops manager couldn't be reached for (AFK-824). */
export const OPS_UNREACHED_LINE = "This was for the ops manager, which couldn't be reached just now, so it is yours to answer.";

/**
 * Where a session's browser is (AFK-613): headless in its pod, and in afk,
 * in the session's own screens, where the user watches it and takes control
 * of it at the desk or on a phone — to try something by hand, never to sign
 * in for the session (AFK-682). In every briefing `HAND_RULE` reaches. With
 * click ops on (AFK-10228), a person signs in only on a click op's driver,
 * whose approver alone takes control of its screen.
 */
export function screenRule(facts: ClickOpsFacts): string {
  const base =
    "Your browser is the playwright tools' own. It runs headless, and the user sees it in your session's screens in afk, at the desk or on their phone: they watch it, and can take control of it to try something by hand, never to sign in for you, since no page in it is signed in as a person.";
  const tail =
    "While they have control your browser calls wait, and Hand back releases them with a note that the page may have changed. A Bash script never launches a headed browser (`headless: false`), which opens a window on the user's desktop over whatever they are typing in.";
  if (!inBrowser(facts)) return `${base} ${tail}`;
  return `${base} A person signs in only on a click op: in its pane the approver takes control of the driver's screen, signs in as the account the click op names and hands back, and afk's driver does the approved act. ${tail}`;
}

/** Where a session's browser is, with click ops off. */
export const SCREEN_RULE = screenRule(NO_CLICK_OPS);

/**
 * Whose a session's simulator is (AFK-611): its own, from `open_simulator`,
 * in a device set of its own, booted with no Simulator.app and shown in its
 * screens — a lease from the Mac service since AFK-646, which also builds and
 * tests, so a session never runs xcodebuild itself. `open -a Simulator` was the clearest source of stolen focus (47
 * calls in 14 sessions from 1 to 8 Oct), and one iPhone 16 served 20
 * sessions in that week with nothing saying whose it was.
 */
export const SIMULATOR_RULE =
  "Your simulator is your own, leased from afk's Mac service: open_simulator clones a shut-down device you name, or makes a fresh one of a type, into a device set of your own on a Mac with a free slot, boots it with no Simulator.app, and shows it in your session's screens beside your browser; `another: true` leases a second, and close_simulator gives one back. The simulator tool boots it, opens a URL in it, reads and writes the clipboard, adds a root certificate to the keychain, grants a privacy permission and takes a screenshot, so no lease needs `xcrun`. Builds and tests go through the service too: mac_build and mac_test build your pushed commit on a Mac, and install_app puts the build on your simulator. So do printers on a Mac's network: open_printer leases one, yours alone until you close_printer, and print_on prints through the Mac that reaches it, so never run `lp` or write to a printer's socket yourself. So do physical tills paired with a Mac: open_till leases one, yours alone until you close_till; mac_build with `signing` builds for it with development signing that the Mac fetches for that build alone, install_app puts the build on it, and till launches, terminates and takes a screenshot, so never run `devicectl` yourself, and leave taps to a person at the till. Never `open -a Simulator`, never run xcodebuild yourself, and never boot or drive a device outside your set: a window opens over whatever the user is typing in, and the device is another session's. `idb` reaches your newest lease as it is; where open_simulator names a `set`, `simctl` calls take `--set \"$AFK_SIM_SET\"`. While every slot is taken your call waits, and the Macs card on Settings shows it in line. While the user has control, your `idb` and `simctl` calls wait as your browser calls do.";

/**
 * What a session is told about handing the user an act, in every Do and
 * router briefing (AFK-566, Decided 4 of AFK-564's plan, as amended by
 * AFK-682): the sourcing order, the walls, and the mark that gates a
 * hand-over on the card itself. With click ops on (AFK-10228) the hand-over
 * goes the same way, and the ops manager makes it a click op wherever one can do it.
 */
export function handRule(facts: ClickOpsFacts = NO_CLICK_OPS): string {
  const close = inBrowser(facts)
    ? `Only at a wall does an act need a person, and then only the narrow thing the wall allows — at No machine access and Kept for a named person their approval and sign-in on a click op, at An identity check and Physical a check or a physical act as steps in their own hand; you drive everything else. A question that hands an act over sets \`hand: { wall, why, tried }\` on ask_questions: the wall that stands, why it stands, and what you tried of routes 1–3. It is refused without all three, and on wall \`not_invited\` without a link in \`tried\` to the platform's API reference page read for the act. It goes to the ops manager first where the product has one, which files it as a click op or an ask or forwards it, and never with \`for_user\` or another \`kind\`. "The user's hand" in a plan is not a wall: re-derive it against the four.`
    : `Only at a wall does an act reach the user, and then only the narrow thing the wall allows — a credential made or granted, a dashboard act, a check, a physical act — as steps the user follows in their own browser, terminal or hand; you drive everything else. A question that hands the user an act sets \`hand: { wall, why, tried }\` on ask_questions: the wall that stands, why it stands, and what you tried of routes 1–3. It is refused without all three, and on wall \`not_invited\` without a link in \`tried\` to the platform's API reference page read for the act. It goes to the ops manager first where the product has one, which files it as an ask or forwards it, and never with \`for_user\` or another \`kind\`. "The user's hand" in a plan is not a wall: re-derive it against the four.`;
  return [sourcingOrder(facts), askWallsRule(facts), screenRule(facts), SIMULATOR_RULE, close].join(" ");
}

/** What a session is told about handing the user an act, with click ops off. */
export const HAND_RULE = handRule(NO_CLICK_OPS);

/**
 * What an ask is (AFK-684, the plan's Decided 5–7 and 18): numbered steps
 * the user follows in their own browser, terminal or hand, and a check that
 * Done runs, and the answers its steps take (AFK-10867). One wording, for `file_ask`, `show_ask_working` and the ops
 * manager's briefing. The pane leads with the steps, so the body is only the
 * why, and nothing is pressed for the user: step 1 carries the link.
 */
export const ASK_STEPS_RULE =
  "An ask is `steps`: 1 to 8 strings, each one act the user does in their own browser, terminal or hand, imperative, with every value written in — the page as a markdown link, the name to type, the setting to pick — and nothing to look up. A step over 300 characters is refused. A command the user runs goes in one fenced block on lines of its own after the step's words, never inline in backticks, and its lines carry no `#` comment, since a shell without interactive comments passes the words after `#` to the command: one fence a step, at most 1,000 characters, and the 300 counts only the words outside it. Step 1 has the link. The title is the act; the body is only why the work needs it, and never repeats the steps or lists your own follow-ups. Give it a check wherever one exists: `credential` where it ends in a key on afk's own Credentials card (the product's or the client's, by variable name) — with a `probe` naming the provider wherever the key is one afk can try (`anthropic`, or `bedrock_api_key` and `aws_iam` with their `region`), so the ask closes only once the provider accepts the key and a refusal leaves it open with the provider's reason — or `at_assembly`, one line you check yourself, about once a day. afk reads no Key Vault, so an act that ends in a secret in one takes `at_assembly`. Closing an ask done runs a fixed check (`credential`) first and closes it only when it passes; where the check cannot run, only the user can close it anyway; an ask with no fixed check closes on Done. Where the act ends in a key afk keeps, the last step ends in a paste slot, `paste: { name, scope, jobs }`, naming the credential check's variable and the jobs that need it: the pane draws a password field and Save, the key goes from the user's browser to the Credentials card past every session, and saving closes the ask. Where the work needs an answer that is no key, put each answer on the step where the person sees it, as its `fields`: a `choice` of 2 to 5 `options` where the answers are known in advance, else one line of `text`, with a `pattern` and an `example` where you know its shape, and never put several answers in one text field; where an option needs words after it (what differs), give it `then`, `{ option, then: { label, pattern, example } }`, never a second text the person fills whatever they pick, nor a text whose pattern packs both; a command's output goes in an `output` field on its step, never in a message to a session. Done closes the ask with `NAME is <value>` on the closing line, which the waiting session reads with read_todo. An ask with fields takes no check and no key step. Give `due` where you know when the ask lapses.";

/**
 * What keeps a command for the user's own hand, and what never does
 * (AFK-7220): the rules the ops manager's brief carries at every wake and
 * its routed command's message repeats, so both say them in one wording.
 * The never-forward rule is among them (AFK-7638), so a plain kind-ops
 * question proposing a command for the user meets it too.
 */
export const COMMAND_RULES = [
  "What the user keeps for their own hand is only what the accepted Ops policy's *Production* and *Always the user's own hand* list, or an act behind one of the four walls; everything else a session can reach is the session's.",
  "A read a session needed twice gets a declared tool or a machine identity, never a second command for the user.",
  "Cleanup of a derived object a session made — a suspended Sandbox, a cache, a finished Job's claim, a fixture's leftovers — is never the user's.",
  "Cleanup in the hub's namespaces, or in a namespace no session made, stays the user's command until a TTL, a sweep or a declared tool does it; the first time one reaches you, file that fix.",
  "An act that takes more than one command, a bring-up included, reaches the user as one script, run end to end first on a throwaway copy where it acts on the installation afk itself runs on.",
  "Never make an act the user's because no route of yours reaches it or because the policy says nothing of it, whether it comes as a routed command or as a question proposing one: a read or a cleanup nothing reaches yet is sourced (a declared tool, a machine identity, or the ask for one where a wall stands), and an act the policy doesn't cover is trust to file, never a command for the user.",
].join(" ");
