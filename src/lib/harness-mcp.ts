import { getProduct } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { putOnActivity } from "./activity";
import type { Attached, Channels, DoSessionHooks, Seat } from "./session-channels";
import { declaredToolTools } from "./tools/declared-tools";
import { egressTools } from "./tools/egress";
import { clickOpPlatformTools } from "./tools/click-op-platforms";
import { shapeTools } from "./tools/shape";
import { relationshipTools } from "./tools/relationships";
import { answerConsultationTools, consultTools, readConsultationsTools } from "./tools/consultations";
import { explorationDocsTools, roleDocsTools, todoDocsTools } from "./tools/docs";
import { answerQuestionsTools, explorationSessionTools, placeItemTool } from "./tools/exploration";
import { goAheadTools } from "./tools/go-ahead";
import { sideDoorTools } from "./tools/side-door";
import { listClientsTool } from "./tools/catalogue";
import { simulatorTools } from "./tools/simulator";
import { researchTools } from "./tools/research";
import { wikiTools } from "./tools/wiki";
import { macTools } from "./tools/mac";
import { printerTools } from "./tools/printer";
import { tillTools } from "./tools/till";
import type { HarnessTool } from "./harness-tool";
import { repoRelocationTools, repoTools } from "./tools/repos";
import { gitOfRecordTools } from "./tools/git-of-record";
import { landTools, ownEnvironmentTools, pinnedCopyTools } from "./tools/land";
import { pullReplyTools } from "./tools/pull-reply";
import { envCommandTools } from "./tools/env-command";
import { copyLogTools } from "./tools/copy-log";
import { stagingClusterTools, stagingReadsTools, stagingWalkTools } from "./tools/staging-reads";
import { azureReadsTools } from "./tools/azure-reads";
import { awsSpendTools } from "./tools/aws-spend";
import { evalTools } from "./tools/evals";
import { historyTools } from "./tools/history";
import { historySetUp } from "./history/pools";
import { isPlatformProduct, readsByDate, readsHistory, readsRoundExploration } from "./history/reach";
import { readingsTools } from "./tools/readings";
import { queueTools } from "./tools/queue";
import { afkDocsTools } from "./tools/afk-docs";
import { hubLogTools } from "./tools/hub-log";
import { cellReadTools } from "./tools/cell-read";
import { listExplorationsTools } from "./tools/explorations-list";
import { readSessionTools } from "./tools/read-session";
import { spendTools } from "./tools/spend";
import { deliveryTools } from "./tools/delivery";
import { askQuestionsTools } from "./tools/questions";
import { requestCommandTools } from "./tools/command";
import { serve } from "./docs-mcp";
import { type RoleJob } from "./domain/jobs";
import { isRoleJob } from "./domain/sessions";
import { bySession } from "./domain/todos";
import { productManagerTools, readPlanTool, setAcceptanceTool } from "./tools/product-manager";
import { opsManagerTools, readA11yTools, readAlertsTools, readBrowserErrorTools, readLandingSpeedTools, readRouteTools } from "./tools/ops-manager";
import { alertSourceTools } from "./tools/alert-sources";
import { codeHealthTools } from "./tools/code-health";
import { sweepTools } from "./tools/sweep-read";
import { securityLeadTools } from "./tools/security-lead";
import { signedDocAmendmentTools } from "./tools/signed-amendments";
import { architectTools } from "./tools/architect";
import { deliveryLeadTools } from "./tools/delivery-lead";
import { roleHoldTools } from "./tools/role-holds";
import { verifyTools } from "./tools/verify";
import { clickOpDriverTools } from "./tools/click-op-driver";
import { roundOfSession } from "./verify-kinds";
import { clickOpsFacts } from "./click-ops-switch";
import type { ClickOpsFacts } from "./walls";
import { JOB_PROFILE } from "./job-profiles";
import { archiveProductTools, explores, productRecordTools } from "./tools/product";
import { agendaTools } from "./tools/agenda";
import { passTools } from "./tools/passes";
import { ruleUseTools } from "./tools/rule-use";
import { docLintTools } from "./tools/doc-lint";
import { landingDecisionTools } from "./tools/landing-decision";
import { routeDecisionTools } from "./tools/route-decision";
import { byEyeTools } from "./tools/by-eye";
import { stillTools } from "./tools/stills";
import { restTools } from "./tools/rest";
export type { Attached, Channels, Seat } from "./session-channels";

/**
 * Which of a product's todos have a session running on them right now.
 *
 * A function rather than a value because a surface is built once at spawn and
 * asked for years. It has to be liveness and not the stored status: the rows
 * are a lagging record, so reading them would call every todo ever started in
 * flight (TODO-56 is the reconciliation that would fix that, and has not
 * run).
 *
 * Declared beside the tool that reads it, now that `list_todos` lives on the
 * side door, and re-exported here because this is where the session manager
 * has always imported it from.
 */
export type { TodosInFlight } from "./tools/side-door";

export type { SessionHooks } from "./tools/exploration";

/**
 * A session on a product: the whole thing. A session on one of its todos gets
 * the same server, because the todo altitude is the product altitude narrowed
 * and every tool here is as true of it. The one difference is the doc
 * surface — pass `todoId` and list_docs and search_docs cover that todo's
 * attachments alongside the product's tree, which is where a thinking pass
 * hangs what it settled; without one, the session is an exploration, and they
 * cover its own documents instead (AFK-156). No surface restricts where a document may be written; the default is all a
 * surface decides (AFK-19).
 */
export async function createProductMcpServer(
  productId: string,
  /** The session this server belongs to — recorded on any todo it files. */
  sessionId: string,
  attached?: Attached,
  channels: Channels = {},
) {
  return serve(await productTools(productId, sessionId, attached, channels), "harness");
}

/**
 * Read the seat from the store: the session row's job and the product's
 * roles, once, and a Verify's kind from its round (AFK-6332), which its start
 * claims before the spec builds this.
 */
export async function resolveSeat(productId: string, sessionId: string, todoId?: Attached): Promise<Seat> {
  const [session, product] = await Promise.all([getSession(sessionId), getProduct(productId)]);
  const verifyKind = session?.job === "verify" ? (await roundOfSession(sessionId))?.kind : undefined;
  const clickOps = await clickOpsFacts(productId);
  return {
    productId,
    sessionId,
    ...(todoId !== undefined ? { todoId } : {}),
    job: session?.job ?? null,
    rolesOn: product?.rolesOn ?? [],
    ...(product ? { clientId: product.clientId } : {}),
    platform: !!product && isPlatformProduct(product),
    ...(historySetUp(!!product && isPlatformProduct(product) ? "platform" : "client") ? {} : { historyOff: true }),
    ...(verifyKind ? { verifyKind } : {}),
    ...seatClickOps(clickOps),
  };
}

/** The Click ops switch on a seat only where it is on (AFK-10228), so a seat with it off reads as every seat did before. */
function seatClickOps(clickOps: ClickOpsFacts): Pick<Seat, "clickOps"> {
  return clickOps.on ? { clickOps } : {};
}

/**
 * The product surface as a list, which is what makes it testable — the same
 * shape `tools/docs.ts` exposes. `serve` is a wrapper around this and nothing
 * else.
 */
export async function productTools(
  productId: string,
  /** The session this surface belongs to — recorded on any todo it files. */
  sessionId: string,
  /** The todo (id or ref) this session is on; absent for an exploration. */
  attached?: Attached,
  channels: Channels = {},
): Promise<HarnessTool[]> {
  return productSurface(await resolveSeat(productId, sessionId, attached), channels);
}

/**
 * What a seat with these channels is served: every grant whose condition
 * holds, in the table's order. A job whose profile names a `surface` (a
 * Verify, AFK-1746) is narrowed by name rather than by scope: it reviews read
 * only and returns, so it holds those tools alone.
 */
export async function productSurface(seat: Seat, channels: Channels = {}): Promise<HarnessTool[]> {
  const served = GRANTS.filter((grant) => grant.servedWhen(seat, channels));
  const tools = (await Promise.all(served.map((grant) => grant.tools(seat, channels)))).flat();
  const surface = seat.job ? JOB_PROFILE[seat.job].surface : undefined;
  return surface ? tools.filter((t) => surface.has(t.name)) : tools;
}

/**
 * One grant's tools, where the seat is served them — for a reader that wants
 * one role's own tools without the rest of its surface (the eval suite's ops
 * manager). Empty where the grant's condition does not hold.
 */
export async function grantedTools(key: GrantKey, seat: Seat, channels: Channels = {}): Promise<HarnessTool[]> {
  const grant = GRANTS.find((g) => g.key === key)!;
  return grant.servedWhen(seat, channels) ? await grant.tools(seat, channels) : [];
}

/** A session on a todo, rather than an exploration. */
const narrowed = (seat: Seat) => seat.todoId !== undefined;

/** The session holds this role, and the product has it on (AFK-992, AFK-1189). */
const holdsRole = (seat: Seat, job: RoleJob) => seat.job === job && seat.rolesOn.includes(job);

/** A Do: on its todo, holding the card (AFK-574). */
const holdsCard = (seat: Seat, channels: Channels) =>
  !!seat.todoId && !!channels.hooks && "holdsCard" in channels.hooks;

/** A grant's name, for `grantedTools`. */
export type GrantKey = (typeof GRANTS)[number]["key"];

interface Grant {
  key: string;
  /** Whether this seat, with these channels, holds the grant's tools. */
  servedWhen: (seat: Seat, channels: Channels) => boolean;
  tools: (seat: Seat, channels: Channels) => HarnessTool[] | Promise<HarnessTool[]>;
}

const always = () => true;

/**
 * Which tools a seat holds (AFK-1110): one row per grant, in the order a
 * surface lists them. Every reader of "which tools does this session have"
 * reads this — the session's own server, the catalogue every surface is
 * probed from (`everySurface`), the prose guards and the eval suite — so
 * none of them works it out again.
 *
 * The agent-facing state surface for a session inside a product's workspace.
 * Scoped by session attachment (proven: scoped surfaces need no ids and no
 * steering), with capability parity — there is no denial list, and what
 * shapes a session is its scope and its skill's workflow contract. The one
 * thing that binds everyone is that derived, platform-owned state (a repo's
 * checkout path, a run's liveness) has no write path at all.
 */
const GRANTS = [
  {
    key: "product",
    servedWhen: always,
    tools: (seat) => productRecordTools(seat),
  },
  {
    // The ids update_product's client_id takes: a product session sees
    // clients otherwise only as the owners list_products names, and its own
    // client may own nothing else yet. Cut to what it may name (AFK-3831).
    key: "clients",
    servedWhen: explores,
    tools: (seat) => [listClientsTool(seat.sessionId, seat.productId)],
  },
  {
    key: "workspace",
    servedWhen: always,
    tools: (seat, channels) => {
      const { productId, sessionId } = seat;
      const { approveTool, approveDelivery } = channels;
      return [
        ...archiveProductTools(seat),
        ...repoTools(seat, channels),
        ...repoRelocationTools({ productId, sessionId }),
        ...gitOfRecordTools({ productId, sessionId }),
        // A Do's confirming call parks it on its landing (AFK-2290); any other session holds.
        ...landTools({ productId, sessionId, finish: holdsCard(seat, channels) ? (channels.hooks as DoSessionHooks).finish : undefined }),
        ...deliveryTools({ productId, sessionId, approve: approveDelivery }),
        ...declaredToolTools({ productId, sessionId, approve: approveTool }),
        ...egressTools({ productId, sessionId }),
        ...clickOpPlatformTools({ productId, sessionId }),
        ...shapeTools({ productId }),
        ...relationshipTools({ productId, sessionId }),
        ...readConsultationsTools({ productId, sessionId }),
      ];
    },
  },
  {
    // The board's history and its sessions' conversations (AFK-652, AFK-425),
    // for whom history/reach.ts lets read them (AFK-2567): every session on
    // afk, and an exploration or a role anywhere else. query_history only
    // where the instance names its connection; read_session reads the store
    // itself, so it stays (AFK-10253).
    key: "history",
    servedWhen: (seat) => readsHistory(seat.job, !!seat.platform),
    tools: ({ productId, sessionId, historyOff }) => [
      ...(historyOff ? [] : historyTools({ productId, sessionId })),
      ...readSessionTools({ productId, sessionId }),
    ],
  },
  {
    // A product's explorations by date (AFK-10237): explorations and roles alone, on afk too, never a Do.
    key: "explorations-by-date",
    servedWhen: (seat) => readsByDate(seat.job),
    tools: ({ productId, sessionId }) => listExplorationsTools({ productId, sessionId }),
  },
  {
    // What a product's work cost, by todo (AFK-10241): an exploration or a role, on afk too, never a Do, a Verify or a pass (AFK-1030).
    key: "spend",
    servedWhen: (seat) => readsByDate(seat.job),
    tools: ({ productId, sessionId }) => spendTools({ productId, sessionId }),
  },
  {
    // A product's history by date (AFK-10209's ruling): an exploration or a role on any product, afk's own included.
    key: "readings",
    servedWhen: (seat) => readsByDate(seat.job),
    tools: ({ productId, sessionId }) => readingsTools({ productId, sessionId }),
  },
  {
    // Why a product's work waits, in afk's own reasons (AFK-14642): an exploration or a role, as the reads beside it.
    key: "queue",
    servedWhen: (seat) => readsByDate(seat.job),
    tools: ({ productId, sessionId }) => queueTools({ productId, sessionId }),
  },
  {
    // afk's own documents as the release carries them (AFK-14643): explorations and roles alone, on afk too, never a Do.
    key: "afk-docs",
    servedWhen: (seat) => readsByDate(seat.job),
    tools: ({ sessionId, platform }) => afkDocsTools({ sessionId, platform: !!platform }),
  },
  {
    // A plan Verify off afk reads its running round's exploration alone, by read_session, never query_history (AFK-6285).
    key: "round-exploration",
    servedWhen: (seat) => readsRoundExploration(seat.job, !!seat.platform, seat.verifyKind),
    tools: ({ productId, sessionId }) => readSessionTools({ productId, sessionId }),
  },
  {
    // The hub's own log reads as the platform role alone, so afk's sessions alone hold it (AFK-2567).
    key: "hub-log",
    servedWhen: (seat) => !!seat.platform,
    tools: ({ productId, sessionId }) => hubLogTools({ productId, sessionId }),
  },
  {
    // A cell's logs, events and pods read as the platform role alone, as the hub's log is (AFK-7221).
    key: "cell-read",
    servedWhen: (seat) => !!seat.platform,
    tools: ({ productId, sessionId }) => cellReadTools({ productId, sessionId }),
  },
  {
    // A read of afk's staging cluster (AFK-7223): afk's ops manager and its Dos alone, which the tool checks again.
    key: "staging-cluster",
    servedWhen: (seat) => !!seat.platform && ((narrowed(seat) && seat.job === "do") || holdsRole(seat, "ops_manager")),
    tools: ({ productId, sessionId }) => stagingClusterTools({ productId, sessionId }),
  },
  {
    // A read of afk's staging board (AFK-10329): afk's UX manager and a UX pass on afk walk it, which the tool checks again.
    // Its reads alone: its steps and a replay's copy stay a Do's (`do-proofs`).
    key: "staging-walks",
    servedWhen: (seat) => !!seat.platform && !narrowed(seat) && (holdsRole(seat, "ux_manager") || seat.job === "ux"),
    tools: ({ productId, sessionId }) => stagingWalkTools({ productId, sessionId }),
  },
  {
    // A read of Azure's subscription as its reader (AFK-5537): afk's ops manager alone, which the tool checks again.
    key: "azure-reads",
    servedWhen: (seat) => !!seat.platform && holdsRole(seat, "ops_manager"),
    tools: ({ productId, sessionId }) => azureReadsTools({ productId, sessionId }),
  },
  {
    // A read of the AWS rehearsal's spend as AWS's reader (AFK-10846): afk's ops manager alone, which the tool checks again.
    key: "aws-spend",
    servedWhen: (seat) => !!seat.platform && holdsRole(seat, "ops_manager"),
    tools: ({ productId, sessionId }) => awsSpendTools({ productId, sessionId }),
  },
  {
    // A Do's own proofs: its environment that follows its branch (AFK-814),
    // and its own eval, in a pod on its cell's eval pool (AFK-4320). Each
    // refuses a session not on a todo (AFK-2567). On afk's own product, its
    // reads of afk's staging board (AFK-6794) and its steps there (AFK-7224),
    // which refuse all but a Do.
    key: "do-proofs",
    servedWhen: narrowed,
    tools: ({ productId, sessionId, platform }) => [
      ...ownEnvironmentTools({ productId, sessionId }),
      ...evalTools({ productId, sessionId }),
      ...(platform ? stagingReadsTools({ productId, sessionId }) : []),
    ],
  },
  {
    // A Do's reply on the pull request its own landing opened (AFK-10414), which refuses any other session.
    key: "pull-replies",
    servedWhen: (seat) => narrowed(seat) && seat.job === "do",
    tools: ({ productId, sessionId }) => pullReplyTools({ productId, sessionId }),
  },
  {
    // A copy at one commit (AFK-1851): a Do's, or the Verify of its change, whose call refuses anyone else (AFK-2567),
    // a plan's or a range's Verify included, so neither is served it (AFK-6332); and a command in a workload of one's
    // own copy (AFK-4977), which refuses an environment the session doesn't hold, and the log of one (AFK-13434).
    key: "pinned-copy",
    servedWhen: (seat) => narrowed(seat) || seat.verifyKind === "change",
    tools: ({ productId, sessionId }) => [...pinnedCopyTools({ productId, sessionId }), ...envCommandTools({ productId, sessionId }), ...copyLogTools({ productId, sessionId })],
  },
  {
    key: "todos",
    servedWhen: always,
    tools: ({ productId, sessionId, todoId, job, platform }, { hooks, inFlight, approveUpstream }) => [
      /* The side door, defaulted to this session's product: add_todo, the
         product ids it takes, the three reads that reach every list (AFK-143),
         and the three writes that name one todo and reach it wherever it was
         filed (AFK-161). All of them were written out here until they were
         wanted on surfaces with no own product, at which point one copy was one
         too many. `inFlight` and `onClosed` are the halves only this surface can
         supply. Closing the todo it was started on is a session saying it is
         done — the one act that means it, which is why the agent is not asked
         to say so twice. Its own todo only: closing a neighbour's, or another
         product's, is triage. So is ordering: `reorder_todos` is retired
         (AFK-200), and a todo's place is when it was filed (AFK-2910). */
      ...sideDoorTools(
        productId,
        sessionId,
        inFlight,
        (todo) => {
          if (todo.id === todoId && hooks && "holdsCard" in hooks) hooks.finish();
        },
        todoId,
        // A Do reopening its own todo is going on working it, so its card
        // stays on Activity rather than leaving it for Plan under a live
        // session (AFK-453). Only a Do holds the card. Every other reopen —
        // a neighbour's, the todo pane's — keeps the store's rule.
        async (todo) => {
          if (todo.id === todoId && hooks && "holdsCard" in hooks) await putOnActivity(bySession(sessionId), todo.id);
        },
        // A Do's need on its own todo parks it (AFK-1921): only a Do holds the card, so only a Do can.
        hooks && "holdsCard" in hooks ? () => hooks.finish() : undefined,
        // One todo for a finding wake's findings (AFK-4688).
        hooks?.rollUpSince,
        // An issue for a public tracker waits on the work's owner's card (AFK-2655).
        approveUpstream,
        // Off afk, where list_docs can't read afk's documents, a seat holding read_afk_docs is pointed at it (AFK-14643).
        readsByDate(job) && !platform,
      ),
    ],
  },
  {
    key: "agenda",
    servedWhen: always,
    tools: () => agendaTools(),
  },
  {
    // Beside set_agenda because the two are one subject — how a session
    // questions a human — and gated on the channel as rest_until is on its
    // own: no session behind the surface, no channel to a human, no tool.
    key: "questions",
    servedWhen: (_seat, { ask }) => !!ask,
    tools: (seat, { ask }) => askQuestionsTools(seat, ask!),
  },
  {
    // Beside ask_questions, and gated the same way (AFK-276).
    key: "command",
    servedWhen: (_seat, { command }) => !!command,
    tools: (seat, { command }) => requestCommandTools(seat, command!),
  },
  {
    // The ops manager's alert state (AFK-350): an ops-manager session, on a
    // product with the role on — a Do or another role has no alert poll to read.
    key: "alerts",
    servedWhen: (seat) => holdsRole(seat, "ops_manager"),
    tools: ({ productId, sessionId }) => readAlertsTools(productId, sessionId),
  },
  {
    // The ops manager's own hand on its alert sources (AFK-2877), on the
    // same gate: it adds, changes and removes them with no card, since a
    // source only reads, and never names where a credential goes.
    key: "alert-sources",
    servedWhen: (seat) => holdsRole(seat, "ops_manager"),
    tools: ({ productId }) => alertSourceTools(productId),
  },
  {
    // Route timings (AFK-1745), for whoever its check wakes: the ops
    // manager, or the tech lead for Q1 and Q2 once it is on. They are afk's
    // own board's, so afk's roles alone are woken for them (AFK-2567).
    key: "route-readings",
    servedWhen: (seat) => !!seat.platform && (holdsRole(seat, "ops_manager") || holdsRole(seat, "tech_lead")),
    tools: () => readRouteTools(),
  },
  {
    // Which open todo on afk's list holds a route's fix (AFK-7384), on the
    // same gate: the route check then wakes nobody for that route again
    // until the todo closes or the route reads worse.
    key: "route-decision",
    servedWhen: (seat) => !!seat.platform && (holdsRole(seat, "ops_manager") || holdsRole(seat, "tech_lead")),
    tools: ({ sessionId }) => routeDecisionTools(sessionId),
  },
  {
    // Q5's browser read (AFK-2873), for whom its reading tells, the ops
    // manager, and the tech lead: on afk alone, since a sample can carry
    // what a page showed any client's people.
    key: "browser-errors",
    servedWhen: (seat) => !!seat.platform && (holdsRole(seat, "ops_manager") || holdsRole(seat, "tech_lead")),
    tools: () => readBrowserErrorTools(),
  },
  {
    // Landing speed (AFK-2478), for whom the landing-speed reading tells,
    // the tech lead or else the ops manager, and the codebase pass,
    // which judges where change is expensive. Its own product only.
    key: "landing-speed",
    servedWhen: (seat) => holdsRole(seat, "ops_manager") || holdsRole(seat, "tech_lead") || seat.job === "architecture",
    tools: ({ productId }) => readLandingSpeedTools(productId),
  },
  {
    // afk's code-health reading of a repo (AFK-10364): the tech lead, the
    // codebase pass and explorations, which weigh hotspots and plan splits,
    // never a Do or a Verify, whose change the lander reads for them.
    key: "code-health",
    servedWhen: (seat) => holdsRole(seat, "tech_lead") || seat.job === "architecture" || (!narrowed(seat) && seat.job === "explore"),
    tools: ({ productId }) => codeHealthTools(productId),
  },
  {
    // What a sweep of the documents works through since a bound (AFK-10938):
    // the tech lead, which sweeps, and the codebase pass, which reads the
    // same landings, on the tech lead's mark; and the ops manager, which
    // reads the `hub` deliveries afk promotes with no ops wake, on a mark
    // of its own (AFK-11124). No other seat, since the read moves a mark.
    key: "sweep-read",
    servedWhen: (seat) => holdsRole(seat, "tech_lead") || holdsRole(seat, "ops_manager") || seat.job === "architecture",
    tools: (seat) => sweepTools(seat.productId, undefined, holdsRole(seat, "ops_manager") ? "ops_manager" : "tech_lead"),
  },
  {
    // The tech lead's decision on a check-time landing flag (AFK-3329): the
    // tech lead alone, on its own product's flags; it records and gates nothing.
    key: "landing-decision",
    servedWhen: (seat) => holdsRole(seat, "tech_lead"),
    tools: ({ productId, sessionId }) => landingDecisionTools(productId, sessionId),
  },
  {
    // Which rules Verifies cited (AFK-3348), for whom a pass ends on it:
    // the tech lead and the UX manager, and the codebase and UX passes.
    key: "rule-use",
    servedWhen: (seat) => holdsRole(seat, "tech_lead") || holdsRole(seat, "ux_manager") || seat.job === "architecture" || seat.job === "ux",
    tools: ({ productId }) => ruleUseTools(productId),
  },
  {
    // The document lint (AFK-1973), for the codebase pass whose Documents
    // step fixes what it finds, and the tech lead who keeps that pass.
    key: "doc-lint",
    servedWhen: (seat) => holdsRole(seat, "tech_lead") || seat.job === "architecture",
    tools: ({ productId }) => docLintTools(productId),
  },
  {
    // The accessibility check (AFK-2045), for whom it wakes: the UX manager,
    // who keeps Q8, or the tech lead standing in, on afk alone, whose board it reads (AFK-2567).
    key: "a11y-check",
    servedWhen: (seat) => !!seat.platform && (holdsRole(seat, "ux_manager") || holdsRole(seat, "tech_lead")),
    tools: () => readA11yTools(),
  },
  {
    // By-eye checks (AFK-1953): the UX manager puts them to the Inbox from
    // its list, stamps their set-up and withdraws them.
    key: "by-eye",
    servedWhen: (seat) => holdsRole(seat, "ux_manager"),
    tools: ({ productId, sessionId }) => byEyeTools(productId, sessionId),
  },
  {
    // The scheduled wakes' read tools, the register and the rehearsal
    // record (AFK-440), gated the same way for the same reason.
    key: "ops-manager",
    servedWhen: (seat) => holdsRole(seat, "ops_manager"),
    tools: ({ productId, sessionId, clickOps }) => opsManagerTools(productId, sessionId, undefined, clickOps),
  },
  {
    // A Verify's verdict (AFK-1746).
    key: "verify",
    servedWhen: (seat) => !!seat.job && JOB_PROFILE[seat.job].family === "verify",
    tools: ({ sessionId }) => verifyTools(sessionId),
  },
  {
    // afk's go-ahead check (AFK-10942): its pass-on, beside answer_questions.
    key: "go-ahead-check",
    servedWhen: (seat) => seat.job === "go_ahead",
    tools: (_seat, { hooks }) => goAheadTools(hooks),
  },
  {
    // A click op's driver (AFK-10220): its sign-in wait and its closing line.
    key: "click-op-driver",
    servedWhen: (seat) => seat.job === "click_op",
    tools: ({ sessionId }) => clickOpDriverTools(sessionId),
  },
  {
    // The Delivery lead's order, checks and asks (AFK-1189), gated as the ops manager's are.
    key: "delivery-lead",
    servedWhen: (seat) => holdsRole(seat, "delivery_lead"),
    tools: ({ productId, sessionId }) => deliveryLeadTools(productId, sessionId),
  },
  {
    // The architect's check and its amendments to the Architecture (AFK-2427), gated as the Delivery lead's are.
    key: "architect",
    servedWhen: (seat) => holdsRole(seat, "architect"),
    tools: ({ productId, sessionId }) => [...architectTools(productId, sessionId), ...consultTools(productId, sessionId)],
  },
  {
    // Any role on, asked by another product's architect about a relationship between them (AFK-2429).
    key: "consulted",
    servedWhen: (seat) => !seat.todoId && isRoleJob(seat.job) && seat.rolesOn.includes(seat.job),
    tools: ({ sessionId }) => answerConsultationTools(sessionId),
  },
  {
    // A standing role's own stored holds (AFK-11121): each role on, in its
    // own session, stores the lines it owes at an event, and the stored-holds
    // sweep wakes it at that event. No Do, pass or exploration holds them.
    key: "role-holds",
    servedWhen: (seat) => isRoleJob(seat.job) && holdsRole(seat, seat.job),
    tools: ({ productId, sessionId, job }) => roleHoldTools(productId, job as RoleJob, sessionId),
  },
  {
    // The security lead's monitor (AFK-992), gated as the ops manager's are.
    key: "security-lead",
    servedWhen: (seat) => holdsRole(seat, "security_lead"),
    tools: ({ productId, sessionId, historyOff }) => securityLeadTools(productId, sessionId, historyOff),
  },
  {
    // The tech lead's amendments to the Quality register (AFK-2051), gated as
    // the security lead's are: wired to the register alone.
    key: "tech-lead",
    servedWhen: (seat) => holdsRole(seat, "tech_lead"),
    tools: ({ productId, sessionId }) =>
      signedDocAmendmentTools(
        productId,
        sessionId,
        "tech_lead",
        "a quality's row or cell to add, correct or retire, from your codebase pass or a Do that handed you its wording",
      ),
  },
  {
    // The product manager's own reach into Ready (AFK-344, reversing
    // adr/0029's "no MCP tool reaches it"). Gated the same way the ops
    // manager's are: this session's own job, on a product with that role on
    // — a Do or another role still triages by hand or not at all.
    key: "product-manager",
    servedWhen: (seat) => holdsRole(seat, "product_manager"),
    tools: ({ productId, sessionId }) => productManagerTools(productId, sessionId),
  },
  {
    // Where the product manager is off, an exploration files the work, so it
    // writes the criteria too (AFK-3634): nothing else could, and the lander
    // reads a `Journey:` line only from them. Where the role is on, they
    // stay its alone, and no Do, pass or other role ever holds the tool.
    key: "exploration-acceptance",
    servedWhen: (seat) => !narrowed(seat) && seat.job === "explore" && !seat.rolesOn.includes("product_manager"),
    tools: ({ productId, sessionId }) => [setAcceptanceTool(productId, sessionId)],
  },
  {
    // An exploration places what it files on a person's answer to its
    // placing question (AFK-3594), reading the Plan to name where. The
    // product manager places with place_epic instead, and where it is on it
    // places what an exploration files too (AFK-10210).
    key: "exploration-placing",
    servedWhen: (seat) => !narrowed(seat) && seat.job === "explore" && !seat.rolesOn.includes("product_manager"),
    tools: ({ productId, sessionId }) => [readPlanTool(productId), placeItemTool(sessionId, productId)],
  },
  {
    // Each pass's stamp, where the seat's job may run that pass (`passTools`, AFK-2567).
    key: "passes",
    servedWhen: always,
    tools: (seat) => passTools(seat),
  },
  {
    // Every product session may want a simulator of its own (AFK-611),
    // builds and tests on the Mac service (AFK-646), a printer on a Mac's
    // network (AFK-644), and a till paired with one (AFK-645), and the open
    // web, through a research session that holds no data (AFK-1007).
    key: "machines",
    servedWhen: always,
    tools: ({ productId, sessionId }) => [
      ...simulatorTools(sessionId, productId),
      ...researchTools(sessionId),
      ...macTools(productId, sessionId),
      ...printerTools(sessionId),
      ...tillTools(sessionId),
    ],
  },
  {
    // A client's wikis, for every session on its products (AFK-9816): none
    // where the client's sessions read no Confluence spaces.
    key: "wiki",
    servedWhen: always,
    tools: async ({ productId, clientId }) => {
      const client = clientId ?? (await getProduct(productId))?.clientId;
      return client ? wikiTools({ clientId: client }) : [];
    },
  },
  {
    key: "todo-docs",
    servedWhen: (seat) => !!seat.todoId,
    tools: ({ productId, sessionId, todoId }, { approvePolicy }) => todoDocsTools(productId, todoId!, sessionId, approvePolicy),
  },
  {
    // A standing role's docs are its own (AFK-372's *Documents a role
    // owns*, AFK-374) — everyone else above a todo is an exploration or an
    // codebase pass, and gets the tree.
    key: "role-docs",
    servedWhen: (seat) => !seat.todoId && isRoleJob(seat.job),
    tools: ({ productId, sessionId, job }, { approvePolicy }) =>
      roleDocsTools({ productId, roleJob: job as RoleJob }, sessionId, approvePolicy),
  },
  {
    key: "exploration-docs",
    servedWhen: (seat) => !seat.todoId && !isRoleJob(seat.job),
    tools: ({ productId, sessionId }, { approvePolicy }) => explorationDocsTools({ productId }, sessionId, approvePolicy),
  },
  {
    // An exploration has neither the todo nor the card, but it does have a
    // name — its own tools, shared with the client surface (AFK-175). Either
    // may have filed a todo whose Do asks it first, so both answer (AFK-249).
    key: "exploration",
    servedWhen: (seat) => !narrowed(seat),
    tools: ({ productId, sessionId, job, rolesOn }, { hooks }) =>
      explorationSessionTools(sessionId, hooks, productId, job, rolesOn.includes("product_manager")),
  },
  {
    key: "answering",
    servedWhen: (seat, { hooks }) => narrowed(seat) && !!hooks,
    tools: (_seat, { hooks }) => answerQuestionsTools(hooks),
  },
  {
    // A Do names the still that meets its todo's `Still:` line (AFK-1866).
    key: "stills",
    servedWhen: holdsCard,
    tools: (seat) => stillTools(seat),
  },
  {
    // A Do ends itself on the user's word, releasing the todo, and may rest
    // its card — the one job that holds one (AFK-188, AFK-574, AFK-101).
    key: "card",
    servedWhen: holdsCard,
    tools: (seat, { hooks }) => restTools(seat, hooks as DoSessionHooks),
  },
] as const satisfies readonly Grant[];
