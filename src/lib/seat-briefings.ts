import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { createTeam } from "@/lib/store/bound/teams";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { teamsBriefing } from "@/lib/requests/teams-feed";
import { type DocMeta } from "@/lib/domain/documents";
import { ROLE_JOBS, type RoleJob } from "@/lib/domain/jobs";
import { productSurface } from "@/lib/harness-mcp";
import { CLIENT_JOB_PROFILE, JOB_PROFILE, PASS_NOUN, PLATFORM_SKILLS, servesWikiTools, FILING_READS, TIDYING_SURFACE } from "@/lib/job-profiles";
import { assembleProductContext } from "@/lib/context";
import {
  architecturePreamble,
  clientDocsPreamble,
  explorePreamble,
  FRONT_DOOR_PREAMBLE,
  OPS_POLICY_PEOPLE_RULE,
  OPS_SOURCING_CLAUSE,
  STAGING_STEPS_ASK_RULE,
  handRouterRule,
  opsHandMoves,
  opsSourcingClause,
  planVerifyPreamble,
  productPreamble,
  rangeVerifyPreamble,
  rolePreamble,
  todoPreamble,
  verifyPreamble,
  type WhosWho,
} from "@/lib/preambles";
import { ROLE_COPY } from "@/lib/role-copy";
import { roleReference } from "@/lib/role-reference";
import { productManagerExtra } from "@/lib/session-specs";
import { PASS_PROBES, PROBES, ROLE_SURFACE } from "@/lib/tools/whole-catalogue";
import { clientDocsTools, docsTools } from "@/lib/tools/surfaces";
import { conversationTools, filingTools, tidyingTools } from "@/lib/tools/conversations";
import { conversationFirstMessage, conversationPreamble, filingFirstMessage, filingPreamble, tidyFirstMessage, tidyPreamble } from "@/lib/conversation-words";
import type { HarnessTool } from "@/lib/harness-tool";
import { NO_CLICK_OPS, handRule } from "@/lib/walls";
import { CLICK_OPS_ON_FACTS as CLICK_OPS_ON } from "@/lib/click-op-platforms";
import { READINESS_CHECK_CLICK_OPS_TASK, readinessCheckWakeTask } from "@/lib/wakes";
import { opsHubClause, type OpsHubFacts } from "@/lib/ops-hub-briefing";

/** The ops manager's paragraph on `hub` deliveries past its mark (AFK-13266), as a session hears it: two listed and more before them. */
const OPS_HUB_READ_AT = "2026-12-06T12:00:00.000Z";
const OPS_HUB_LISTED: OpsHubFacts = {
  readAt: OPS_HUB_READ_AT,
  mark: "2026-12-06T08:00:00.000Z",
  since: "2026-12-06T08:00:00.000Z",
  hub: [
    { version: "0123456789abcdef0123456789abcdef01234567", deliveredAt: "2026-12-06T09:00:00.000Z" },
    { version: "89abcdef0123456789abcdef0123456789abcdef", deliveredAt: "2026-12-06T11:00:00.000Z" },
  ],
  more: 3,
};

/** Its other forms: none past the mark, no mark yet, and a read that failed. */
const OPS_HUB_OTHERS: [string, OpsHubFacts][] = [
  ["no hub delivery past its mark", { ...OPS_HUB_LISTED, hub: [], more: 0 }],
  ["no mark yet", { ...OPS_HUB_LISTED, mark: null, since: "2026-12-05T12:00:00.000Z", hub: OPS_HUB_LISTED.hub.slice(0, 1), more: 0 }],
  ["its hub read failed", { readAt: OPS_HUB_READ_AT, unread: "the store is away" }],
];

/** Click ops on with declared platforms on too (AFK-11818), one declared, as a seat spawned on such a board reads them. */
const DECLARED_ON = { ...CLICK_OPS_ON, declared: ["Fixture tickets"] };

/**
 * What each seat hears, composed (AFK-2019): the briefing the platform
 * builds for it, the skills its profile offers, and the tools it is served.
 *
 * A seat is a surface the catalogue probes (`PROBES`, `everySurface`), plus
 * the store's front door, a client's exploration and the two hand-run passes
 * (`PASS_PROBES`), which hear the same skills as an exploration. Each
 * briefing is built by the very builders the specs call (`productSpec`,
 * `roleSpec`, `todoSpec`, the Verify adapters, `clientDocsSpec`), given facts
 * a fixture product in the store supplies and the richest branch otherwise:
 * a hub's who's who, a product with every role on, a Do drawn by an
 * exploration on Activity. Its context is the real `assembleProductContext`
 * of that product, so `context.ts`'s words are read as a seat hears them.
 *
 * Words only, beside the specs that build them: the prose guards
 * (`agent-prose.test.ts`) hold each seat's words to what it is served, and
 * measure each seat's briefing against its budget. It writes a client and a
 * product to the store, so it runs inside the suite.
 */

export interface SeatBriefing {
  /** The seat, as the catalogue names its surface: `do`, `ops`, `architecture-pass`; a plan or range Verify's is `plan-verify` or `range-verify`. */
  seat: string;
  /** Its briefings, each a branch its builder takes. */
  briefings: { name: string; text: string }[];
  /** The `afk:` skills its profile offers. */
  skills: readonly string[];
  /** The tools it is served. */
  tools: HarnessTool[];
}

const SESSION_NAME = "widget/";

const noop = (() => {}) as never;

const WHOS_WHO: WhosWho = {
  scope: "Widget",
  people: [{ name: "Ada", role: "owner" }],
  here: ["Ada (owner)"],
  owner: "Ada (owner)",
};

const self = (ref: string, job: string) => ({ ref, sessionName: `${SESSION_NAME}${job}/${ref}` });

/**
 * The product half of a briefing, as `productSpec` builds it for a job that
 * builds or designs; `parkedAcross` where its reach edits another client's
 * todos, as afk's does (AFK-14265).
 */
function basePreamble(builds: boolean, context: string, parkedAcross = false): string {
  return productPreamble({
    workspaceReady: true,
    workspacePath: "/w",
    peerPrefix: SESSION_NAME,
    builds,
    commitsSinceArchPass: 0,
    everHadArchPass: true,
    archPassScheduled: true,
    opsManager: true,
    landing: { lander: true, byHand: true },
    credentials: { vars: ["WIDGET_KEY"], job: "Do sessions" },
    whosWho: WHOS_WHO,
    parkedAcross,
    context,
  });
}

/**
 * An accepted Ops policy naming a place that serves people (AFK-2876), so the
 * product manager's briefing is measured with its clause on goals in use
 * (AFK-2880), the richest branch.
 */
const SERVING_POLICY = {
  opsPolicyFor: async () => ({ id: "seat-ops-policy", acceptedAt: "2026-11-01T00:00:00.000Z" }) as DocMeta,
  getDoc: async () => ({ content: "```ops-schedule\nprod_health: https://example.com/health\nserves: prd\n```" }),
};

/** A filed conversation's reader (AFK-14297): its briefing, with several teams there, and its first message. */
function conversationSeat(): SeatBriefing {
  const at = "2026-12-16T10:00:00.000Z";
  return {
    seat: "conversation",
    briefings: [
      { name: "conversation reader", text: conversationPreamble({ client: "C", filedBy: "Ada", at, how: "meeting", teams: [{ name: "Payments platform" }, { name: "Identity" }] }) },
      { name: "conversation first message", text: conversationFirstMessage({ at, how: "meeting", teams: [{ name: "Payments platform" }] }) },
    ],
    skills: CLIENT_JOB_PROFILE.conversation.skills,
    tools: conversationTools("seat-conversation"),
  };
}

/** A team of the client with one open request, not yet raised, that a todo of the product needs (AFK-14299). */
async function teamWaitedOn(clientId: string, productId: string): Promise<void> {
  const team = await createTeam({ clientId, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
  const work = await createTodo(productId, "Take refunds as store credit", BY_HUMAN, "");
  await fileHold({
    productId,
    hold: "request",
    title: "Can one refund be split across two cards?",
    body: "",
    action: null,
    check: null,
    request: { teamId: team.id, kind: "know", need: "Whether one refund can be split across two cards", why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null },
    filedBy: { creator: "agent", sessionId: null },
    forTodos: [work.ref],
  });
}

/**
 * The same job in its tidying mode (AFK-14298), a seat of its own since its
 * spec serves it other tools: its briefing and first message, and its tools,
 * its own two and the client's two document reads.
 */
function tidyingSeat(clientId: string): SeatBriefing {
  const t = { client: "C", team: "Payments platform", holder: "Jo", for: "2026-12-18T10:00:00.000Z" };
  return {
    seat: "tidying",
    briefings: [
      { name: "tidying", text: tidyPreamble(t) },
      { name: "tidying first message", text: tidyFirstMessage(t) },
    ],
    skills: CLIENT_JOB_PROFILE.conversation.skills,
    tools: [...tidyingTools("seat-tidying"), ...clientDocsTools(clientId, "seat-tidying", { answerQuestions: noop, answerStale: noop }, undefined, noop).filter((t) => TIDYING_SURFACE.has(t.name))],
  };
}

/**
 * The same job in its filing mode (AFK-14300), a seat of its own since its
 * spec serves it other tools: its briefing and first message, and its tools,
 * its one write and the client's two document reads.
 */
function filingSeat(clientId: string): SeatBriefing {
  const f = { client: "C", team: "Payments platform", person: "Jo", ask: { ref: "C-150", title: "Submit the provider's change form", steps: ["Open the change form", "Submit it"] }, words: "Who countersigns the change form?" };
  return {
    seat: "filing",
    briefings: [
      { name: "filing", text: filingPreamble(f) },
      { name: "filing first message", text: filingFirstMessage({ team: f.team, ask: f.ask.ref, person: f.person, words: f.words }) },
    ],
    skills: CLIENT_JOB_PROFILE.conversation.skills,
    tools: [...filingTools("seat-filing"), ...clientDocsTools(clientId, "seat-filing", { answerQuestions: noop, answerStale: noop }, undefined, noop).filter((t) => FILING_READS.has(t.name))],
  };
}

/** Every seat's briefing, skills and tools, on a fixture product and client. */
export async function seatBriefings(): Promise<SeatBriefing[]> {
  const client = await createClient(`Seat client ${Math.random().toString(36).slice(2)}`);
  const product = await createProduct(`Seat product ${Math.random().toString(36).slice(2)}`);
  // A team the product's work waits on, so each seat hears the teams line as it reads with a request open (AFK-14299).
  await teamWaitedOn(product.clientId, product.id);
  const surface = async (probe: (typeof PROBES)[number]) =>
    await productSurface({ productId: product.id, ...probe.seat }, probe.channels);
  const probeOf = (name: string) => [...PROBES, ...PASS_PROBES].find((p) => p.surface === name)!;
  const designs = basePreamble(false, await assembleProductContext(product.id, { epics: true }));
  const builds = basePreamble(true, await assembleProductContext(product.id));
  // afk's own sessions edit across clients, so its seats hear a parked Do there hears them (AFK-14265).
  const designsAfk = basePreamble(false, await assembleProductContext(product.id, { epics: true }), true);
  const buildsAfk = basePreamble(true, await assembleProductContext(product.id), true);
  const verifyFacts = { workspacePath: "/w", name: `${SESSION_NAME}verify/TODO-1`, credentials: { vars: ["WIDGET_KEY"], job: "Verify sessions" }, context: await assembleProductContext(product.id, { wikis: servesWikiTools("verify") }) };
  // A change Verify's brief quotes the parts that apply, so its policies are listed without their parts (AFK-8819).
  const changeVerifyFacts = { ...verifyFacts, context: await assembleProductContext(product.id, { policiesQuoted: true, wikis: servesWikiTools("verify") }) };

  const seats: (SeatBriefing | Promise<SeatBriefing>)[] = [
    { seat: "docs", briefings: [{ name: "front door", text: FRONT_DOOR_PREAMBLE }], skills: [], tools: docsTools },
    {
      seat: "client",
      briefings: [
        {
          name: "client exploration",
          text: clientDocsPreamble({
            client: { name: "C" },
            products: [{ id: product.id, name: product.name, status: "active" }],
            docs: [],
            totalDocs: 0,
            self: self("C-1", "explore"),
            whosWho: WHOS_WHO,
            teams: await teamsBriefing({ clientId: product.clientId }),
          }),
        },
      ],
      skills: CLIENT_JOB_PROFILE.explore.skills,
      tools: clientDocsTools(client.id, "seat-client", { answerQuestions: noop, answerStale: noop }, undefined, noop),
    },
    conversationSeat(),
    tidyingSeat(client.id),
    filingSeat(client.id),
    // An exploration on a product whose product manager is on, and one where it is off (AFK-10210): the first is
    // served neither place_item nor create_epic and hears that the product manager takes what it files; the second
    // places what it files and writes its criteria.
    (async () => {
      const probe = probeOf("explore");
      return {
        seat: "explore",
        briefings: [{ name: "exploration", text: explorePreamble({ productPreamble: designs, self: self("TODO-2", "explore"), rolesOn: ROLE_JOBS }) }],
        skills: JOB_PROFILE.explore.skills,
        tools: await productSurface({ productId: product.id, ...probe.seat, rolesOn: ["product_manager"] }, probe.channels),
      };
    })(),
    {
      seat: "explore-off",
      briefings: [
        {
          name: "exploration",
          text: explorePreamble({ productPreamble: designs, self: self("TODO-2", "explore"), rolesOn: ROLE_JOBS.filter((j) => j !== "product_manager") }),
        },
      ],
      skills: JOB_PROFILE.explore.skills,
      tools: await surface(probeOf("explore")),
    },
    ...(["architecture", "ux"] as const).map(async (job) => ({
      seat: `${job}-pass`,
      briefings: [
        {
          name: PASS_NOUN[job],
          text: architecturePreamble({ productPreamble: designs, self: self("TODO-3", "pass"), kind: PASS_NOUN[job], namesSubjects: false, subjectless: null }),
        },
      ],
      skills: JOB_PROFILE[job].skills,
      tools: await surface(probeOf(`${job}-pass`)),
    })),
    // A Do with the Click ops switch off, and one with it on (AFK-10228): the sourcing order and walls each hears,
    // and the ask_questions it is served, follow the switch its spawn read.
    ...[NO_CLICK_OPS, CLICK_OPS_ON].map(async (clickOps) => ({
      seat: clickOps.on ? "do-click-ops" : "do",
      briefings: [
        // With declared platforms on too (AFK-11818), the Do's sourcing order names them.
        ...(clickOps.on ? [{ name: "Do, declared platforms on", text: handRule(DECLARED_ON) }] : []),
        {
          name: clickOps.on ? "Do, click ops on" : "Do",
          text: todoPreamble({
            productPreamble: builds,
            sessionName: `${SESSION_NAME}do/TODO-1`,
            todo: { ref: "TODO-1", title: "t", body: "b" },
            onActivity: true,
            attachments: [],
            epic: { ref: "TODO-9", title: "e" },
            origin: { name: "TODO-2", kind: "exploration" },
            filerPlans: { name: "TODO-2", plans: [{ id: "p", title: "Plan" }], designs: [] },
            onRoleProduct: true,
            draftsOn: true,
            clickOps,
          }),
        },
      ],
      skills: JOB_PROFILE.do.skills,
      tools: await productSurface({ productId: product.id, ...probeOf("do").seat, ...(clickOps.on ? { clickOps } : {}) }, probeOf("do").channels),
    })),
    // A Do on afk, served staging_steps (AFK-7224) and told its routes (AFK-13477), with its go-ahead check (AFK-10942).
    (async () => ({
      seat: "do-afk",
      briefings: [
        {
          name: "Do, on afk",
          text: todoPreamble({
            productPreamble: buildsAfk,
            sessionName: `${SESSION_NAME}do/TODO-1`,
            todo: { ref: "TODO-1", title: "t", body: "b" },
            onActivity: true,
            attachments: [],
            epic: { ref: "TODO-9", title: "e" },
            origin: { name: "TODO-2", kind: "exploration" },
            filerPlans: { name: "TODO-2", plans: [{ id: "p", title: "Plan" }], designs: [] },
            onRoleProduct: true,
            draftsOn: true,
            clickOps: CLICK_OPS_ON,
            goAhead: true,
            stagingSteps: true,
          }),
        },
      ],
      skills: JOB_PROFILE.do.skills,
      tools: await productSurface({ productId: product.id, ...probeOf("do").seat, clickOps: CLICK_OPS_ON, platform: true }, probeOf("do").channels),
    }))(),
    // A Verify of each kind, served the verify probe's tools for that kind (AFK-6332), so a plan's or a range's
    // words are held to what it is served rather than a change's (AFK-8470). `verify` is the change Verify's.
    ...(
      [
        ["verify", "change", PLATFORM_SKILLS.verify, "Verify", verifyPreamble({ ...changeVerifyFacts, proofPlace: "branch-copy" })],
        ["range-verify", "range", PLATFORM_SKILLS.verifyRange, "release Verify", rangeVerifyPreamble({ ...verifyFacts, target: "stg" })],
        ["plan-verify", "plan", PLATFORM_SKILLS.verifyPlan, "plan Verify", planVerifyPreamble({ ...verifyFacts, ref: "TODO-2" })],
      ] as const
    ).map(async ([seat, verifyKind, skill, name, text]) => {
      const probe = probeOf("verify");
      return {
        seat,
        briefings: [{ name, text }],
        skills: [skill],
        tools: await productSurface({ productId: product.id, ...probe.seat, verifyKind }, probe.channels),
      };
    }),
    // The ops manager with the Click ops switch on (AFK-10228): its sourcing clause says what a click op carries,
    // and file_ask's words offer one.
    (async () => {
      const probe = probeOf(ROLE_SURFACE.ops_manager);
      const tools = await productSurface({ productId: product.id, ...probe.seat, clickOps: CLICK_OPS_ON }, probe.channels);
      return {
        seat: "ops-click-ops",
        briefings: [
          {
            name: `${ROLE_COPY.ops_manager.self}, click ops on`,
            text: rolePreamble({
              basePreamble: designs,
              role: ROLE_COPY.ops_manager,
              served: new Set(tools.map((t) => t.name)),
              self: self(`TODO-${4 + ROLE_JOBS.indexOf("ops_manager")}`, "role"),
              // afk's own ops manager, which hears that a step on staging's board is a Do's (AFK-13477).
              extra: `${opsSourcingClause(CLICK_OPS_ON)} ${OPS_POLICY_PEOPLE_RULE}\n${STAGING_STEPS_ASK_RULE}\n${opsHubClause(OPS_HUB_LISTED)}`,
              reference: (await roleReference(product.id, "ops_manager")) ?? undefined,
            }),
          },
          { name: "readiness check, click ops on", text: String(READINESS_CHECK_CLICK_OPS_TASK) },
          // What a routed `hand` question brings it with the switch on (AFK-11239): its own moves, and a router's,
          // which it hears where the asker is on another product.
          { name: "a hand question, click ops on", text: opsHandMoves(CLICK_OPS_ON) },
          // With declared platforms on too (AFK-11818): route (4) names them, and the ops manager declares one it lacks.
          { name: "the sourcing clause, declared platforms on", text: opsSourcingClause(DECLARED_ON) },
          { name: "readiness check, declared platforms on", text: String(readinessCheckWakeTask(DECLARED_ON)) },
          { name: "a hand question, declared platforms on", text: opsHandMoves(DECLARED_ON) },
          { name: "a hand question from another product, click ops on", text: handRouterRule(CLICK_OPS_ON) },
        ],
        skills: JOB_PROFILE.ops_manager.skills,
        tools,
      };
    })(),
    ...ROLE_JOBS.map(async (job: RoleJob) => await roleSeat(job, ROLE_SURFACE[job], await surface(probeOf(ROLE_SURFACE[job])))),
    // afk's UX manager is served staging_reads on afk alone (AFK-10329), so it is seated off afk too.
    (async () => {
      const probe = probeOf(ROLE_SURFACE.ux_manager);
      return await roleSeat("ux_manager", `${ROLE_SURFACE.ux_manager}-off`, await productSurface({ productId: product.id, ...probe.seat, platform: false }, probe.channels));
    })(),
    // A UX pass on afk walks staging's board (AFK-10329): seated on afk beside the one off it.
    (async () => {
      const probe = probeOf("ux-pass");
      return {
        seat: "ux-pass-afk",
        briefings: [
          {
            name: `${PASS_NOUN.ux}, on afk`,
            text: architecturePreamble({ productPreamble: designsAfk, self: self("TODO-3", "pass"), kind: PASS_NOUN.ux, namesSubjects: false, subjectless: null, walksStaging: true }),
          },
        ],
        skills: JOB_PROFILE.ux.skills,
        tools: await productSurface({ productId: product.id, ...probe.seat, platform: true }, probe.channels),
      };
    })(),
  ];
  return await Promise.all(seats);

  /** A standing role's seat: its briefing, held to the tools it is served. */
  async function roleSeat(job: RoleJob, seat: string, tools: Awaited<ReturnType<typeof surface>>): Promise<SeatBriefing> {
    return {
      seat,
      briefings: [
        {
          name: ROLE_COPY[job].self,
          text: rolePreamble({
            basePreamble: designs,
            role: ROLE_COPY[job],
            served: new Set(tools.map((t) => t.name)),
            self: self(`TODO-${4 + ROLE_JOBS.indexOf(job)}`, "role"),
            extra:
              job === "product_manager"
                ? await productManagerExtra(product.id, SERVING_POLICY)
                : job === "ops_manager"
                  ? `${OPS_SOURCING_CLAUSE} ${OPS_POLICY_PEOPLE_RULE}\n${opsHubClause(OPS_HUB_LISTED)}`
                  : undefined,
            reference: (await roleReference(product.id, job)) ?? undefined,
          }),
        },
        // A router's words on a routed `hand` question with the switch on (AFK-11239), held to a router's
        // tools, which are narrower than the ops manager's with click ops on.
        ...(job === "tech_lead" ? [{ name: `${ROLE_COPY[job].self}, a hand question with click ops on`, text: handRouterRule(CLICK_OPS_ON) }] : []),
        // The ops manager's other forms of its paragraph on the `hub` deliveries past its mark (AFK-13266).
        ...(job === "ops_manager" ? OPS_HUB_OTHERS.map(([name, facts]) => ({ name: `${ROLE_COPY[job].self}, ${name}`, text: opsHubClause(facts) ?? "" })) : []),
      ],
      skills: JOB_PROFILE[job].skills,
      tools,
    };
  }
}
