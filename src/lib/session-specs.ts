/**
 * The launch specs (AFK-5218, moved out of `session-manager.ts`): what each
 * job's session is spawned with, built when it starts or revives.
 */
import { REDACT_ENV } from "./playwright-inline";
import { KEY_SHAPES_ENV, keyShapesEnv } from "./redaction";
import path from "node:path";
import { livePresence } from "./live-presence";
import type { McpStdioServerConfig, Options } from "@anthropic-ai/claude-agent-sdk";
import { screenConfigPath } from "./screens";
import { launchManager, type SessionSpec } from "./session-spec";
import { heldAnswers } from "./held-answers";
import { answerDelivery } from "./answer-delivery";
import type { AccountSettings } from "./account-token";
import { CREDENTIAL_JOB_LABEL } from "./domain/credentials";
import { type RoleJob, type RoleScope, type SessionJob, SUBJECT_ASKER_JOBS } from "./domain/jobs";
import type { Product } from "./domain/products";
import type { ClickOpPlatform } from "./click-op-platforms";
import type { AltitudeJob, HarnessSession, TodoSessionMode } from "./domain/sessions";
import { DO_DISALLOWED_TOOLS } from "./domain/sessions";
import type { NeedEnd, Todo, TodoWait } from "./domain/todos";
import type { ClickOp } from "./domain/click-ops";
import { AFK_HOME as WORKSPACE_DIR } from "./repo-path";
import { getClient } from "./store/bound/clients";
import { credentialsForSession } from "./store/bound/credentials";
import { listDesignsFor } from "./store/bound/designs";
import { listDocsFor, listDocsForClient } from "./store/bound/docs";
import { epicsForBriefing, getEpic } from "./store/bound/epics";
import { needsOf } from "./store/bound/needs";
import { getProduct, getTodo, listProductsForClient } from "./store/bound/products";
import { appendSessionEvent, getSession, getSessionByRef, listPeopleKnownEvents } from "./store/bound/sessions";
import {
  ACCEPTANCE_ROLE_CLAUSE,
  JOURNEY_FILER_RULE,
  architecturePreamble,
  clientDocsPreamble,
  type DrawnOrigin,
  type EpicSummary,
  explorePreamble,
  type FilerPlans,
  goalsInUseClause,
  goalsRoleClause,
  landingRoutes,
  OPS_POLICY_PEOPLE_RULE,
  opsSourcingClause,
  STAGING_STEPS_ASK_RULE,
  PRODUCT_MANAGER_INBOX_CLAUSE,
  productPreamble,
  rolePreamble,
  type SelfRef,
  todoPreamble,
  verifyPreamble,
  type WhosWho,
  clickOpPreamble,
  GUEST_ROLE_WORDS,
} from "./preambles";
import { onHub } from "./hub";
import { peopleAt } from "./people-view";
import { roleLabel } from "./roles";
import { hereWithRoles, originRef } from "./session-rows";
import { hereNow } from "./here-now";
import { knownIds } from "./people-known";
import { ownerOfSessionId } from "./owners";
import type { SessionFactories } from "./session-factories";
import { drawnOrigin } from "./drawn-origin";
import { CLIENT_JOB_PROFILE, type ClientJob, JOB_PROFILE, PASS_NOUN, profileOf, servesWikiTools } from "./job-profiles";
import { commitsSinceArchPass } from "./product-workspace";
import { BUILDING_JOBS, clientSessionName, productPeerPrefix, productSessionName } from "./session-name";
import {
  askQuestionsHook,
  clientStoreHooks,
  doSessionHooks,
  productChannels,
  routeHooks,
  sessionHooks,
  storeHooks,
  todosInFlight,
} from "./session-hooks";
import { rolesTakingQuestions } from "./architect";
import { isPlatformProduct } from "./history/reach";
import { scheduledPassGuarded, sessionsInCells } from "./guardrails/approval";
import { assembleProductContext, epicsBlock, epicsSince } from "./context";
import { subjectlessClause, subjectlessFor, subjectRefusal } from "./staged-subjects";
import { ROLE_COPY } from "./role-copy";
import { serve, servedTools } from "./docs-mcp";
import { sessionFactory } from "./session-factories";
import type { AskQuestionsInput, AskQuestionSpec } from "./question-types";
import { type OpsWorld, platformOpsWorld, readOpsPolicy, servingPlaces } from "./ops-wakes";
import { roundOfSession, type RoundRecord, VERIFY_ADAPTERS, type VerifyKindAdapter } from "./verify-kinds";
import type { VerifyKind } from "./verify-rounds";
import { proofPlaceOf } from "./environments/proof-place";
import { plansOf } from "./plans";
import { callerSees, type Sees } from "./ref-sight";
import { callerFor, editsAcross } from "./reach";
import { HIDDEN_TODO, needEndsFor, sessionWaitRef } from "./wait-loops";
import { doFirstPrompt, HIDDEN_WRITER } from "./wakes";
import type { QuestionImages } from "./asset-ingest";
import { sayNeeds, unmetNeeds } from "./needs";
import { roleReference } from "./role-reference";
import { wikiSources, wikiSourcesLine } from "./connections/wiki-sources";
import { codeReadLines } from "./code-read-words";
import { clientCodeReads } from "./gateway/read-token";
import type { BriefedEpic } from "./store";
import { clickOpsFacts } from "./click-ops-switch";
import { opsHubParagraph } from "./ops-hub-briefing";
import { teamsBriefing } from "./requests/teams-feed";

export { drawnOrigin };

/**
 * The platform's lifecycle skills, shipped as a local plugin so they are
 * versioned with the platform rather than with whatever repo a session
 * happens to run in.
 *
 * This is how the injected-beats-repo-skills invariant is enforced, and it
 * takes both halves:
 *
 *  - **Namespacing.** Plugin skills are canonically `afk:implement`, so they
 *    cannot collide with a repo's `implement` in the first place.
 *  - **The allowlist.** `skills: [...]` is a context filter: skills not on
 *    the list are hidden from the model's listing *and* rejected by the Skill
 *    tool. A client repo's stale `/implement` and `/triage` are therefore
 *    unreachable, not merely out-ranked — while `settingSources` still
 *    includes 'project' so the repo's AGENTS.md / CLAUDE.md keep loading
 *    (the platform owns the lifecycle, the repo owns how-to-build-here).
 *
 * Verified against a client's repo carrying colliding skills of its own:
 * its stale `/implement` and `/triage` were unreachable rather than merely
 * out-ranked.
 */
// The SDK names a local plugin after its directory basename — the manifest's
// `name` field is not consulted for skill namespacing (SdkPluginConfig has no
// name override). The nesting under plugin/afk is what makes the skills
// register as `afk:refine` etc. rather than `plugin:refine`.
export const PLUGIN_DIR = path.join(/*turbopackIgnore: true*/ process.cwd(), "plugin", "afk");

/**
 * The wall-clock bound on every Playwright MCP call an afk session makes
 * (AFK-597), set as both servers' per-server `timeout`, which the CLI turns
 * into a "timed out after 300s" tool error the session sees and acts on.
 *
 * Without it a call is bounded only by the CLI's stdio idle timeout, 30 min
 * (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`, default 1800000 for a stdio server;
 * `MCP_TOOL_TIMEOUT` itself defaults to days), and `browser_run_code_unsafe`
 * awaits its code with no limit of its own: Playwright's action and
 * navigation timeouts reach only its built-in tools. A product's 8 Oct
 * rehearsal sat 30 min in one run_code (`goto` on stg) before "sent no
 * response or progress for 1800s" came back. The per-server value caps the
 * idle timeout as well, so this is the whole of the bound.
 *
 * Five minutes, because the longest call meant to succeed is `page.afk.start`
 * (`driving/rec.cjs`): up to 180 s while the audio tap compiles on first
 * use, then up to 30 s for each simulator. A step inside a rehearsal has its
 * own tighter bound there. Only the call ends: the server and its browser
 * stay up, so the next call reaches the same page (the 8 Oct session's next
 * run_code answered in 3 s), and a user signing into an open window keeps it.
 */
const PLAYWRIGHT_CALL_TIMEOUT_MS = 5 * 60_000;

/**
 * Every session's own browser (AFK-565): a `playwright` server per session,
 * named as the user's own settings name theirs so it replaces that one, and
 * so every `mcp__playwright__*` rule elsewhere still reaches it. The user's
 * entry holds the machine's one profile, and a peer's browser held it often
 * enough that the user could not sign in to a window a session had opened
 * for them (two client todos on 7 Oct; AFK-324, AFK-338 before).
 *
 * `--isolated` keeps the profile in memory, so nothing a page keeps
 * carries over to another session, even on the same product. It is headless
 * (AFK-613): nothing opens on the Mac, and the user watches it and takes
 * control of it inside the session instead, at the desk or on a phone, to
 * try something by hand, never to sign in for the session (AFK-682). A
 * person signs in only on a click op's driver, whose approver alone takes
 * control of its screen (AFK-10221, AFK-10228). `--config` names
 * the session's own file, which `screens.ts` writes as the session starts
 * with the debugging port afk attaches to (`openScreen`). None of the
 * presenter's cursor, pace or recording scripts: those are how a product
 * manager's drive looks, not what a browser is.
 */
export function sessionPlaywright(sessionId: string): NonNullable<Options["mcpServers"]>[string] {
  return {
    type: "stdio",
    command: "npx",
    args: [
      PLAYWRIGHT_MCP_PACKAGE,
      "--isolated",
      "--headless",
      // The server closes a headless browser after an hour with no call by
      // default, and a session waiting on the user's control makes none: a
      // sign-in that took the afternoon would come back to an empty page.
      "--idle-timeout",
      "0",
      "--config",
      screenConfigPath(sessionId),
    ],
    timeout: PLAYWRIGHT_CALL_TIMEOUT_MS,
  };
}

/**
 * The exact `@playwright/mcp` every local session's browser runs (AFK-1493).
 * A floating tag would fetch whatever npm published last, at start time,
 * skipping the Security standard's three-day minimum publish age. It is the
 * same version the runner image installs (images/runner/package.json, with
 * its lockfile), which a test holds them to: bump both together in a
 * dependency sweep.
 */
export const PLAYWRIGHT_MCP_PACKAGE = "@playwright/mcp@0.0.83";

/**
 * Whether a spec's `playwright` server is the session's own, reading the
 * config `openScreen` writes — not the presenter's, and not a test's empty
 * set of servers.
 */
export function usesSessionScreen(spec: SessionSpec, sessionId: string): boolean {
  const server = spec.mcpServers?.playwright as { args?: string[] } | undefined;
  return server?.args?.includes(screenConfigPath(sessionId)) ?? false;
}

/**
 * How long a browser call may wait on the user's control, in seconds: a
 * week, which is the SDK's word for "however long it takes" (Decided 9).
 * Only Hand back, or the session ending, lets it go sooner.
 */
export const SCREEN_HOLD_TIMEOUT_S = 7 * 24 * 60 * 60;

/** Every call to a session's browser, which the hold waits in front of. */
export const PLAYWRIGHT_MATCHER = "^mcp__playwright__";

/** Options with the account's credential helpers added to the settings the CLI is handed. */
export function withAccountSettings<O extends { settings?: Options["settings"] }>(options: O, settings: AccountSettings): O {
  if (Object.keys(settings).length === 0) return options;
  const base = typeof options.settings === "object" && options.settings ? options.settings : {};
  return { ...options, settings: { ...base, ...settings } };
}

/**
 * A session draws with afk's own `afk:design` skill and publishes to afk with
 * `publish_design` (AFK-847, epic AFK-844), whatever the client's Claude
 * account: Claude Code's own `design` skill became the user's command alone
 * on CLI 2.1.296, and the Artifact tool's Design type needs a subscription
 * afk may not rely on. `afk:design` goes wherever a session can be asked to
 * draw — Do, an exploration, and every product spec, so a role and a pass
 * (a UX pass draws its candidates) have it too. Nothing a session makes lands
 * on claude.ai: the Artifact tool and its skills are gone (AFK-850).
 */

/**
 * Where a session on a product runs: the workspace container, whose repos are
 * the checkouts. One derivation shared by every product-altitude spec,
 * because a second copy is a second thing to forget when the shape changes.
 */
function productCwd(product: Product): string {
  return product.workspaceReady ? product.workspacePath : WORKSPACE_DIR;
}

/** The product a todo belongs to, or a throw naming what was missing. */
async function productOf(todoId: string): Promise<{ todo: NonNullable<Awaited<ReturnType<typeof getTodo>>>; product: Product }> {
  const todo = await getTodo(todoId);
  if (!todo) throw new Error(`no todo with id ${todoId}`);
  const product = await getProduct(todo.productId);
  if (!product) throw new Error(`no product with id ${todo.productId}`);
  return { todo, product };
}

/**
 * A session above a todo, as it knows itself: its ref beside the name its
 * peers read it by (AFK-174), or nothing for a row that has none — which,
 * since a revival mints an old exploration one first (AFK-177), is only a
 * spec built for a row nothing has revived. Read off the row at spawn.
 */
async function selfRefOf(sessionId: string, sessionName: string): Promise<SelfRef | undefined> {
  const ref = (await getSession(sessionId))?.ref;
  return ref ? { ref, sessionName } : undefined;
}

/** Who holds Guest at the client a scope is under, and no role at the scope (AFK-14304), by name. */
async function guestsAt(scope: RoleScope): Promise<string[]> {
  const [{ loadRoleWorld, guestOnlyAt }, { listPeople }] = await Promise.all([import("./roles"), import("./store/bound/people")]);
  const [world, people] = await Promise.all([loadRoleWorld(), listPeople()]);
  return people.filter((p) => guestOnlyAt(world, p.id, scope)).map((p) => p.name).sort((a, b) => a.localeCompare(b));
}

/**
 * Who's who for a briefing on a hub (AFK-1038): the work's owner (AFK-1040),
 * the people with a role at the session's scope, and who has it open now. At a conversation's first
 * launch the briefing is what its agent reads for the rest of it (adr/0008),
 * so whoever it names as here is known, and never noted again as a reader.
 * Undefined on a Mac.
 */
async function whosWhoFor(scope: RoleScope, scopeName: string, sessionId: string): Promise<WhosWho | undefined> {
  if (!onHub()) return undefined;
  const view = await peopleAt(scope, null);
  // Proof session, a fixture identity (AFK-9601), is nobody to name among the people here.
  const people = view.people.flatMap((p) => (p.role && !p.pending && !p.fixture && p.role.role !== "guest" ? [{ name: p.person.name, role: roleLabel(p.role.role) }] : []));
  // And each Guest at the scope's client (AFK-14304), named so a session asks them only of their own team or Ask.
  people.push(...(await guestsAt(scope)).map((name) => ({ name, role: GUEST_ROLE_WORDS })));
  const row = await getSession(sessionId);
  const here = row ? await hereWithRoles(row, hereNow(sessionId)) : [];
  if (row && !row.cliSessionId && here.length) {
    const known = knownIds(await listPeopleKnownEvents(sessionId));
    const fresh = here.filter((p) => !known.has(p.id));
    if (fresh.length) {
      await appendSessionEvent(sessionId, "people_known", { people: fresh.map((p) => ({ id: p.id, name: p.name })), how: "briefing" });
    }
  }
  // Whose work it is (AFK-1040), with their role here where they hold one.
  const owner = await ownerOfSessionId(sessionId);
  const ownerRole = owner ? people.find((p) => p.name === owner.name)?.role : undefined;
  return {
    scope: scopeName,
    people,
    here: here.map((p) => (p.role ? `${p.name} (${p.role})` : p.name)),
    owner: owner ? (ownerRole ? `${owner.name} (${ownerRole})` : owner.name) : null,
  };
}

/**
 * The harness MCP server: harness-mcp reaches every tool's module, and the
 * session manager through them, so `session-wire.ts` hands it in from above
 * (AFK-5214).
 */
async function productMcpServer(...args: Parameters<SessionFactories["productMcpServer"]>): ReturnType<SessionFactories["productMcpServer"]> {
  return await sessionFactory("productMcpServer")(...args);
}

/**
 * A session on a product — the whole thing. Runs in the product's own
 * workspace, and measures codebase-pass staleness for the briefing to
 * decide on (see `productPreamble`, which owns the threshold).
 *
 * Named for its job, then by `what` — a todo's or an epic's ref, for the
 * specs built on this one — or else by the session's own ref where the row
 * carries one (every exploration, pass and role is minted one at birth), and
 * by the altitude for one that predates refs. The job also decides which half
 * of the peer protocol the briefing speaks (AFK-416).
 *
 * A spec built on this one that serves a harness surface of its own passes
 * it as `harness`, so a spawn builds its product surface once (AFK-728).
 */
async function productSpec(
  productId: string,
  sessionId: string,
  job: SessionJob,
  what?: string,
  harness?: Awaited<ReturnType<SessionFactories["productMcpServer"]>>,
  /**
   * List the epics a todo could join in the briefing (AFK-1317): sessions
   * that file hear them — explorations, passes and, through `roleSpec`, the
   * product manager. A Do reads them through `get_context`.
   */
  listEpics = JOB_PROFILE[job].family === "explore" || JOB_PROFILE[job].family === "pass",
): Promise<SessionSpec> {
  const { family, skills } = JOB_PROFILE[job];
  const product = await getProduct(productId);
  if (!product) throw new Error(`no product with id ${productId}`);
  const staleness = await commitsSinceArchPass(product);
  const handed = await credentialsForSession(sessionId);
  return {
    cwd: productCwd(product),
    name: productSessionName(product.slug, family, what ?? (await getSession(sessionId))?.ref ?? "product"),
    mcpServers: { harness: harness ?? await productMcpServer(productId, sessionId, undefined, productChannels(sessionId, sessionHooks(sessionId))), playwright: sessionPlaywright(sessionId) },
    autoAllowToolPrefixes: ["mcp__harness__"],
    holdsSitting: product.rolesOn.includes("product_manager"),
    // A hand-over's card says where no ops manager is on (AFK-566).
    opsManagerOn: product.rolesOn.includes("ops_manager"),
    // Any session may put a question to another product's role (AFK-595);
    // the spec built on this one says where else its questions go.
    ...routeHooks(sessionId, product, "attended", undefined, await rolesTakingQuestions(product)),
    skills: [...skills],
    systemPromptAppend: productPreamble({
      workspaceReady: product.workspaceReady,
      workspacePath: product.workspacePath,
      peerPrefix: productPeerPrefix(product.slug),
      builds: BUILDING_JOBS.includes(family),
      commitsSinceArchPass: staleness,
      everHadArchPass: product.repos.some((r) => r.lastArchPassCommit),
      archPassScheduled: product.rolesOn.includes("tech_lead"),
      opsManager: product.rolesOn.includes("ops_manager"),
      // Which landing routes the product's repos take (AFK-648).
      landing: landingRoutes(product.repos),
      // Nothing lands or runs on a product afk doesn't manage, and its repos are mirrors (AFK-2659).
      unmanaged: product.managed === false,
      // Read when the spec is built, as the spawn's environment is.
      ...(handed && handed.credentials.length > 0
        ? {
            credentials: {
              vars: [...new Set(handed.credentials.map((c) => c.envVar))],
              job: CREDENTIAL_JOB_LABEL[handed.job],
            },
          }
        : {}),
      whosWho: await whosWhoFor({ kind: "product", id: productId }, product.name, sessionId),
      // A parked Do on another client's todo this product edits hears its sessions (AFK-14265).
      parkedAcross: await editsAcross(productId),
      // A builder runs the product's setup in its own clone (AFK-4626).
      setup: sessionsInCells() ? await (await import("./cells/toolchains")).cellSetupOf(product) : null,
      context: await assembleProductContext(productId, { epics: listEpics }),
    }),
  };
}

/**
 * A session on a product started from a prompt: the product spec, plus the
 * paragraph that tells it what an exploration yields and the gate a design
 * passes (AFK-157).
 */
async function exploreSpec(productId: string, sessionId: string): Promise<SessionSpec> {
  const spec = await productSpec(productId, sessionId, "explore");
  return {
    ...spec,
    // What would card a user who is not in this turn is stored instead
    // (AFK-530, on every product since AFK-588), as a Do's is — a route or a
    // work review can wake an exploration with the user nowhere near it.
    ...storeHooks(sessionId, productId),
    systemPromptAppend: explorePreamble({
      productPreamble: spec.systemPromptAppend,
      self: await selfRefOf(sessionId, spec.name),
      rolesOn: spec.route?.rolesOn,
    }),
  };
}

/**
 * A codebase pass, or a UX pass (AFK-393), its twin started by hand
 * where `ux_manager` is off: the product spec as it stands, told its own ref.
 * It files todos and writes documents as an exploration does, so it cites
 * itself the same way (AFK-174).
 */
async function passSpec(
  job: "architecture" | "ux",
  productId: string,
  sessionId: string,
): Promise<SessionSpec> {
  const spec = await productSpec(productId, sessionId, job);
  return {
    ...spec,
    // A pass is an origin too (AFK-284), and owes a taken loose end's card
    // as an exploration does, so it stores the same way (AFK-530, AFK-588):
    // an Inbox card, since AFK-1905 retired staging it at the sitting.
    // On a product whose product manager is on, what it asks while the user
    // is away names its subject (AFK-1231).
    cardRefusal: spec.holdsSitting
      ? async (input) => (livePresence.userPresent(sessionId) ? null : await subjectRefusal(productId, input, sessionId))
      : undefined,
    ...storeHooks(sessionId, productId),
    systemPromptAppend: architecturePreamble({
      productPreamble: spec.systemPromptAppend,
      self: await selfRefOf(sessionId, spec.name),
      kind: PASS_NOUN[job],
      namesSubjects: spec.holdsSitting,
      subjectless: spec.holdsSitting ? subjectlessClause(await subjectlessFor(productId, sessionId)) : null,
      // As the route serves it `staging_reads` (`staging-walks` in `harness-mcp.ts`).
      walksStaging: job === "ux" && !!(await getProduct(productId).then((p) => p && isPlatformProduct(p))),
    }),
  };
}

/**
 * A standing role (AFK-335, AFK-336): the product spec as it stands, told its
 * own ref and its own accountability. Built the way a codebase pass is —
 * no design gate and no canvas — because a role is not a
 * one-off session with a beginning and an end either.
 */
async function roleSpec(
  job: RoleJob,
  productId: string,
  sessionId: string,
): Promise<SessionSpec> {
  // Built here rather than in productSpec, so the briefing names only what it serves (AFK-1110).
  const harness = await productMcpServer(productId, sessionId, undefined, productChannels(sessionId, sessionHooks(sessionId)));
  const spec = await productSpec(productId, sessionId, job, undefined, harness, job === "product_manager");
  const product = (await getProduct(productId))!;
  const served = new Set(servedTools(harness)!.map((t) => t.name));
  return {
    ...spec,
    // On a product whose product manager is on, a subject asker's question
    // to a user who is not in the turn names its subject (AFK-1231).
    cardRefusal: async (input) => await roleCardRefusal(sessionId, job, input),
    // A question marked with a kind another role on this product answers
    // goes to that role rather than to the user (AFK-595), one hop, as a
    // Do's goes to a role. Unmarked, it is never classified: a role's own
    // cards are unchanged.
    ...routeHooks(sessionId, product, job, undefined, await rolesTakingQuestions(product)),
    // Every role stores what it would card a user who is not in its turn,
    // as a pass does (AFK-535; on every product since AFK-588): a card in
    // the Inbox, the product manager's and the design roles' included since
    // AFK-1905 retired staging them at the sitting (AFK-687).
    ...storeHooks(sessionId, productId),
    systemPromptAppend: rolePreamble({
      basePreamble: spec.systemPromptAppend,
      role: ROLE_COPY[job],
      served,
      self: await selfRefOf(sessionId, spec.name),
      extra: job === "product_manager" ? await productManagerExtra(productId) : job === "ops_manager" ? await opsManagerExtra(productId, served) : undefined,
      namesSubjects: spec.holdsSitting && SUBJECT_ASKER_JOBS.includes(job),
      subjectless:
        spec.holdsSitting && SUBJECT_ASKER_JOBS.includes(job) ? subjectlessClause(await subjectlessFor(productId, sessionId)) : null,
      // What it files goes to the team's tracker on a product afk doesn't manage (AFK-2659).
      unmanaged: product.managed === false,
      reference: (await roleReference(productId, job)) ?? undefined,
    }),
  };
}

/**
 * The ops manager's own paragraphs: its sourcing clause, the people an Ops
 * policy's "the user" means on a hub, and, where its seat is served
 * `read_sweep`, the `hub` deliveries past its sweep mark (AFK-13266).
 */
export async function opsManagerExtra(productId: string, served: ReadonlySet<string>): Promise<string> {
  const sourcing = opsSourcingClause(await clickOpsFacts(productId));
  const hub = served.has("read_sweep") ? await opsHubParagraph(productId) : null;
  // afk's own product, whose Dos take steps on staging's board (AFK-13477).
  const staging = await getProduct(productId).then((p) => (p && isPlatformProduct(p) ? STAGING_STEPS_ASK_RULE : null));
  return [onHub() ? `${sourcing} ${OPS_POLICY_PEOPLE_RULE}` : sourcing, ...(staging ? [staging] : []), ...(hub ? [hub] : [])].join("\n");
}

/**
 * Why a role session may not put this card to the user, or null where it
 * may (AFK-1231). Only on a product whose product manager is on, only where
 * the user is not in this turn — a card in one they started interrupts
 * nothing — and only for a subject asker (`SUBJECT_ASKER_JOBS`): what it
 * asks is stored as a card in the Inbox, and names its subject so the card
 * is withdrawn once that moves on. Until AFK-1905 the product manager's own
 * card was refused here, to speak on the deck instead; it is stored as
 * every role's is now.
 */
export async function roleCardRefusal(sessionId: string, job: RoleJob, input: AskQuestionsInput): Promise<string | null> {
  const row = await getSession(sessionId);
  const product = row?.altitude === "product" ? await getProduct(row.attachId) : undefined;
  if (!product?.rolesOn.includes("product_manager")) return null;
  if (livePresence.userPresent(sessionId)) return null;
  if (!SUBJECT_ASKER_JOBS.includes(job)) return null;
  // Routed batches name theirs too (AFK-595): what another role sends back
  // reaches the Inbox as this asker's.
  return await subjectRefusal(product.id, input, sessionId);
}

/**
 * The product manager's own paragraphs, read off the store at session start
 * (adr/0008). Only product_manager measures against goals (AFK-373), writes
 * acceptance criteria (AFK-375) or holds a kick-off (AFK-1955) — the other
 * roles have no reason to know about any of them. The demo tier's clause
 * (AFK-470) and the cadence's cutoff (AFK-378) went with the recurring deck.
 * The clause on measuring goals in use (AFK-2880) reads the accepted Ops
 * policy's `serves:` lines; `ops` lets a caller hand it another store's.
 * Exported for the eval suite, which briefs its product manager with
 * this same call (AFK-496).
 */
export async function productManagerExtra(productId: string, ops: Pick<OpsWorld, "opsPolicyFor" | "getDoc"> = platformOpsWorld): Promise<string> {
  const [product, policy] = await Promise.all([getProduct(productId), readOpsPolicy(productId, ops).catch(() => null)]);
  const inUse = goalsInUseClause(servingPlaces(policy));
  return [
    goalsRoleClause(!!product?.ask),
    ...(inUse ? [inUse] : []),
    ACCEPTANCE_ROLE_CLAUSE,
    JOURNEY_FILER_RULE,
    PRODUCT_MANAGER_INBOX_CLAUSE,
  ].join("\n");
}

/**
 * The jobs a session on a product can be started for, and the spec each runs
 * — a table for the reason `TODO_MODES` is one. A codebase pass runs the
 * product spec and its own ref; an exploration extends it further; a role
 * runs its own paragraph in the pass's shape. The start and a revival both
 * read it, so a pass or a role that is resumed is never told it is an
 * exploration.
 */
export const PRODUCT_JOBS: Record<
  AltitudeJob,
  (productId: string, sessionId: string) => Promise<SessionSpec>
> = {
  explore: exploreSpec,
  architecture: (productId, sessionId) => passSpec("architecture", productId, sessionId),
  ux: (productId, sessionId) => passSpec("ux", productId, sessionId),
  product_manager: (productId, sessionId) => roleSpec("product_manager", productId, sessionId),
  ux_manager: (productId, sessionId) => roleSpec("ux_manager", productId, sessionId),
  tech_lead: (productId, sessionId) => roleSpec("tech_lead", productId, sessionId),
  ops_manager: (productId, sessionId) => roleSpec("ops_manager", productId, sessionId),
  security_lead: (productId, sessionId) => roleSpec("security_lead", productId, sessionId),
  delivery_lead: (productId, sessionId) => roleSpec("delivery_lead", productId, sessionId),
  architect: (productId, sessionId) => roleSpec("architect", productId, sessionId),
  verify: verifySpec,
  click_op: clickOpSpec,
  go_ahead: goAheadSpec,
  // A conversation's reader runs at its client alone (`CLIENT_JOBS`, AFK-14297).
  conversation: async () => {
    throw new Error("a conversation's reader runs at its client, never on a product");
  },
};

/** The width a click op's driver's browser opens at (the design), so a platform's page reads at two thirds of its size in the pane. */
export const DRIVER_VIEWPORT = { width: 800, height: 1000 } as const;

/**
 * What a click op's driver's spec carries of its guards (AFK-10225): its
 * browser marked to answer through the runner's redacting proxy, the mark
 * that puts afk's press judge in its hooks, and the tools it is spawned
 * without. Its spawn builds from this, and its start reads its guards from
 * it (`specShapeOf`), so the two can't drift apart.
 */
export async function driverGuarded(sessionId: string): Promise<Pick<SessionSpec, "mcpServers" | "disallowedTools" | "clickOpDriver">> {
  const { CLICK_OP_DISALLOWED } = await import("./click-op-plan");
  return {
    mcpServers: { playwright: { ...(sessionPlaywright(sessionId) as McpStdioServerConfig), env: { [REDACT_ENV]: "1" } } },
    disallowedTools: [...CLICK_OP_DISALLOWED],
    clickOpDriver: true,
  };
}

/**
 * A click op's driver (AFK-10220, the Security standard's *Click ops*), fixed
 * by afk's server at spawn from the click op as the store holds it: its
 * browser, on an isolated profile 800 px wide with its allowed origins set to
 * the click op's hosts, and its four harness tools; no built-in tool, no repo
 * and no other MCP server, and the browser tools that read a page's traffic
 * or run code in it refused. A driver whose plan no longer stands (Click ops
 * switched off since, the click op changed), or whose spec as built lacks a
 * guard a real platform needs, throws, and so never starts.
 */
async function clickOpSpec(productId: string, sessionId: string): Promise<SessionSpec> {
  const { clickOpRunOfSession } = await import("./store/bound/click-op-runs");
  const { CLICK_OP_ALLOWED } = await import("./click-op-plan");
  const { isClickOp } = await import("./click-op");
  const run = await clickOpRunOfSession(sessionId);
  const todo = run ? await getTodo(run.todoId) : null;
  if (!run || !todo || !isClickOp(todo)) throw new Error("a click op's driver starts only for a click op's run");
  const plan = await standingPlan(todo);
  const product = await getProduct(productId);
  if (!product) throw new Error(`no product with id ${productId}`);
  const harness = await productMcpServer(productId, sessionId, undefined, { hooks: sessionHooks(sessionId) });
  // An empty directory of its own: no repo is under it.
  const cwd = path.join(/*turbopackIgnore: true*/ (await import("./session-scratch")).sessionScratchDir(sessionId), "driver");
  await (await import("node:fs/promises")).mkdir(cwd, { recursive: true });
  const guarded = await driverGuarded(sessionId);
  const spec: SessionSpec = {
    cwd,
    name: productSessionName(product.slug, "driver", todo.ref),
    // Its browser answers through the runner's redacting proxy (AFK-10222): password values, the values afk hid and afk's redaction rules out of every answer,
    // with the shapes of the keys a declared platform names among those rules (AFK-11820).
    mcpServers: { harness, ...withKeyShapes(guarded.mcpServers, plan.platform) },
    disallowedTools: guarded.disallowedTools,
    onlyTools: CLICK_OP_ALLOWED,
    clickOpDriver: guarded.clickOpDriver,
    screen: { browser: { contextOptions: { viewport: { ...DRIVER_VIEWPORT } } }, network: { allowedOrigins: plan.origins } },
    autoAllowToolPrefixes: ["mcp__harness__"],
    skills: [],
    systemPromptAppend: clickOpPreamble({ ref: todo.ref, platform: plan.platform.name, signIn: plan.platform.signIn, screen: todo.clickOp.signIn.kind === "screen" }),
  };
  return checkedDriverSpec(spec, plan.platform);
}

/**
 * afk's go-ahead check (AFK-10942, part 6 of AFK-10876's plan, with the
 * Security lead's terms, Decided 19): fixed by afk's server at spawn from
 * the wake its route wrote (`routeToGoAhead`). Its harness holds the reads
 * its prompt names and its two answers (`GO_AHEAD_SURFACE`), its CLI only
 * `Read`, `Grep` and `Glob`, no other MCP server and no memory, and it works
 * over a clone of afk's remote at main that its runner makes read-only
 * before it starts. Its briefing is AFK-10941's passing prompt, with the
 * rules the batch's paths meet quoted after it, as a change Verify's are.
 * A row with no such wake throws, and so never starts.
 */
async function goAheadSpec(productId: string, sessionId: string): Promise<SessionSpec> {
  const { GO_AHEAD_CLONE_DIR, goAheadPreamble } = await import("./go-ahead-check");
  const { GO_AHEAD_BUILT_INS, GO_AHEAD_SURFACE } = await import("./job-profiles");
  const { verifyRulesBlock } = await import("./policies");
  const { policyDocsFor } = await import("./store/bound/docs");
  const { listSessionEvents } = await import("./store/bound/sessions");
  const { repoDirName } = await import("./repo-path");
  const wake = (await listSessionEvents(sessionId)).find((e) => e.type === "questions_routed")?.payload as { todo?: unknown; paths?: unknown } | undefined;
  const product = await getProduct(productId);
  if (!product || typeof wake?.todo !== "string") throw new Error("afk's go-ahead check starts only on a Do's plan go-ahead");
  const paths = Array.isArray(wake.paths) ? wake.paths.filter((p): p is string => typeof p === "string") : [];
  const harness = await productMcpServer(productId, sessionId, undefined, { hooks: sessionHooks(sessionId) });
  // Its scratch directory's own, the clone beneath it, so nothing else is under its working directory.
  const cwd = path.join(/*turbopackIgnore: true*/ (await import("./session-scratch")).sessionScratchDir(sessionId), GO_AHEAD_CLONE_DIR);
  await (await import("node:fs/promises")).mkdir(cwd, { recursive: true });
  const clone = path.join(/*turbopackIgnore: true*/ cwd, "afk");
  return {
    cwd,
    name: productSessionName(product.slug, "check", wake.todo),
    mcpServers: { harness },
    onlyTools: [...GO_AHEAD_BUILT_INS, ...[...GO_AHEAD_SURFACE].map((t) => `mcp__harness__${t}`)],
    readOnlyClone: { path: `/git/${product.slug}/${repoDirName("afk")}.git`, dir: clone },
    autoAllowToolPrefixes: ["mcp__harness__"],
    skills: [],
    systemPromptAppend: goAheadPreamble({ ref: wake.todo, clone, rules: verifyRulesBlock(await policyDocsFor(productId), "afk", paths) }),
  };
}

/**
 * A driver's browser server with the key shapes its platform declares in its
 * env, beside the redacting mark (AFK-11820), for the runner's proxy to
 * apply to every answer; as it was where the platform names none.
 */
export function withKeyShapes<T extends SessionSpec["mcpServers"]>(servers: T, platform: Pick<ClickOpPlatform, "name" | "keyShapes">): T {
  const shapes = platform.keyShapes ?? [];
  const browser = servers?.playwright as McpStdioServerConfig | undefined;
  if (!shapes.length || !browser) return servers;
  return { ...servers, playwright: { ...browser, env: { ...browser.env, [KEY_SHAPES_ENV]: keyShapesEnv(platform.name, shapes) } } } as T;
}

/**
 * Where a click op's driver goes, or a throw where no plan stands: its plan
 * refused, its platform, declared (AFK-11816) or built-in (AFK-12280),
 * changed since Approve, or a key kept on a declared platform that names no
 * shape of its keys (AFK-11820).
 */
async function standingPlan(todo: Todo & { clickOp: ClickOp }) {
  const { driverPlan } = await import("./click-op-plan");
  const { planWorldFor, approvalMoved } = await import("./click-op-declared");
  const { keepsRefusal } = await import("./click-op-platforms");
  const plan = driverPlan(todo.clickOp, null, await planWorldFor(todo.productId));
  if ("refused" in plan) throw new Error(plan.refused);
  const moved = approvalMoved(todo.clickOp, plan.platform) ?? keepsRefusal(plan.platform, todo.clickOp.keeps);
  if (moved) throw new Error(moved);
  return plan;
}

/** A driver's spec as built, or a throw where it lacks a guard its platform needs: the check reads the spec itself (criterion 7). */
export async function checkedDriverSpec(spec: SessionSpec, platform: ClickOpPlatform): Promise<SessionSpec> {
  const { guardRefusal, specShapeOf } = await import("./click-op-plan");
  const refused = guardRefusal(platform, specShapeOf(spec, REDACT_ENV));
  if (refused) throw new Error(refused);
  return spec;
}

/**
 * A Verify (AFK-1746), of whichever kind its round is (AFK-2008): the
 * product spec's facts with its kind's briefing, named by what it verifies,
 * running its kind's one skill, with a harness that holds no card, no
 * questions and no consent channels: it decides alone, and its one write is
 * `record_verify`. A Do's change (AFK-1746), a plan draft (AFK-1750) and a
 * delivered range (AFK-1749) differ only by their adapter.
 */
async function verifySpec(productId: string, sessionId: string): Promise<SessionSpec> {
  const of = await roundOfSession(sessionId);
  const harness = await productMcpServer(productId, sessionId, undefined, { hooks: sessionHooks(sessionId), inFlight: todosInFlight() });
  const adapter = of ? (VERIFY_ADAPTERS[of.kind] as VerifyKindAdapter<VerifyKind>) : null;
  const round = of?.round as RoundRecord[VerifyKind];
  const spec = await productSpec(productId, sessionId, "verify", adapter ? await adapter.nameOf(round) : "product", harness);
  const product = (await getProduct(productId))!;
  const handed = await credentialsForSession(sessionId);
  const facts = {
    workspacePath: product.workspacePath,
    name: spec.name,
    ...(handed && handed.credentials.length > 0
      ? { credentials: { vars: [...new Set(handed.credentials.map((c) => c.envVar))], job: CREDENTIAL_JOB_LABEL[handed.job] } }
      : {}),
    // Only a change's brief quotes the parts that apply (AFK-8819); a plan or range Verify works them out from the globs.
    // A Verify isn't served the wiki tools, so its context names no wiki (AFK-9816).
    context: await assembleProductContext(productId, { epics: false, counts: false, policiesQuoted: of?.kind === "change", wikis: servesWikiTools("verify") }),
    proofPlace: await proofPlaceOf(product),
    setup: sessionsInCells() ? await (await import("./cells/toolchains")).cellSetupOf(product) : null,
  };
  return {
    ...spec,
    skills: [(adapter ?? VERIFY_ADAPTERS.change).skill],
    // A Verify whose round is gone is briefed as a Do's, by no todo: it has nothing to read, and says so.
    systemPromptAppend: adapter ? await adapter.preamble(round, facts) : verifyPreamble(facts),
  };
}

/**
 * The jobs a session on a client can be started for: `explore`, the
 * portfolio surface, and `conversation`, a filed conversation's reader
 * (AFK-14297). The `PRODUCT_JOBS` idiom one altitude up.
 */
export const CLIENT_JOBS: Record<ClientJob, (clientId: string, sessionId: string) => Promise<SessionSpec>> = {
  explore: (clientId, sessionId) => clientDocsSpec(clientId, sessionId),
  conversation: (clientId, sessionId) => conversationSpec(clientId, sessionId),
};

/**
 * A filed conversation's reader (AFK-14297): fixed by afk's server at
 * spawn from the conversation whose reader the row is. Its harness holds
 * only its two tools (`CONVERSATION_SURFACE`), its CLI none of its own, no
 * other MCP server and no memory, and its briefing names the conversation.
 * A row that reads no conversation throws, and so never starts.
 */
async function conversationSpec(clientId: string, sessionId: string): Promise<SessionSpec> {
  const { conversationReadBy, getConversation } = await import("./store/bound/teams");
  const { conversationPreamble } = await import("./conversation-words");
  const { CONVERSATION_SURFACE } = await import("./job-profiles");
  const id = await conversationReadBy(sessionId);
  const conversation = id ? await getConversation(id) : null;
  const client = await getClient(clientId);
  // Its tidying mode (AFK-14298) and its filing mode (AFK-14300): a row that tidies a team, or writes a request for an Ask, reads no conversation.
  const other = !conversation && client ? await otherModeSpec(client, sessionId) : null;
  if (other) return other;
  if (!conversation || !client) throw new Error("a conversation's reader starts only on a filed conversation");
  return {
    cwd: WORKSPACE_DIR,
    name: clientSessionName(client.name, `conversation-${conversation.id.slice(0, 8)}`),
    mcpServers: { harness: await serve(sessionFactory("conversationTools")(sessionId)) },
    onlyTools: [...CONVERSATION_SURFACE].map((t) => `mcp__harness__${t}`),
    autoAllowToolPrefixes: ["mcp__harness__"],
    skills: [],
    systemPromptAppend: conversationPreamble({ client: client.name, filedBy: conversation.by?.name ?? null, at: conversation.at, how: conversation.how, teams: conversation.teams }),
  };
}

/**
 * The `conversation` job in its tidying mode (AFK-14298): fixed by afk's
 * server at spawn from the team whose tidier the row is. Its harness holds
 * its two tools and the client's two document reads (`TIDYING_SURFACE`), its
 * CLI none of its own, no other MCP server and no memory, and its briefing
 * names the team and the conversation it tidies for.
 */
async function tidyingSpec(client: { id: string; name: string }, sessionId: string, tidies: { teamId: string; for: string }): Promise<SessionSpec> {
  const { getTeam } = await import("./store/bound/teams");
  const { tidyPreamble } = await import("./conversation-words");
  const { TIDYING_SURFACE } = await import("./job-profiles");
  const team = await getTeam(tidies.teamId);
  if (!team) throw new Error("a tidy starts only on a team that is still there");
  const reads = sessionFactory("clientDocsTools")(client.id, sessionId).filter((t) => TIDYING_SURFACE.has(t.name));
  return {
    cwd: WORKSPACE_DIR,
    name: clientSessionName(client.name, `tidy-${team.id.slice(0, 8)}`),
    mcpServers: { harness: await serve([...sessionFactory("tidyingTools")(sessionId), ...reads]) },
    onlyTools: [...TIDYING_SURFACE].map((t) => `mcp__harness__${t}`),
    autoAllowToolPrefixes: ["mcp__harness__"],
    skills: [],
    systemPromptAppend: tidyPreamble({ client: client.name, team: team.name, holder: team.holder?.name ?? null, for: tidies.for }),
  };
}

/** The `conversation` job's spec in its tidying or its filing mode, where the row tidies a team or writes a request for an Ask; null where it does neither. */
async function otherModeSpec(client: { id: string; name: string }, sessionId: string): Promise<SessionSpec | null> {
  const { teamTidiedBy } = await import("./store/bound/teams");
  const tidies = await teamTidiedBy(sessionId);
  if (tidies) return await tidyingSpec(client, sessionId, tidies);
  const { filingOf } = await import("./person-state/filing");
  const filing = await filingOf(sessionId);
  return filing ? await filingSpec(client, sessionId, filing) : null;
}

/**
 * The `conversation` job in its filing mode (AFK-14300): fixed by afk's
 * server at spawn from the Ask whose writer the row is. Its harness holds its
 * one tool and the client's two document reads (`FILING_SURFACE`), its CLI
 * none of its own, no other MCP server and no memory, and its briefing names
 * the Ask, the team and the person's words.
 */
async function filingSpec(client: { id: string; name: string }, sessionId: string, filing: { askId: string; writing: { team: { name: string }; words: string } }): Promise<SessionSpec> {
  const { filingPreamble } = await import("./conversation-words");
  const { FILING_READS, FILING_SURFACE } = await import("./job-profiles");
  const { askStepsOf } = await import("./holds");
  const { personStates } = await import("./store/bound/teams");
  const ask = await getTodo(filing.askId);
  if (!ask) throw new Error("a filing starts only on an Ask that is still there");
  const by = (await personStates([ask.id])).get(ask.id)?.by.name ?? "Someone";
  // The client's two document reads, never its own file_request, which the filing mode's own replaces.
  const reads = sessionFactory("clientDocsTools")(client.id, sessionId).filter((t) => FILING_READS.has(t.name));
  return {
    cwd: WORKSPACE_DIR,
    name: clientSessionName(client.name, `filing-${ask.id.slice(0, 8)}`),
    mcpServers: { harness: await serve([...sessionFactory("filingTools")(sessionId), ...reads]) },
    onlyTools: [...FILING_SURFACE].map((t) => `mcp__harness__${t}`),
    autoAllowToolPrefixes: ["mcp__harness__"],
    skills: [],
    systemPromptAppend: filingPreamble({ client: client.name, team: filing.writing.team.name, person: by, ask: { ref: ask.ref, title: ask.title, steps: askStepsOf(ask).map((s) => s.text) }, words: filing.writing.words }),
  };
}

/** A todo's attached documents, as a preamble states them. */
async function todoAttachments(todoId: string) {
  return (await listDocsFor({ todoId })).map((d) => ({ id: d.id, title: d.title }));
}

/** A todo's designs, as its briefing names them (AFK-847). */
async function designsOf(owner: { todoId: string }) {
  return (await listDesignsFor(owner)).map((d) => ({ id: d.id, title: d.title }));
}

/** The epic a Do's todo is in, as its briefing names it (AFK-207): its ref and title alone (AFK-1315). */
export async function todoEpic(epicId: string | null): Promise<EpicSummary | undefined> {
  const epic = epicId ? await getEpic(epicId) : null;
  return epic ? { ref: epic.ref, title: epic.title } : undefined;
}

/**
 * What the session that filed a Do's todo drew (AFK-1315): its plans and
 * designs, named whether or not it can be woken — unlike `drawnOrigin`.
 */
export async function filerPlansOf(creatorSessionId: string | null): Promise<FilerPlans | undefined> {
  const record = creatorSessionId ? await getSession(creatorSessionId) : null;
  if (!record) return undefined;
  const { plans, designs } = await plansOf(record.id);
  if (plans.length + designs.length === 0) return undefined;
  return { name: (await originRef(record)) ?? record.title, plans, designs };
}

/**
 * A session on one todo — the product spec narrowed to a single piece of
 * unfinished intent.
 *
 * The cwd is deliberately the *workspace*, not any one checkout: a product
 * holds several repos and none of them is the session's home, so the honest
 * place to stand is the container that holds them all. How the session then
 * isolates its work — a worktree, a second clone, anything — is its own, and
 * the platform neither supplies it nor reads it back (TODO-141).
 *
 * The skill list narrows to do-todo: this session has one job, and offering
 * a codebase pass beside it is an invitation to drift. `afk:design`
 * sits beside it because `afk:do-todo` has a design gate of its own as of
 * AFK-120 — a light one, drawn from what the grilling already settled — and
 * a skill the allowlist omits is hidden rather than merely out-ranked, so a
 * gate whose yes leads nowhere is worse than no gate.
 */
/**
 * What a Do may see (AFK-4540): its own reach, which is its todo's product's,
 * through the tools' one decider. A session the board does not know yet, as
 * at a spawn, reaches what that product does.
 */
async function doSees(sessionId: string, productId: string): Promise<Sees> {
  return callerSees(await callerFor(sessionId, productId));
}

/**
 * A todo's need ends as its Do may see them, read before a reach that claims
 * the Do's wait, so a store error here leaves the wait where it was rather
 * than claimed with nothing to put it back. Any Do on the todo reaches what
 * the todo's product does, so no session is named; nothing is read where
 * there is nothing to cut.
 */
export async function endsForDo<T extends NeedEnd>(todo: Pick<Todo, "id" | "productId">, ends: T[]): Promise<T[]> {
  return ends.length > 0 ? needEndsFor(ends, await doSees(`do:${todo.id}`, todo.productId)) : ends;
}

/**
 * A wait as a reader may see it (AFK-4540): a todo it names on a product the
 * reader can't read — the todo waited on, the one delivering a release, a
 * Security standard amendment — is said as `HIDDEN_TODO`, or left out where
 * it is only said beside the wait.
 */
export async function waitFor(wait: TodoWait, sees: Sees): Promise<TodoWait> {
  const hidden = async (ref: string) => {
    const t = await getTodo(ref);
    return !t || !sees(t.productId);
  };
  if (wait.kind === "todo" && (await hidden(wait.todoId))) return { ...wait, ref: HIDDEN_TODO };
  if (wait.kind === "delivery" && wait.by && (await hidden(wait.by))) return { ...wait, by: undefined };
  if (wait.kind === "guardrail" && wait.amendment && (await hidden(wait.amendment.ref))) return { ...wait, amendment: undefined };
  if (wait.kind === "guardrail" && wait.draft && (await hidden(wait.draft.ref))) return { ...wait, draft: undefined };
  // A session's name leads with its product, so one on a product the reader
  // can't read, or one that can't be found, is said without it, as a loop's
  // words say it (`edgeLine`).
  if (wait.kind === "session" && !(await sessionSeen(wait.name, sees))) return { ...wait, name: HIDDEN_WRITER };
  return wait;
}

/** Whether a reader sees the product of the session a peer name (`afk/do/AFK-34`, `afk/role/AFK-4825`) names: by the todo a Do's or a Chat's ends in, else the session whose ref it ends in. */
async function sessionSeen(name: string, sees: Sees): Promise<boolean> {
  const ref = name.trim().split("/").pop()?.toUpperCase() ?? "";
  if (!ref) return false;
  const todo = sessionWaitRef(name) ? await getTodo(ref) : null;
  if (todo) return sees(todo.productId);
  const session = await getSessionByRef(ref);
  const product = session ? (await callerFor(session.id)) : null;
  return !!product && product.kind === "session" && product.productId !== null && sees(product.productId);
}

async function todoSpec(todoId: string, sessionId: string): Promise<SessionSpec> {
  const { todo, product } = await productOf(todoId);
  // The Do's own surface, narrowed to its todo, is the only one it serves.
  const harness = await productMcpServer(todo.productId, sessionId, todo.id, productChannels(sessionId, doSessionHooks(sessionId)));
  const spec = await productSpec(todo.productId, sessionId, "do", todo.ref, harness);
  return {
    ...spec,
    disallowedTools: [...(spec.disallowedTools ?? []), ...DO_DISALLOWED_TOOLS],
    // Its questions go to the session that filed the todo first (AFK-178),
    // then a role (AFK-339), and its loose ends to the product manager
    // (AFK-343): the seat, read once here, and the transports.
    ...routeHooks(sessionId, product, "do", todo, await rolesTakingQuestions(product)),
    // A drafted loose end is handed off and the Do closes (AFK-1162), off a
    // product with the product manager on, whose route already settles a
    // loose end without holding the Do (AFK-1162's finding on a client's product), so it stays as it is.
    ...(product.rolesOn.includes("product_manager")
      ? {}
      : {
          handOffDrafts: async (questions: AskQuestionSpec[]) =>
            await launchManager().handOffDrafts(sessionId, todo.id, questions),
        }),
    // A batch out with whoever it was routed to for `ROUTE_PARK_MS` is held
    // for it, and the Do parks (AFK-589).
    holdWith: async (questions: AskQuestionSpec[], holderId: string, images: QuestionImages, origin?: boolean) =>
      await heldAnswers.holdWith(sessionId, todo.id, questions, holderId, images, origin),
    parkOnHeld: async () => await heldAnswers.parkOnHeld(sessionId, todo.id),
    // What would card a user who is not in this turn is stored instead
    // (AFK-528): a stored card in the Inbox, on every product (AFK-588,
    // AFK-687). The Do parks on it and gives its slot back.
    ...storeHooks(sessionId, todo),
    parkOnSitting: async () => await answerDelivery.parkOnSitting(sessionId, todo.id),
    systemPromptAppend: todoPreamble({
      productPreamble: spec.systemPromptAppend,
      sessionName: spec.name,
      todo: { ref: todo.ref, title: todo.title, body: todo.body },
      onActivity: todo.onActivityAt !== null,
      attachments: await todoAttachments(todo.id),
      designs: await designsOf({ todoId: todo.id }),
      epic: await todoEpic(todo.epicId),
      origin: await drawnOrigin(todo.creatorSessionId),
      filerPlans: await filerPlansOf(todo.creatorSessionId),
      // Read at spawn, so a revive after the need lands hears nothing of it.
      // Each end as this Do may see it: one on a product it can't read is said, never named (AFK-4540).
      // The reach is read only where there is an end to cut, so a Do needing nothing reads no more at spawn.
      unmetNeeds: await (async () => {
        const unmet = unmetNeeds((await needsOf(todo.id)).needs);
        return unmet.length > 0 ? sayNeeds(needEndsFor(unmet, await doSees(sessionId, todo.productId))) : undefined;
      })(),
      // The same reading the route's seat is — a role switched on
      // mid-session reaches this session's next revival, not its current turn.
      onRoleProduct: product.rolesOn.length > 0,
      // Where its branch can be copied to prove on (AFK-1860), off the declaration at spawn.
      proofPlace: await proofPlaceOf(product),
      draftsOn: !product.rolesOn.includes("product_manager"),
      clickOps: await clickOpsFacts(todo.productId),
      // As the route wires it, from the same product (AFK-10942).
      goAhead: isPlatformProduct(product),
      // As `staging-reads` serves it (`stagingReadsTools`, AFK-7224).
      stagingSteps: isPlatformProduct(product),
    }),
  };
}

/**
 * The jobs a todo session can be started for, and everything that differs
 * between them: the spec it runs with, the line that starts it, and how the
 * session row is titled. What the board calls a job, and its hover words,
 * are the board's own (`TODO_MODE_BUTTONS`, `src/components/todo-modes.ts`).
 *
 * A table rather than a branch because the todo altitude is where session
 * kinds accumulated — one now, after six (AFK-154) and then two (AFK-661) —
 * and a new one should be a row here plus a skill, not an if-else threaded
 * through the manager, the routes and the board.
 *
 * A stored session of a job that is gone has no row: it is history, and
 * nothing starts or revives it (`isRetiredMode`).
 */
export const TODO_MODES: Record<
  TodoSessionMode,
  {
    /** Leads the session title, so the list says which job it was. */
    titlePrefix: string;
    spec: (todoId: string, sessionId: string) => Promise<SessionSpec>;
    /** The platform's opening line — a todo session's assignment needs no composer. */
    firstPrompt: (ref: string) => string;
  }
> = {
  do: {
    titlePrefix: "Do",
    spec: todoSpec,
    firstPrompt: doFirstPrompt,
  },
};

/**
 * The spec a session's row runs (AFK-1103): the one place a start, a revival
 * and an adoption pick it, from the altitude and the job its row records —
 * so a pass or a role that is resumed is never told it is an exploration.
 * Every spec derives its cwd from the attached record alone, which is what
 * lets a revived CLI find its transcript. A product session whose first
 * prompt is a scheduled pass's wake runs guarded (AFK-747), started or revived.
 */
export async function specFor(record: HarnessSession, firstPrompt?: string): Promise<SessionSpec> {
  switch (record.altitude) {
    case "product":
      return scheduledPassGuarded(await PRODUCT_JOBS[record.job as AltitudeJob](record.attachId, record.id), firstPrompt);
    case "client":
      return await CLIENT_JOBS[record.job === "conversation" ? "conversation" : "explore"](record.attachId, record.id);
    case "todo":
      // Only a Do comes back: a session of a job that is gone has no resume
      // handle (migration 94, AFK-661), so `revive` refuses it first.
      return await TODO_MODES.do.spec(record.attachId, record.id);
  }
}

/**
 * A session on a client — the portfolio and engagement-notes surface. The
 * doc listing is capped rather than whole: a portfolio's tree only grows, and
 * the briefing exists to say a tree is there, not to be it (TODO-106).
 */
const CLIENT_DOC_LIST_LIMIT = 20;

async function clientDocsSpec(clientId: string, sessionId: string): Promise<SessionSpec> {
  const client = await getClient(clientId);
  if (!client) throw new Error(`no client with id ${clientId}`);
  const docs = await listDocsForClient(clientId);
  const snapshot = docs.slice(0, CLIENT_DOC_LIST_LIMIT).map((d) => ({
    id: d.id,
    title: d.title,
    folder: d.folder || undefined,
  }));
  const products = (await listProductsForClient(clientId)).map((p) => ({
    id: p.id,
    name: p.name,
    status: p.status,
    // Where its product manager is on, afk hands it what this session files there (AFK-10210).
    ...(p.rolesOn.includes("product_manager") ? { productManager: true as const } : {}),
  }));
  const name = clientSessionName(client.name, (await getSession(sessionId))?.ref);
  // Its products' epics a todo could join (AFK-1317), each once: an epic
  // homed on one product may have members on another.
  const since = epicsSince();
  const briefed = new Map<string, BriefedEpic>();
  // Only those homed on its own client's products (AFK-1494), as its reach is.
  const reach = await callerFor(sessionId);
  const reads = reach.kind === "session" ? reach.read : null;
  for (const p of products.filter((p) => p.status !== "archived")) {
    for (const e of await epicsForBriefing(p.id, since)) if (!reads || reads.has(e.epic.productId)) briefed.set(e.epic.id, e);
  }
  return {
    cwd: WORKSPACE_DIR,
    name,
    mcpServers: {
      playwright: sessionPlaywright(sessionId),
      // The surfaces reach every tool's module, so `session-wire.ts` hands their docs tools in (AFK-5214).
      // Named `harness`, as every other session's are, so the way to afk's tools by command holds for it (AFK-8603).
      harness: await serve([
        ...sessionFactory("clientDocsTools")(
          clientId,
          sessionId,
          sessionHooks(sessionId),
          todosInFlight(),
          // Its card, answered live in its conversation (AFK-2019), or stored at its client (AFK-8606).
          askQuestionsHook(sessionId),
        ),
        // The client's wikis, as every session on its products reads them (AFK-9816).
        ...(await sessionFactory("wikiTools")({ clientId })),
      ]),
    },
    // `mcp__docs__` for a runner spawned before AFK-8603 and adopted since, whose CLI still names them so.
    autoAllowToolPrefixes: ["mcp__harness__", "mcp__docs__"],
    // Its questions are stored at its client where its person isn't in its turn (AFK-8606),
    // so a call through afk-tool returns at once rather than waiting on a live card.
    ...clientStoreHooks(sessionId, clientId),
    skills: [...CLIENT_JOB_PROFILE.explore.skills],
    systemPromptAppend: clientDocsPreamble({
      client: { name: client.name },
      products,
      docs: snapshot,
      totalDocs: docs.length,
      self: await selfRefOf(sessionId, name),
      whosWho: await whosWhoFor({ kind: "client", id: clientId }, client.name, sessionId),
      epics: epicsBlock([...briefed.values()], "### The client's products' epics"),
      teams: await teamsBriefing({ clientId }),
      // Its code through the gateway (AFK-9815), then its wikis through afk's tools (AFK-9816).
      sources: [...codeReadLines(client.name, await clientCodeReads(clientId, client)), wikiSourcesLine(client.name, await wikiSources(clientId))].filter(Boolean).join("\n") || null,
    }),
  };
}
