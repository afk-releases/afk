import { NO_TOOLCHAIN_ENV, toolchainEnvOf } from "../toolchain-env";
import { afkOrigin } from "../afk-url";
import { sessionGitEnv } from "../commit-identity";
import { getCell } from "../store/bound/cells";
import { getProduct } from "../store/bound/products";
import { sessionPreemptions } from "../store/bound/sessions";
import type { Account } from "../domain/clients";
import type { Product } from "../domain/products";
import { type CellSized, type CellStart } from "../domain/sessions";
import { isScriptedProvider } from "../domain/clients";
import { prepareRunner, type RunnerLink, type RunnerParams } from "../runner-link";
import { BOOT_LIFE_MS, POD_HELLO_WAIT_MS, POD_SERVER, type RunnerBoot } from "../runner-protocol";
import { gatewayProductOf, writeGatewayCredentials } from "../gateway/orders";
import { mintGatewayToken, SESSION_PLAN } from "../gateway/token";
import { takesAccountSlots, takesBedrockSlots, takesKiroSignIn, takesKiroSlots, takesRolesAnywhere, takesRuleKeys } from "./gateway-config";
import { readsGitHub } from "../gateway/written";
import { askCell, awaitGatewayRoute, GATEWAY_WAIT_MS } from "./ask";
import { NoWaitStood } from "../first-turn";
import { durationWords, startAsked, startDropped, startFailed, startHelloed, watchFirstTurn } from "./start-watch";
import { kiroStubbed } from "../kiro-stub";
import { issueBootTicket, keepBootTicket, kiroEngineOf, onTicketRetraded, POD, podBoot, podLaunch, scriptedScripts, type BootHold, type PodGateway } from "./pod-boot";
import { isLostTask, LostTaskError } from "../dial-out/mailbox";
import type { CellPodEnd, SessionArgs, SessionSize, SidecarArgs } from "./types";
import { moveReason } from "./moves";
import { BootTrail } from "./boot-trail";
import { agentOutageOf } from "./agent-restarts";
import { SIDECAR_MILLIS, cellBuilderImage, cellToolchain, sidecarsFor, toolchainBuild, type CellToolchain } from "./toolchains";
import { log } from "../log";
import { type Placement, type PodWaitTell, booting, cellGateway, onBootLoss, reportedHere, startedAt, state, unbound, warmHeld } from "./session-state";
import { doesDoWork, forStart, placementOf, podResources, warmSizeIn } from "./session-sizes";
import { ADMIT_WAIT_MS, AdmitTimedOut, StartEnded, admit, cellReported, released, startEnded } from "./session-room";
import { cellImages } from "./session-warm";
import { carriedInstructions, repoInstructions, withRepoInstructions } from "../repo-instructions";
import { runsClaudeCode } from "../domain/clients";

/**
 * Sessions in cells: dispatch (AFK-5965, out of `sessions.ts`): a start
 * handed to its cell's agent, its boot ticket, the pod's refusals and waits,
 * the hello from its runner, and its product's toolchain and sidecars.
 */

// ---------------------------------------------------------------------------
// Dispatch.

/** How long a Sandbox has to boot its runner: {@link POD_HELLO_WAIT_MS}, which its ticket's life is worked out from. */
const HELLO_WAIT_MS = POD_HELLO_WAIT_MS;

/**
 * How long a start waits for room in all (AFK-5797): admission's own wait.
 * Its hello's wait stops while its cell reports its pod waiting for room,
 * up to this, and its boot ticket is kept no longer than this from its issue.
 */
const ROOM_WAIT_MS = ADMIT_WAIT_MS;

/**
 * How many times a start asks its cell again for a pod its agent's restart
 * lost (AFK-4382), and, counted apart, for a pod that ended before its
 * runner said hello (AFK-9367).
 */
export const ASKED_AGAIN = 2;

/** How far a cell's clock may run behind the hub's when its pod refusal is read against a start (AFK-4374). */
export const REFUSAL_SKEW_MS = 30_000;

export interface CellDispatch extends Omit<RunnerParams, "env"> {
  account: Account;
  credentials: Record<string, string>;
  /** The variables of `credentials` its spawn handed from its client's own rows (AFK-12674). */
  clientHanded?: string[];
  /** Paths the boot is relocated from: the session's cwd, its memory folder, afk's plugin. */
  cwd: string;
  memoryDir: string | null;
  plugin: string;
  repoRoot: string;
  /** A line for the session's transcript, while it waits. */
  note?: (line: string) => void | Promise<void>;
  /** What its cell is asked to give it, where it places by Kubernetes (AFK-2625). */
  sized?: (asked: CellSized) => void | Promise<void>;
  /** Whether a person waits on this start (AFK-4344): only then may it claim a warm pod. */
  person?: boolean;
  /** How its pod came up, warm or cold, once its cell has applied it (AFK-4344). */
  started?: (how: CellStart) => void | Promise<void>;
  /** Aborted once its session ends (AFK-7395): the start ends with it, wherever it waits. */
  ended?: AbortSignal;
  /** Which repos' own instructions its start carried (AFK-9193), each file's commit, size and cut, for its record. */
  carried?: (files: ReturnType<typeof carriedInstructions>) => void | Promise<void>;
}

/**
 * A Claude Code session's options with each repo's own instructions after its
 * briefing (AFK-9193), where its system prompt is a string or the preset's
 * append; the same options where there are none.
 */
export function claudeWithInstructions<O extends Pick<CellDispatch["options"], "systemPrompt">>(options: O, instructions: Parameters<typeof withRepoInstructions>[1]): O {
  const prompt = options.systemPrompt;
  if (instructions.length === 0) return options;
  if (typeof prompt === "string") return { ...options, systemPrompt: withRepoInstructions(prompt, instructions) };
  if (prompt && !Array.isArray(prompt) && prompt.type === "preset") return { ...options, systemPrompt: { ...prompt, append: withRepoInstructions(prompt.append ?? "", instructions) } };
  return options;
}

/**
 * What a session's cell is asked to give it (AFK-2625): a warm pod's own
 * size where it claimed one, else its placement's, moved or learned.
 */
export function sizedOf(p: Placement, start: "warm" | "cold", product: string | null): CellSized {
  const warm = start === "warm" && p.warm ? warmSizeIn(p.cellId, p.warm) : null;
  const size = warm ?? p.size;
  return {
    memoryBytes: size.memoryBytes,
    learnedBytes: learnedBytesOf(p, warm),
    cpuMillis: size.cpuRequestMillis,
    memoryLimitBytes: warm ? Math.max(warm.memoryBytes, warm.memoryLimitBytes ?? 0) : (p.size.memoryLimitBytes ?? null),
    lives: p.learned?.lives ?? 0,
    learned: !warm && (p.learned?.learned ?? false),
    warm: warm !== null,
    moved: !warm && (p.moved ?? false),
    // The job whose lives it reads: a Do's, for a codebase pass (AFK-4571).
    job: p.codebasePass ? "do" : p.job,
    product,
  };
}

/** What gave a start its memory before any clamp (AFK-10860): what it would have asked, or the warm pod's size. */
function learnedBytesOf(p: Placement, warm: SessionSize | null): number {
  if (warm) return warm.memoryBytes;
  return p.clampedFrom ?? p.size.memoryBytes;
}

/**
 * When a gateway token is issued (AFK-4197): now, but never in `at`'s second,
 * so its issue second is past any revocation stamped from a verdict read
 * before `at`. The gateway reads a token's issue second only against a
 * revocation, so one a second ahead of the clock works at once.
 */
export function issuedAfter(at: number, now = Date.now()): number {
  return Math.max(now, (Math.floor(at / 1000) + 1) * 1000);
}

/** The Sandbox's name: the session's, since a pod's hostname is it. */
export function sandboxName(sessionId: string): string {
  return `s-${sessionId.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40)}`;
}

/**
 * Whether a pod refusal is a cell's own admission webhook going unanswered
 * (AFK-4382): its agent serves it, so the refusal means the agent was being
 * restarted, not that the pod may not run.
 */
export function agentWebhookDown(why: string): boolean {
  return agentWebhookOf(why) !== null;
}

/** The name of the cell's own webhook a pod refusal names (AFK-5206), or null where it names none. */
function agentWebhookOf(why: string): string | null {
  return /failed calling webhook "([^"]+\.cells\.afk\.dev-squad\.com)"/.exec(why)?.[1] ?? null;
}

/**
 * Whether a refusal by `webhook` in its cell, dated `at`, is a loss this
 * start hasn't read yet, in an outage `agentOutageOf` dates (AFK-12358),
 * kept in `lost` where it is.
 */
function lostAgain(lost: Map<string, Set<string | null>>, webhook: string, cellId: string, at: number | null): boolean {
  const outage = agentOutageOf(cellId, at ?? Date.now());
  const read = lost.get(webhook) ?? new Set<string | null>();
  if (read.has(outage)) return false;
  lost.set(webhook, read.add(outage));
  return true;
}

/**
 * A booting session's wait for its cell to say its pod was refused (AFK-4374):
 * `failed` rejects at the report that says so, naming why (a quota's
 * `exceeded quota: …`), and counts a failed start of the cell's. A refusal
 * from before this wait began is a past start's of the same Sandbox, resumed
 * now, and is passed over. `done` ends the wait.
 *
 * `lost` holds the cell's own webhooks whose refusals this start has already
 * read as lost to its agent's restart (AFK-5206), each with the outages of
 * the agent's it was read in (`agentOutageOf`, AFK-12358). The refusal's
 * event stays on the Sandbox, its time moved by each retry of the Sandbox's
 * controller, so a fresh wait after an ask again would read the same
 * refusal again and spend the start's asks within seconds. A refusal by one
 * of them in an outage already read is passed over: the controller's next
 * retry makes its pod, and a cell whose agent never comes back still fails
 * at the hello's wait. One dated in a later outage, after an agent came
 * back and went again, is lost again. With no agent heard, every refusal by
 * one of them falls in the same outage, so it is passed over.
 */
export function podRefusal(
  sessionId: string,
  cellId: string,
  cellName: string,
  now = Date.now(),
  lost: Map<string, Set<string | null>> = new Map(),
): { failed: Promise<never>; refused: () => boolean; disk: () => boolean; done: () => void } {
  const from = now - REFUSAL_SKEW_MS;
  let refused = false;
  let ofDisk = false;
  const told = (why: string, at: number | null, of: "pod" | "disk" | "stuck") => {
    if (at !== null && at < from) return;
    const disk = of === "disk";
    const webhook = of === "pod" ? agentWebhookOf(why) : null;
    if (webhook !== null && !lostAgain(lost, webhook, cellId, at)) return;
    state.refusals!.delete(sessionId);
    // Its own cell's webhook not answering, its agent being restarted (AFK-4382): lost, and asked again.
    if (webhook !== null) {
      return reject(new LostTaskError(`the cell's agent in ${cellName} was restarting and couldn't admit its pod: ${why}`));
    }
    refused = true;
    ofDisk = disk;
    startFailed(cellId, cellName, sessionId, disk ? "disk" : "pod", why);
    // Its disk refused by the cloud (AFK-5153): a quota's 413 most often, which no wait for its hello would outlast.
    // Its pod stuck on an image or a crash loop (AFK-9570): no wait for its hello would outlast it either.
    reject(new Error(disk ? `its disk in ${cellName} was refused: ${why}` : of === "stuck" ? `its pod in ${cellName} can't come up: ${why}` : `its pod in ${cellName} was refused: ${why}`));
  };
  let reject!: (e: Error) => void;
  const failed = new Promise<never>((_, r) => (reject = r));
  failed.catch(() => {});
  state.refusals!.set(sessionId, told);
  return {
    failed,
    refused: () => refused,
    disk: () => ofDisk,
    done: () => {
      if (state.refusals!.get(sessionId) === told) state.refusals!.delete(sessionId);
    },
  };
}

/**
 * The job whose route a session's start waits on. A click op's driver meets
 * its own variant, keyed by its session (AFK-12604), so a certificate its
 * hosts bring, such as a full copy's stand-in host, holds its browser's first
 * page too; every other job waits on its own.
 */
function routeJob(job: string, sessionId: string): string {
  return job === "click_op" ? `${SESSION_PLAN}${sessionId}` : job;
}

/**
 * Run a session in the cell that serves its client: admitted by the cell's
 * budget, its Sandbox applied by the cell's agent, and its runner's link
 * returned once the runner has said hello.
 */
export async function dispatchToCell(d: CellDispatch): Promise<RunnerLink> {
  const startedAt = Date.now();
  state.failed!.delete(d.sessionId);
  const person = d.person ?? false;
  // Placed again once its cell first reports to this process (AFK-9050),
  // which a new leader's first ticks start before: the report is what gives
  // it its learned size, its node's limit and its do-back tier.
  let placed = await placementOf(d.sessionId);
  const until = startedAt + ADMIT_WAIT_MS;
  if (!state.reports.has(placed.cellId)) {
    try {
      await cellReported(placed.cellId, placed.cellName, d.note, until, d.ended);
    } catch (e) {
      if (e instanceof AdmitTimedOut) startFailed(placed.cellId, placed.cellName, d.sessionId, "admission");
      else startDropped(d.sessionId);
      throw e;
    }
    placed = await placementOf(d.sessionId);
  }
  const p = forStart(placed, person);
  const images = cellImages();
  // Its product's toolchain as its cell built it (AFK-1070): a Do waits for a
  // build of main's inputs, before it holds any of the cell's budget.
  const product = p.productId ? await getProduct(p.productId) : null;
  const toolchain = product ? await productToolchain(product, p, d.note) : null;
  // Each waiting line once a start, whether afk's queue or the pod says it (AFK-2627).
  const said = new Set<string>();
  const note = async (line: string) => {
    if (said.has(line)) return;
    said.add(line);
    await d.note?.(line);
  };
  let start: "warm" | "cold";
  // Its session's End, raced by every wait below that holds room in its cell (AFK-7395).
  const ended = startEnded(d.ended);
  try {
    start = await admit(p, note, Math.max(0, until - Date.now()), d.ended);
  } catch (e) {
    if (e instanceof AdmitTimedOut) startFailed(p.cellId, p.cellName, d.sessionId, "admission");
    else startDropped(d.sessionId);
    throw e;
  }
  const admittedAt = Date.now();
  // A conversation its warm pool turned away after a claim that bound nothing (AFK-3956).
  if (start === "cold" && p.warm && warmHeld(p)) await note(`its warm pool in ${p.cellName} is held after a claim that didn't bind, so it starts cold`);
  if (p.learned) await d.sized?.(sizedOf(p, start, product?.name ?? null));
  // Set by each launch, which a cold start after an unbound claim repeats (AFK-3956).
  let link = null as RunnerLink | null;
  // Its gateway route's wait, beside its pod's start (AFK-4498): the runner's
  // trade of its ticket is held until it ends. Stopped if the start fails.
  let routed: Promise<number> | null = null;
  const unrouted = new AbortController();
  // When its pod was first asked for, and when its runner first tried its ticket.
  let askedAt: number | null = null;
  let triedAt: number | null = null;
  // Its last ask's trail to its hello (AFK-13385), each ask's ticket telling its own.
  let trail: BootTrail | null = null;
  // When its cell last answered its pod's ask: a pod end before it is the earlier pod's (AFK-9367).
  let answeredAt: number | null = null;
  let refusal = null as ReturnType<typeof podRefusal> | null;
  try {
    // Its cell's egress gateway (AFK-1000): the credentials it injects written
    // for it, and the session's own token, in place of them in the pod.
    let gateway: (PodGateway & { placeholders: Map<string, string> }) | null = null;
    if (cellGateway(p.cellId)) {
      const cell = await getCell(p.cellId);
      const written = await writeGatewayCredentials({
        clientId: p.clientId,
        productId: p.productId,
        productSlug: p.productSlug,
        job: p.job,
        account: d.account,
        credentials: d.credentials,
        clientHanded: d.clientHanded,
        // A gateway that routes by account (AFK-2758) takes the account's own slot, which the token names.
        byAccount: takesAccountSlots(cell),
        bedrockByAccount: takesBedrockSlots(cell),
        rolesAnywhere: takesRolesAnywhere(cell),
        kiro: takesKiroSlots(cell),
        kiroSignIn: takesKiroSignIn(cell),
      });
      // A binding its credential lacks the field for (AFK-4544), or can't be read for (AFK-12132), is skipped, and said.
      for (const m of written.skipped) await d.note?.(`${m.message}, so the gateway injects nothing for it`);
      const since = Date.now();
      const product = gatewayProductOf(p.clientId, p.productId);
      // Issued in a second after its admission (AFK-4197), so no revocation
      // from a verdict read before it, its earlier pod's, covers it.
      const token = mintGatewayToken(
        {
          session: d.sessionId,
          client: p.clientId,
          product,
          job: p.job,
          ...(written.byAccount ? { account: d.account.id } : {}),
        },
        issuedAfter(admittedAt),
      );
      // A client reading its GitHub through the gateway (AFK-9815) gives `gh` a stand-in, where the gateway takes keys by rule.
      const githubRead = takesRuleKeys(cell) && (await readsGitHub(p.clientId));
      gateway = { token, route: written.route, placeholders: written.placeholders, ...(githubRead ? { githubRead } : {}) };
      // Its pod is asked for at once, and its runner's boot is held until
      // every replica carries its route (AFK-2972, AFK-4498): its services,
      // and whatever the session installs, reach out through the gateway from
      // their first request.
      routed = awaitGatewayRoute(p.cellId, p.cellName, { client: p.clientId, product, job: routeJob(p.job, d.sessionId), account: written.byAccount ? d.account.id : null }, since, d.note, GATEWAY_WAIT_MS, unrouted.signal).catch(
        () => 0,
      );
    }
    // Its pod refused, by the quota most often (AFK-4374): the start fails at
    // the poll that says so, rather than at the hello's wait, and its room goes.
    // The cell's own webhooks whose refusals this start read as lost, which its fresh waits pass over (AFK-5206), and its losses on one bound (AFK-12358).
    const lostTo = new Map<string, Set<string | null>>(), losses = { n: 0 };
    let refused = (refusal = podRefusal(d.sessionId, p.cellId, p.cellName, Date.now(), lostTo));
    // Its time waiting for room, across its asks again (AFK-5797), so an ask again gets no fresh room wait.
    const room = new RoomClock();
    // A fresh wait for each ask again, since a refusal lost to the agent's restart ends the last (AFK-4382).
    const rewait = () => {
      refused.done();
      refused = refusal = podRefusal(d.sessionId, p.cellId, p.cellName, Date.now(), lostTo);
    };
    // Its pod asked of its cell, warm or cold: its ticket carries that start's boot.
    const launch = async (start: "warm" | "cold") => {
      // Ended before its pod was asked for (AFK-7395): none is.
      if (d.ended?.aborted) throw new StartEnded("its session ended before its pod was asked for");
      // A warm pod already runs the cell's default toolchain (AFK-966).
      const own = start === "warm" ? null : toolchain;
      const pod = own ? podToolchain(own, p) : null;
      if (pod?.refused) await d.note?.(`its services don't run beside it: ${pod.refused}`);
      const { env, settings } = await podLaunch(d.account, d.sessionId, d.credentials, own?.path ?? images.toolchain.path, gateway, await sessionGitEnv(d.sessionId), own ? POD.mise : undefined);
      const given = typeof d.options.settings === "object" && d.options.settings ? d.options.settings : {};
      const scripted = isScriptedProvider(d.account.provider);
      const engine = kiroEngineOf(d.account, kiroStubbed());
      // Each repo's own instructions, which neither engine finds in a clone
      // outside its cwd: a Kiro engine's steering (AFK-9118), and a Claude
      // Code session's system prompt after its briefing (AFK-9193).
      const instructions = product ? await repoInstructions(product.repos) : [];
      if (engine) engine.instructions = instructions;
      const prompted = !engine && runsClaudeCode(d.account.provider) ? claudeWithInstructions(d.options, instructions) : d.options;
      const options = Object.keys(settings).length > 0 ? { ...prompted, settings: { ...given, ...settings } } : prompted;
      if (instructions.length > 0) await d.carried?.(carriedInstructions(instructions));
      const prepared = await prepareRunner({ sessionId: d.sessionId, prompt: d.prompt, options, env, unhanded: d.unhanded, readOnlyClone: d.readOnlyClone }, POD_SERVER);
      link = prepared.link;
      // Its workspace starts with no repo checked out (AFK-4626): the session
      // clones what it needs, so nothing slow runs between its hello and its
      // CLI. `repos` goes empty, so a runner from before it, on a warm pod or
      // an older image, still makes the workspace its CLI starts in.
      const boot: RunnerBoot = {
        ...(await podBoot(
          prepared.boot,
          { cwd: d.cwd, memoryDir: d.memoryDir, plugin: d.plugin, repoRoot: d.repoRoot, origin: afkOrigin() ?? null, scripted, scripts: scripted || engine?.scripted ? await scriptedScripts() : null, engine },
          gateway ? { token: gateway.token, placeholders: gateway.placeholders, routed: gateway.route !== null } : null,
        )),
        repos: [],
        // The toolchain's own env beneath afk's (AFK-5869); a warm pod's default toolchain has only its image's.
        toolchainEnv: own ? toolchainEnvOf(own.spec) : NO_TOOLCHAIN_ENV,
      };
      // It lasts the hub's whole wait for the runner, so a pod that waits for
      // its pool to make a node still trades it (AFK-1292).
      const ticket = issueBootTicket(boot, p.cellId, BOOT_LIFE_MS, trailedHold((trail = new BootTrail()), routed, () => void (triedAt ??= Date.now())));
      const args: SessionArgs = {
        clientId: p.clientId,
        session: d.sessionId,
        name: sandboxName(d.sessionId),
        job: p.job,
        product: p.productSlug,
        runnerImage: images.runner,
        toolchain: own ? { image: own.image, uid: own.uid, gid: own.gid, path: own.path, musl: own.musl } : images.toolchain,
        resources: podResources(pod ? sessionShare(p.size, pod) : p.size),
        memoryBytes: p.size.memoryBytes,
        ticket,
        warm: start === "warm" ? p.warm : null,
        // A claim that binds nothing is answered, not failed, so it starts cold (AFK-3956).
        ...(start === "warm" ? { unclaimed: "cold" as const } : {}),
        ...(p.pool ? { pool: p.pool } : {}),
        // Its cell names the person class from this alone, never from the job (AFK-4497).
        ...(person ? { person: true } : {}),
        // A Do back for its verdict names the verdict class (AFK-6072), only where its cell has classes, and an incident's Do (AFK-7391)
        // the incident class above it, where its cell's agent reads it, else the verdict class (AFK-3999).
        ...((p.verdict || p.incident) && reportedHere(p.cellId) ? { verdict: true } : {}),
        ...(p.incident && reportedHere(p.cellId) ? { incident: true } : {}),
        // A Do preempted before names its do-back tier (AFK-7449), only where its cell has classes.
        ...(p.preempted && reportedHere(p.cellId) ? { preempted: p.preempted } : {}),
        ...(pod ? { services: pod.services, files: pod.services.some((s) => s.files.length > 0) && own?.files ? { name: own.files.name, data: own.files.data } : null, mise: true } : {}),
      };
      state.booting.set(d.sessionId, Date.now() + BOOT_LIFE_MS);
      p.asked = true;
      // Its pod Pending for a node its pool is making, or for room: waiting,
      // not failing. Told from the pod's own state, each line once.
      onPodWaits(d.sessionId, p.cellId, trailedWaits(trail, podWaits(d.sessionId, ticket, room, (waiting) => void note(waiting === "node" ? `waiting for a node in ${p.cellName}` : `waiting for room in ${p.cellName}`))));
      askedAt ??= Date.now();
      startAsked(p.cellId, p.cellName, d.sessionId, Date.now(), p.job);
      try {
        const answer = (await Promise.race([askCell(p.cellId, { action: "session", args }, 5 * 60_000), refused.failed, ended])) as { applied?: string; claim?: string; reason?: string | null } | null;
        answeredAt = Date.now();
        return answer;
      } catch (e) {
        // A task its agent's restart lost is asked again first (AFK-4382), so only a last one counts.
        if (!refused.refused() && !isLostTask(e) && !(e instanceof StartEnded)) startFailed(p.cellId, p.cellName, d.sessionId, "pod", (e as Error).message);
        throw e;
      }
    };
    // Its pod asked again where the cell's agent restarted and lost the task (AFK-4382).
    const ask = (start: "warm" | "cold") =>
      askAgainOnRestart(
        () => launch(start),
        async () => {
          await note(`the cell's agent in ${p.cellName} restarted and lost this session's pod${againWords(losses.n)}, so it is asked for again`);
          await link?.retire();
          rewait();
        },
        (e) => startFailed(p.cellId, p.cellName, d.sessionId, "pod", e.message),
        { losses, cellName: p.cellName },
      );
    let applied = await ask(start);
    // Its warm claim bound no Sandbox in the agent's wait (AFK-3956): released
    // there, it starts cold in the same cell, as a cold start would, and its
    // pool takes no warm start for a while.
    if (applied?.applied === "unclaimed") {
      const reason = applied.reason ?? null;
      log.warn("cells", `session ${d.sessionId} (${p.job}) in ${p.cellName}: its claim ${applied.claim ?? "?"} on ${p.warm} bound no Sandbox, the controller saying ${reason ?? "nothing"}; starting it cold`);
      await d.note?.(`its warm pod's claim in ${p.cellName} didn't bind${reason ? ` (${reason})` : ""}, so it starts cold`);
      unbound(p);
      start = "cold";
      if (p.learned) await d.sized?.(sizedOf(p, start, product?.name ?? null));
      await link?.retire();
      applied = await ask(start);
    }
    if (!link) throw new Error("its runner was never prepared");
    // Warm or cold, in the store (AFK-4344): the warm plan counts a person's starts from it.
    // A record the store lost costs the count, never the start.
    await Promise.resolve(d.started?.({ warm: start === "warm", pool: p.warm, person, cell: p.cellName })).catch((e) =>
      log.warn("cells", `session ${d.sessionId}: its cell_start went unrecorded: ${(e as Error).message}`),
    );
    try {
      await untilHello({
        sessionId: d.sessionId, losses,
        cellName: p.cellName,
        link: () => link!,
        waitMs: HELLO_WAIT_MS,
        room: () => room.held(),
        standing: () => room.standing(),
        stage: () => trail?.words(p.cellName) ?? null,
        roomCapMs: ROOM_WAIT_MS,
        // Its session ended first (AFK-7395): the wait ends as a refusal does, and its pod's boot with it.
        refused: () => Promise.race([refused.failed, ended]),
        timedOut: (kind) => startFailed(p.cellId, p.cellName, d.sessionId, kind),
        podLost: (told) => onBootLoss(d.sessionId, p.cellId, () => answeredAt, told),
        // Its runner lost its boot, or its pod went unadmitted, as the agent restarted (AFK-4382);
        // or its pod went before its runner said hello (AFK-9367), a preempted Do's next one a do-back tier higher (AFK-7449).
        again: async (lost) => {
          if (lost) {
            await d.note?.(`its pod in ${p.cellName} went before its runner said hello, ${moveReason(lost.reason, lost.message)}, so the cell is asked for it again`);
            // Its new pod waits afresh, so its waiting lines may be said again.
            said.delete(`waiting for a node in ${p.cellName}`);
            said.delete(`waiting for room in ${p.cellName}`);
            // Its tier read again as placementOf reads it, the end already recorded (AFK-7449).
            if (reportedHere(p.cellId) && p.job === "do") {
              const preempted = await sessionPreemptions(d.sessionId);
              if (preempted > 0) p.preempted = preempted;
            }
          } else await note(`its pod in ${p.cellName} was lost${againWords(losses.n)} as the cell's agent restarted, so the cell is asked for it again`);
          await link?.retire();
          rewait();
          applied = await ask(start);
        },
      });
    } finally {
      state.booting.delete(d.sessionId);
      state.nodeWaits.delete(d.sessionId);
      refused.done();
    }
    const helloAt = Date.now();
    startHelloed(d.sessionId, helloAt);
    const gatewayWaitMs = routed ? await routed : 0;
    void link.forward(d.prompt);
    // Start to first turn, warm or cold (AFK-966), for the capacity reading in *Cells*.
    const how = applied?.applied ?? "applied";
    const secs = (ms: number) => (ms / 1000).toFixed(1);
    const cellId = p.cellId;
    // Watched to its first turn: a session ending first fails its cell (AFK-4627).
    void watchFirstTurn(cellId, p.cellName, d.sessionId, link).catch((e) => log.error("cells", `session ${d.sessionId}'s start watch`, e));
    void link.firstTurn.then((at) =>
      log.info("cells", `session ${d.sessionId} (${p.job}) in ${p.cellName}: ${how}; admitted in ${secs(admittedAt - startedAt)} s, its gateway's route in ${secs(gatewayWaitMs)} s, runner up in ${secs((triedAt ?? helloAt) - (askedAt ?? admittedAt))} s, its runner's hello ${secs(helloAt - admittedAt)} s after admission, first turn ${secs(at - startedAt)} s after start`),
    );
    return link;
  } catch (e) {
    unrouted.abort();
    // A failure the watch counts was told it where it happened; anything else drops the start.
    startDropped(d.sessionId);
    // Its keep is over (AFK-5153): its Sandbox goes at the next poll, a Do's on an open todo only where its disk was refused.
    state.failed!.set(d.sessionId, { at: Date.now(), startedAt, disk: refusal?.disk() ?? false });
    state.booting.delete(d.sessionId);
    state.nodeWaits.delete(d.sessionId);
    refusal?.done();
    released(d.sessionId);
    await link?.retire();
    throw e;
  }
}

/**
 * A start's time waiting for room (AFK-5797), from its cell's reports: a
 * stretch counts from a report of its pod waiting for room to the next
 * report, so a cell that stops reporting holds the start no longer than its
 * last word did. It also keeps what the latest report showed its pod
 * waiting for (AFK-9300), for the words of a start that fails.
 */
export class RoomClock {
  private ms = 0;
  private since: number | null = null;
  private last: "node" | "room" | null = null;
  /** A report of its cell: what its pod waits for, if anything. */
  report(waiting: "node" | "room" | null, now = Date.now()): void {
    if (this.since !== null) this.ms += Math.max(0, now - this.since);
    this.since = waiting === "room" ? now : null;
    this.last = waiting;
  }
  /** Its room time to the latest report, never past it. */
  held(): number {
    return this.ms;
  }
  /** What the latest report showed its pod waiting for: null where none did, or none came. */
  standing(): "node" | "room" | null {
    return this.last;
  }
}

/**
 * What a booting session does at each report of its cell (AFK-1292,
 * AFK-5797): its room clock hears it; while its pod waits for room, its boot
 * ticket and its pod's boot are kept {@link BOOT_LIFE_MS} past the report,
 * the ticket never past {@link ROOM_WAIT_MS} from its issue; and a wait is
 * said.
 */
export function podWaits(sessionId: string, ticket: string, room: RoomClock, say: (waiting: "node" | "room") => void): (waiting: "node" | "room" | null, now: number) => void {
  return (waiting, now) => {
    room.report(waiting, now);
    if (waiting === "room") {
      keepBootTicket(ticket, BOOT_LIFE_MS, ROOM_WAIT_MS, now);
      state.booting.set(sessionId, Math.max(state.booting.get(sessionId) ?? 0, now + BOOT_LIFE_MS));
    }
    if (waiting) say(waiting);
  };
}

/** A boot ticket's hold (AFK-4498), held by `routed`, that tells `trail` each trade and its lifting (AFK-13385), and `tried` its first try. */
export function trailedHold(trail: BootTrail, routed: Promise<unknown> | null, tried: () => void): BootHold {
  return {
    until: routed ?? Promise.resolve(),
    tried: () => {
      tried();
      trail.tried();
    },
    handed: () => trail.handed(),
    refused: (why) => trail.refused(why),
    released: () => trail.released(),
  };
}

/** What a booting session does at each report of its cell, its trail first hearing its Sandbox as listed there (AFK-13385). */
export function trailedWaits(trail: BootTrail, waits: ReturnType<typeof podWaits>): PodWaitTell {
  return (waiting, now, sandbox) => {
    trail.report(sandbox);
    waits(waiting, now);
  };
}

/** Have a booting session hear each report of its own cell, and only of it (AFK-5797), until its hello or its failure. */
export function onPodWaits(sessionId: string, cellId: string, tell: PodWaitTell): void {
  state.nodeWaits.set(sessionId, { cellId, tell });
}

/** Its start's pod lost `n` times as the cell's agent restarted, said past the first (AFK-12358). */
function againWords(n: number): string {
  return n > 1 ? ` again (${n} times)` : "";
}

/** A start that has asked again as often as it may, its pod lost once more (AFK-12358). */
function lostPastWords(cellName: string, n: number): string {
  return `its pod in ${cellName} was lost ${n} times as the cell's agent restarted`;
}

/**
 * Ask a cell for a session's pod, again where its agent restarted and lost
 * the task (AFK-4382): AFK-1273's held list fails such a task at once, and
 * the agent that comes back makes the pod, or resumes the Sandbox the lost
 * one made, with the fresh ticket a new ask carries. Up to ASKED_AGAIN
 * times; any other failure, or the last, is the start's (`failed`). A
 * start's `losses` count every loss its waits read, the hello's too
 * (AFK-12358), and past the bound it fails saying how often, in its cell's
 * name.
 */
export async function askAgainOnRestart<T>(
  ask: () => Promise<T>,
  lost: () => Promise<void>,
  failed: (e: Error) => void,
  o: { losses: { n: number }; cellName: string } | null = null,
): Promise<T> {
  const losses = o?.losses ?? { n: 0 };
  for (;;) {
    try {
      return await ask();
    } catch (e) {
      if (!isLostTask(e)) throw e;
      if (losses.n >= ASKED_AGAIN) {
        const past = o ? new Error(lostPastWords(o.cellName, losses.n + 1)) : (e as Error);
        failed(past);
        throw past;
      }
      losses.n++;
      await lost();
    }
  }
}

/**
 * Wait for a session's runner to say hello (AFK-639), or for its pod to be
 * lost as the cell's agent restarted (AFK-4382): its own cell trading its
 * spent ticket again, since the answer to the first trade was lost and it can
 * never boot, or its pod refused by the cell's own webhook, which nobody
 * served. `again` asks the cell for its pod again with a fresh ticket, up to
 * ASKED_AGAIN times, and each ask has the whole wait. A runner silent for
 * `waitMs`, a pod lost past the last ask, or any other refusal fails the start.
 * Time its cell reports its pod waiting for room (`room`, AFK-5797) is left
 * out of the wait, up to `roomCapMs` across the start's asks; a start that
 * used it all and is still silent fails as admission does. A silent runner's
 * failure is a {@link NoWaitStood} where its cell's latest report (`standing`)
 * showed its pod waiting for nothing (AFK-9300), saying how long it waited
 * for room first. A pod of its start its cell says ended before the hello
 * (`podLost`, AFK-9367), preempted most often, is asked for again at once,
 * up to ASKED_AGAIN times apart from the restart's, rather than waited out;
 * past that the start stays on its hello's wait, since a replacement pod
 * mostly comes up by itself, and a silent runner's failure says how often
 * its pod went.
 */
export async function untilHello(o: {
  sessionId: string;
  cellName: string;
  link: () => RunnerLink;
  waitMs: number;
  /** Its start's time waiting for room so far (AFK-5797), across its asks. */
  room?: () => number;
  /** What its cell's latest report showed its pod waiting for (AFK-9300), null where none did. */
  standing?: () => "node" | "room" | null;
  /** How far its last ask got before the hello (AFK-13385), said where no wait stood. */
  stage?: () => string | null;
  roomCapMs?: number;
  /**
   * Rejects where its cell says its pod was refused (AFK-4374), which ends
   * the wait, or was lost to the agent's restart (a LostTaskError), which asks again.
   */
  refused?: () => Promise<never>;
  /** Listens for its cell saying a pod of its start ended before the hello (AFK-9367); the returned function stops listening. */
  podLost?: (told: (end: CellPodEnd) => void) => () => void;
  timedOut: (kind: "hello" | "admission") => void;
  /** Asks its cell for its pod again: `lost` is the end that went before the hello, absent where the agent's restart lost it. */
  again: (lost?: CellPodEnd) => Promise<void>;
  /** Its start's pods the agent's restarts lost so far, its asks' own among them (AFK-12358). */
  losses: { n: number };
}): Promise<void> {
  const cap = o.roomCapMs ?? Infinity;
  const room = () => Math.min(o.room?.() ?? 0, cap);
  // Its asks again for a pod the agent's restart lost, and its pods that ended before the hello, each counted apart.
  const asked = o.losses;
  let lost = 0;
  let lastLost: CellPodEnd | null = null;
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop = () => {};
    let unlisten = () => {};
    // Its wait, moved on by each stretch its pod waited for room since this ask.
    const askedAt = Date.now();
    const roomBefore = room();
    const silent = new Promise<"silent">((r) => {
      const arm = () => {
        const left = askedAt + o.waitMs + (room() - roomBefore) - Date.now();
        if (left <= 0) r("silent");
        else timer = setTimeout(arm, left);
      };
      arm();
    });
    const outcome = await Promise.race([
      o.link().helloed.then(() => "hello" as const),
      new Promise<"again">((r) => (stop = onTicketRetraded(o.sessionId, () => r("again")))),
      // Past its asks again, a pod that goes is counted, and the wait goes on.
      new Promise<{ lost: CellPodEnd }>(
        (r) =>
          (unlisten =
            o.podLost?.((end) => {
              lost++;
              lastLost = end;
              if (lost <= ASKED_AGAIN) r({ lost: end });
            }) ?? (() => {})),
      ),
      silent,
      ...(o.refused ? [o.refused().catch((e) => (isLostTask(e) ? ("again" as const) : Promise.reject(e)))] : []),
    ]).finally(() => {
      clearTimeout(timer);
      stop();
      unlisten();
    });
    if (outcome === "hello") return;
    if (outcome === "silent") {
      if (room() >= cap) {
        o.timedOut("admission");
        throw new AdmitTimedOut(`no room came free in ${o.cellName} in ${Math.round(cap / 3600_000)} h`);
      }
      o.timedOut("hello");
      throw silentFailure(o, room(), lost, lastLost);
    }
    if (typeof outcome === "object") {
      await o.again(outcome.lost);
      continue;
    }
    if (asked.n >= ASKED_AGAIN) {
      o.timedOut("hello");
      throw new Error(lostPastWords(o.cellName, asked.n + 1));
    }
    asked.n++;
    await o.again();
  }
}

/**
 * A silent runner's failure, `lost` its pods that went before the hello and
 * `gone` the last. A wait its cell still reports is what the start was doing
 * (AFK-9300): its words take the cell's waiting line. Where none stands, they
 * are whole, a {@link NoWaitStood} saying any room it waited for first and
 * how far its last ask got (AFK-13385).
 */
function silentFailure(o: { cellName: string; waitMs: number; standing?: () => "node" | "room" | null; stage?: () => string | null }, waited: number, lost: number, gone: CellPodEnd | null): Error {
  const went = gone ? `; its pod went ${lost === 1 ? "once" : `${lost} times`} before the hello, the last ${moveReason(gone.reason, gone.message)}` : "";
  const words = `its runner in ${o.cellName} did not say hello within ${o.waitMs / 60_000} min${went}`;
  if (o.standing?.()) return new Error(words);
  const stage = o.stage?.();
  const whole = stage ? `${words}; ${stage}` : words;
  return new NoWaitStood(waited > 0 ? `it waited ${durationWords(waited)} for room in ${o.cellName}, then ${whole}` : whole);
}

// ---------------------------------------------------------------------------
// Its product's toolchain (AFK-1070).

/**
 * The toolchain a session of this product runs on in its cell: the cell's
 * newest build of it. A Do first waits for a build of main's inputs where one
 * is due or under way, saying so where it takes a while, so it runs on what
 * main declares; a build only the day moved (AFK-10753) runs on without it,
 * since the newest build already has main's files. Null where the product
 * names none, or none has built: the cell's default toolchain then.
 */
async function productToolchain(product: Product, p: Placement, note?: (line: string) => void | Promise<void>): Promise<CellToolchain | null> {
  if (!product.repos.some((r) => r.toolchain)) return null;
  if (doesDoWork(p) && cellBuilderImage()) {
    const { built: build, behind } = toolchainBuild(product, p.cellId);
    build.catch(() => null);
    if (!(await behind)) return cellToolchain(product, p.cellId);
    const quick = await Promise.race([build.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 3_000))]);
    if (!quick) await note?.(`waiting for ${product.slug}'s toolchain to build in ${p.cellName}`);
    const built = await build.catch(() => null);
    if (built?.state === "failed") await note?.(`${product.slug}'s toolchain didn't build in ${p.cellName}, so this runs on its newest earlier build, or the default`);
  }
  return cellToolchain(product, p.cellId);
}

/** What a Do's sidecars take of its size (AFK-6479), by its product's toolchain in the cell as it is now, which is the one its pod was made from unless it changed while the pod ran: none for a conversation, or where the product has no toolchain there. */
export async function sidecarBytes(p: Placement): Promise<number> {
  if (!doesDoWork(p) || !p.productId) return 0;
  const product = await getProduct(p.productId);
  const t = product ? await cellToolchain(product, p.cellId) : null;
  return t ? p.size.memoryBytes - podToolchain(t, p).sessionBytes : 0;
}

/**
 * What a pod's session container asks beside its services: its size less
 * their memory, off its limit as off its request, and less their CPU
 * (AFK-13336), never under one sidecar's, so the pod asks its size whole.
 */
export function sessionShare(size: SessionSize, pod: { services: SidecarArgs[]; sessionBytes: number }): SessionSize {
  const taken = size.memoryBytes - pod.sessionBytes;
  return {
    ...size,
    memoryBytes: pod.sessionBytes,
    cpuRequestMillis: Math.max(SIDECAR_MILLIS, size.cpuRequestMillis - pod.services.length * SIDECAR_MILLIS),
    ...(size.memoryLimitBytes ? { memoryLimitBytes: size.memoryLimitBytes - taken } : {}),
  };
}

/** A pod's part of its toolchain: a Do's services carved from its size, and a Verify's; none for a conversation. */
function podToolchain(t: CellToolchain, p: Placement): { services: SidecarArgs[]; sessionBytes: number; refused: string | null } {
  if (!doesDoWork(p)) return { services: [], sessionBytes: p.size.memoryBytes, refused: null };
  return sidecarsFor(t, p.size.memoryBytes);
}
