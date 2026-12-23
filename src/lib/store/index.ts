import { makeTodoHistory } from "./todo-history";
import { makeTodoFilingBackfill } from "./todo-filing-backfill";
import { openConnection, type Connection, type StoreDeps } from "./open";
import { makeGrants } from "./grants";
import { defaultRepoStat } from "./products";
import { makeIdentity } from "./identity";
import { makeClients } from "./clients";
import { makeAccounts } from "./accounts";
import { makePools } from "./pools";
import { makeAssets } from "./assets";
import { makeDesigns } from "./designs";
import { makeArtefactReviews } from "./artefact-reviews";
import { makeArtefactPublishes } from "./artefact-publishes";
import { makeDocs } from "./docs";
import { makeDocVersions } from "./doc-versions";
import { makeSessions } from "./sessions";
import { makeSettings } from "./settings";
import { makePush } from "./push";
import { makeInboxPushes } from "./inbox-pushes";
import { makePushLog } from "./push-log";
import { makeForeignCommits } from "./foreign-commits";
import { makeRouteReadings } from "./route-readings";
import { makeStallReadings } from "./stall-readings";
import { makeHeldWakes } from "./held-wakes";
import { makeRoleHolds } from "./role-holds";
import { makeHandOns } from "./hand-ons";
import { makeSweepReads } from "./sweep-reads";
import { makeFindingStamps } from "./findings";
import { makeServerReadings } from "./server-readings";
import { makeCellAgentPods } from "./cell-agent-pods";
import { makeInboxAssignments } from "./inbox-assignments";
import { makeTeams } from "./teams";
import { makeA11yChecks } from "./a11y-checks";
import { makeByEye } from "./by-eye";
import { makeBoardFlags } from "./board-flags";
import { makeBrowserFlags } from "./browser-flags";
import { makeLandingFlags } from "./landing-flags";
import { makePlaceReadings } from "./place-readings";
import { makeSoakEvents } from "./soak-events";
import { makeResoaks } from "./resoaks";
import { makeProducts } from "./products";
import { makeNeeds } from "./needs";
import { makeEpics } from "./epics";
import { makeJourneys } from "./journeys";
import { makeJourneyRuns } from "./journey-runs";
import { makeJourneyRecordings } from "./journey-recordings";
import { makeJourneyAnswers } from "./journey-answers";
import { makeStills } from "./stills";
import { makeJourneyReplays } from "./journey-replays";
import { makeJourneyReplayQueue } from "./journey-replay-queue";
import { makeRoadmap } from "./roadmap";
import { makeDefaultOwners } from "./default-owners";
import { makeDeliveryLead } from "./delivery-lead";
import { makeArchitect } from "./architect";
import { makeReviews } from "./reviews";
import { makeEpicClaims } from "./epic-claims";
import { makeSpend } from "./spend";
import { makeLimitReadings } from "./limit-readings";
import { makeUsage } from "./usage";
import { makePageWaits } from "./page-waits";
import { makeBrowserErrors } from "./browser-errors";
import { makeHistory } from "./history";
import { makeReach } from "./reach";
import { makeResourceUse } from "./resource-use";
import { makeMemory } from "./memory";
import { makeMacs } from "./macs";
import { makeCells } from "./cells";
import { makeLandings } from "./landings";
import { makeReleaseRuns } from "./release-runs";
import { makeLineSpeed } from "./line-speed";
import { makeInstalls } from "./installs";
import { makeSweepStarts } from "./sweep-starts";
import { makeSweepHolds } from "./sweep-holds";
import { makeVerifications } from "./verifications";
import { makeVerifyAsks } from "./verify-asks";
import { makeVerifyPasses } from "./verify-passes";
import { makeRangeCover } from "./range-cover";
import { makeRangeReviews } from "./range-reviews";
import { makePlanVerifications } from "./plan-verifications";
import { makeEnvironments } from "./environments";
import { makeDeliveries } from "./deliveries";
import { makeChains } from "./chains";
import { makeTools } from "./tools";
import { makeEgress } from "./egress";
import { makeClickOpPlatforms } from "./click-op-platforms";
import { makeKillSwitch } from "./kill-switch";
import { makeClickOpRuns } from "./click-op-runs";
import { makeMovedMark } from "./moved-mark";
import { makeImages } from "./images";
import { makeReleaseBuilds } from "./release-builds";
import { makeRecordReleases } from "./record-releases";
import { makeExpiries } from "./expiries";
import { makeConnections } from "./connections";
import { makeUpstream } from "./upstream";
import { makeGitHubBindings } from "./github-bindings";
import { makeVercel } from "./vercel";
import { makeSpendCeilings } from "./spend-ceilings";
import { makeAlertPoll } from "./alert-poll";
import { makeVulnerabilities } from "./vulnerabilities";
import { makeTranscriptReview } from "./transcript-review";
import { makeOpsReference } from "./ops-reference";
import { makeAwsReads } from "./aws-reads";
import { makeGatewayLog } from "./gateway-log";
import { makeMeterStretches } from "./meter-stretches";
import { makeHealthCounts } from "./health-counts";
import { makeReplicationSlots } from "./replication-slots";
import { makeCodeHealthReadings } from "./code-health-readings";
import { makeSiem } from "./siem";
import { makeRetention } from "./retention";
import { makeHomeFiles } from "./home-files";
import { makeResearch } from "./research";
import { makePeople } from "./people";
import { makeProofSessionRecords } from "./proof-session-records";
import { makeRoles } from "./roles";
import { makeAudit } from "./audit";
import { makeGuardrailHolds } from "./guardrail-holds";
import { makeDeliveryVerdicts } from "./delivery-verdicts";
import { makeDoMessages } from "./do-messages";
import { makePeerMessages } from "./peer-messages";
import { makeHeldMessages } from "./held-messages";
import { makeLeases } from "./leases";
import { makeMeasures } from "./measures";
import { makeDecks } from "./decks";
import { makeOps } from "./ops";
import { makeCredentials } from "./credentials";
import { makeAmendments } from "./amendments";
import { makeRelationships } from "./relationships";
import { makeConsultations } from "./consultations";
import { makeProposals } from "./proposals";
import { makePlaceNexts } from "./place-next";
import { makeDeferredQuestions } from "./deferred-questions";

/**
 * The store at `where`: every read and write the platform does, as flat
 * methods, over a connection of its own. Tests and scripts open one this
 * way; the platform builds its surface over a connection it keeps (`store/bound/connection.ts`).
 */
export function openStore(where: string, deps: StoreDeps = {}) {
  return storeOver(openConnection(where, deps), deps);
}

/**
 * The store's surface over `connection`: closures over its statements, and
 * no I/O of its own, so building another over the same connection is cheap
 * and opens nothing. Only `repoStat` of `deps` is read here; the rest went
 * to `openConnection`.
 */
export function storeOver(connection: Connection, deps: Pick<StoreDeps, "repoStat"> = {}) {
  const { db, closedRates } = connection;
  const repoStat = deps.repoStat ?? defaultRepoStat;
  const identity = makeIdentity(db);
  const clients = makeClients(db, identity);
  const accounts = makeAccounts(db);
  const pools = makePools(db);
  const sessions = makeSessions(db, identity);
  const settings = makeSettings(db);
  const push = makePush(db);
  const inboxPushes = makeInboxPushes(db);
  const inboxAssignments = makeInboxAssignments(db);
  const teams = makeTeams(db);
  const pushLog = makePushLog(db);
  const foreignCommits = makeForeignCommits(db);
  const routeReadings = makeRouteReadings(db);
  const stallReadings = makeStallReadings(db);
  const heldWakes = makeHeldWakes(db);
  const roleHolds = makeRoleHolds(db);
  const handOns = makeHandOns(db);
  const sweepReads = makeSweepReads(db);
  const findingStamps = makeFindingStamps(db);
  const serverReadings = makeServerReadings(db);
  const cellAgentPods = makeCellAgentPods(db);
  const a11yChecks = makeA11yChecks(db);
  const byEye = makeByEye(db);
  const boardFlags = makeBoardFlags(db);
  const browserFlags = makeBrowserFlags(db);
  const landingFlags = makeLandingFlags(db);
  const placeReadings = makePlaceReadings(db);
  const soakEvents = makeSoakEvents(db);
  const resoaks = makeResoaks(db);
  const products = makeProducts(db, identity, repoStat);
  const docs = makeDocs(db, identity, clients, products);
  const docVersions = makeDocVersions(db);
  const assets = makeAssets(db, identity);
  const designs = makeDesigns(db, identity);
  const artefactReviews = makeArtefactReviews(db);
  const artefactPublishes = makeArtefactPublishes(db);
  const needs = makeNeeds(db, products);
  const todoHistory = makeTodoHistory(db);
  const todoFilingBackfill = makeTodoFilingBackfill(db);
  const epics = makeEpics(db, identity, products, needs);
  const journeys = makeJourneys(db, identity, products);
  const journeyRuns = makeJourneyRuns(db);
  const journeyRecordings = makeJourneyRecordings(db);
  const journeyAnswers = makeJourneyAnswers(db);
  const stills = makeStills(db);
  const journeyReplays = makeJourneyReplays(db);
  const journeyReplayQueue = makeJourneyReplayQueue(db);
  const roadmap = makeRoadmap(db);
  const defaultOwners = makeDefaultOwners(db);
  const deliveryLead = makeDeliveryLead(db);
  const architect = makeArchitect(db);
  const reviews = makeReviews(db, sessions);
  const epicClaims = makeEpicClaims(db);
  const spend = makeSpend(db, closedRates);
  const limitReadings = makeLimitReadings(db, spend, accounts, closedRates);
  const expiries = makeExpiries(db);
  const connections = makeConnections(db);
  const upstream = makeUpstream(db);
  const githubBindings = makeGitHubBindings(db);
  const vercel = makeVercel(db);
  const spendCeilings = makeSpendCeilings(db);
  const alertPoll = makeAlertPoll(db);
  const vulnerabilities = makeVulnerabilities(db);
  const transcriptReview = makeTranscriptReview(db);
  const opsReference = makeOpsReference(db);
  const awsReads = makeAwsReads(db);
  const gatewayLog = makeGatewayLog(db);
  const meterStretches = makeMeterStretches(db);
  const healthCounts = makeHealthCounts(db);
  const replicationSlots = makeReplicationSlots(db);
  const codeHealthReadings = makeCodeHealthReadings(db);
  const siem = makeSiem(db);
  const retention = makeRetention(db);
  const homeFiles = makeHomeFiles(db, retention);
  const research = makeResearch(db);
  const people = makePeople(db);
  const proofSessionRecords = makeProofSessionRecords(db);
  const roles = makeRoles(db);
  const audit = makeAudit(db);
  const guardrailHolds = makeGuardrailHolds(db);
  const deliveryVerdicts = makeDeliveryVerdicts(db);
  const doMessages = makeDoMessages(db);
  const peerMessages = makePeerMessages(db);
  const heldMessages = makeHeldMessages(db);
  const leases = makeLeases(db);
  const measures = makeMeasures(db);
  const decks = makeDecks(db);
  const credentials = makeCredentials(db, sessions);
  const ops = makeOps(db);
  const relationships = makeRelationships(db);
  const consultations = makeConsultations(db);
  const amendments = makeAmendments(db, relationships);
  const proposals = makeProposals(db);
  const placeNexts = makePlaceNexts(db);
  const deferredQuestions = makeDeferredQuestions(db);
  const usage = makeUsage(db);
  const pageWaits = makePageWaits(db);
  const browserErrors = makeBrowserErrors(db);
  const history = makeHistory(db);
  const reach = makeReach(db);
  const memory = makeMemory(db);
  const macs = makeMacs(db);
  const cells = makeCells(db);
  const landings = makeLandings(db);
  const releaseRuns = makeReleaseRuns(db);
  const lineSpeed = makeLineSpeed(db);
  const installs = makeInstalls(db);
  const sweepStarts = makeSweepStarts(db);
  const sweepHolds = makeSweepHolds(db);
  const verifications = makeVerifications(db);
  const verifyAsks = makeVerifyAsks(db);
  const rangeReviews = makeRangeReviews(db);
  const verifyPasses = makeVerifyPasses(db);
  const rangeCover = makeRangeCover(db);
  const planVerifications = makePlanVerifications(db);
  const environments = makeEnvironments(db);
  const deliveries = makeDeliveries(db);
  const chains = makeChains(db);
  const tools = makeTools(db);
  const egress = makeEgress(db);
  const clickOpPlatforms = makeClickOpPlatforms(db);
  const killSwitch = makeKillSwitch(db);
  const clickOpRuns = makeClickOpRuns(db);
  const movedMark = makeMovedMark(db);
  const images = makeImages(db);
  const releaseBuilds = makeReleaseBuilds(db);
  const recordReleases = makeRecordReleases(db);
  const resourceUse = makeResourceUse(db);
  const grants = makeGrants(db);
  return {
    allocateRef: identity.allocateRef,
    knownTodoPrefixes: identity.knownTodoPrefixes,
    nextRefNumber: identity.nextRefNumber,
    uuidFor: identity.uuidFor,
    ...clients,
    ...accounts,
    ...pools,
    ...sessions,
    ...settings,
    ...push,
    ...inboxPushes,
    ...inboxAssignments,
    ...teams,
    ...pushLog,
    ...foreignCommits,
    ...routeReadings,
    ...stallReadings,
    ...heldWakes,
    ...roleHolds,
    ...handOns,
    ...sweepReads,
    ...findingStamps,
    ...serverReadings,
    ...cellAgentPods,
    ...a11yChecks,
    ...byEye,
    ...boardFlags,
    ...browserFlags,
    ...landingFlags,
    ...placeReadings,
    ...soakEvents,
    ...resoaks,
    ...products,
    ...todoHistory,
    ...todoFilingBackfill,
    ...docs,
    ...docVersions,
    ...assets,
    ...designs,
    ...artefactReviews,
    ...artefactPublishes,
    ...needs,
    ...epics,
    ...journeys,
    ...journeyRuns,
    ...journeyRecordings,
    ...journeyAnswers,
    ...stills,
    ...journeyReplays,
    ...journeyReplayQueue,
    ...roadmap,
    ...defaultOwners,
    ...deliveryLead,
    ...architect,
    ...reviews,
    ...epicClaims,
    ...spend,
    ...limitReadings,
    ...expiries,
    ...connections,
    ...upstream,
    ...githubBindings,
    ...vercel,
    ...spendCeilings,
    ...alertPoll,
    ...vulnerabilities,
    ...transcriptReview,
    ...opsReference,
    ...awsReads,
    ...gatewayLog,
    ...meterStretches,
    ...healthCounts,
    ...replicationSlots,
    ...codeHealthReadings,
    ...siem,
    ...retention,
    ...homeFiles,
    ...research,
    ...people,
    ...proofSessionRecords,
    ...roles,
    ...audit,
    ...killSwitch,
    ...clickOpRuns,
    ...movedMark,
    ...guardrailHolds,
    ...deliveryVerdicts,
    ...doMessages,
    ...peerMessages,
    ...heldMessages,
    ...leases,
    ...measures,
    ...decks,
    ...credentials,
    ...ops,
    ...amendments,
    ...relationships,
    ...consultations,
    ...proposals,
    ...placeNexts,
    ...deferredQuestions,
    ...usage,
    ...pageWaits,
    ...browserErrors,
    ...history,
    ...reach,
    ...memory,
    ...macs,
    ...cells,
    ...landings,
    ...releaseRuns,
    ...lineSpeed,
    ...installs,
    ...sweepStarts,
    ...sweepHolds,
    ...verifications,
    ...verifyAsks,
    ...rangeReviews,
    ...verifyPasses,
    ...rangeCover,
    ...planVerifications,
    ...environments,
    ...deliveries,
    ...chains,
    ...tools,
    ...egress,
    ...clickOpPlatforms,
    ...images,
    ...releaseBuilds,
    ...recordReleases,
    ...resourceUse,
    ...grants,
  };
}

export type Store = ReturnType<typeof storeOver>;

export { LISTEN_RETRY_MS, openConnection } from "./open";
export type { Connection, StoreDeps } from "./open";

export { PERSONAL_CLIENT_ID } from "./clients";
export { normalizeFolder } from "./docs";
export type { DocOwner } from "./docs";
export type { NeedsOf } from "./needs";
export type { CredentialOwner, SessionCredentials } from "./credentials";
export type {
  OpsNeedsYou,
  DeliveryProposal,
  OpsWake,
  OpsWakeKind,
  PolicyAcceptance,
  ProductionActionRun,
  Rehearsal,
  RehearsalOutcome,
} from "./ops";
export type { BriefedEpic, EpicWithMembers } from "./epics";
export type { MemoryFile, MemoryOwner } from "./memory";
export type {
  ClassifierCall,
  ClassifierCost,
  ModelUsageBlob,
  SpendCut,
  SpendEntry,
  SpendKind,
  SpendQuery,
  SpendRollup,
  SpendRow,
  SpendSource,
  SpendTokens,
  TurnSpend,
} from "./spend";
export {
  backfillSpend,
  carriesCounter,
  classifierLabel,
  readClassifierLabel,
  startsNewProcess,
  tokenDelta,
} from "./spend";
export type {
  AccountGaugeStatus,
  LimitGaugeStatus,
  LimitGaugeWindow,
  LimitReading,
  LimitReadingEntry,
  LimitWindowKind,
  LimitWindowSummary,
  SharedLedger,
  SharedRollup,
} from "./limit-readings";
export { backfillLimitReadings } from "./limit-readings";
export type { ExpiryEntry, ExpiryRow } from "./expiries";
export type { ConnectionRow, ConnectionWrite } from "./connections";
export type { WikiPageRow } from "./upstream";
export type { GitHubBindingRow } from "./github-bindings";
export type { VercelInstallationRow, VercelProject, VercelStateRow } from "./vercel";
export type { SpendCeilingRow } from "./spend-ceilings";
export type {
  AlertGroupState,
  AlertGroupStateRow,
  AlertReading,
  AlertSourceEntry,
  AlertSourceKind,
  AlertSourceRow,
} from "./alert-poll";
