import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { afkOrigin } from "../afk-url";
import { getCell } from "../store/bound/cells";
import type { Account } from "../domain/clients";
import { liveLink } from "../runner-link";
import { POD_SERVER, RUNNER_PROTOCOL, type ResearchRequest, type RunnerBoot } from "../runner-protocol";
import { gatewayProductOf, RESEARCH_JOB, writeGatewayCredentials } from "../gateway/orders";
import { mintGatewayToken } from "../gateway/token";
import { holdAccountSlot, releaseAccountSlot } from "../gateway/slots";
import { takesAccountSlots, takesBedrockSlots, takesKiroResearch, takesKiroSignIn, takesKiroSlots, takesRolesAnywhere } from "./gateway-config";
import { revokeGatewayTokens } from "../gateway/revocations";
import { hashToken, RESEARCH_TOKEN_PREFIX } from "../sign-in";
import { forgetResearchPod, forgetResearchTokens, noteResearchPod } from "../research/tokens";
import type { ResearchOutcome } from "../research/types";
import { askCell, awaitGatewayRoute } from "./ask";
import {
  admit,
  booted,
  booting,
  cellGateway,
  cellImages,
  noteBooting,
  placementOf,
  podResources,
  released,
  sandboxName,
  SESSION_SIZES,
} from "./sessions";
import { issueBootTicket, kiroEngineOf, POD, podBoot, podLaunch, scriptedScripts, type PodGateway } from "./pod-boot";
import { mapModel, providerModelId } from "../account-token";
import { kiroStubbed } from "../kiro-stub";
import type { SandboxVerdict, SessionArgs } from "./types";
import { log } from "../log";

/**
 * Research pods (AFK-1007, T6 of AFK-988's plan): one per parent session in
 * its cell, started on its first research request, kept running while its
 * parent's pod runs, and deleted once it doesn't. It is a Sandbox like a
 * session's, in the parent client's sessions namespace and behind the same
 * NetworkPolicy, but it holds no data:
 *
 * - **No session row, card or ref.** Its id is its own, known only here; its
 *   requests and answers are recorded on its parent (`research_runs`).
 * - **No clone, no credential file, no afk tool.** Its boot names no repos
 *   and no credentials, its Sandbox mounts no product volume
 *   (`researchPodArgs` in `cell-agent/templates.mts`), and its token reaches
 *   only its own inbox and events (`researchReaches` in `sign-in.ts`).
 * - **The open web through the gateway, never the hub.** Its gateway token
 *   names job `research`, whose variant of its product injects nothing but
 *   the model's own credential, stays open after a switch, and is refused
 *   the hub, the cell and private addresses at the gateway.
 * - **On its parent's account, whatever its engine** (AFK-7049). On a Kiro
 *   account its runner drives kiro-cli in Claude Code's place, holding only
 *   the key's placeholder, and the gateway puts the key in on that account's
 *   two hosts alone; where Kiro is the stand-in, afk's scripted ACP agent.
 * - **Admitted like any session.** It takes a conversation's size from its
 *   cell's budget, so research can't push a cell past it or starve a
 *   landing's check (AFK-1286).
 *
 * Its pod's runner serves one request at a time: it polls its inbox for the
 * next, runs a research turn (`research/pod.ts`), and posts the outcome to
 * its events. A hub restart forgets every pod, so its verdict deletes it
 * and the parent's next request starts another.
 */

/** A research pod's size: a conversation's, which leaves its browser room. Read late: `sessions.ts` imports this module. */
export function researchPodSize() {
  return SESSION_SIZES.conversation;
}
/** How long a research pod has to boot and ask for its first request. */
const BOOT_WAIT_MS = 20 * 60_000;
/** How long a research turn may run before the parent is told it failed. */
const TURN_WAIT_MS = 15 * 60_000;
/** How long an inbox poll is held when there is nothing for the pod. */
const INBOX_HOLD_MS = 25_000;

interface Pending {
  request: ResearchRequest;
  resolve: (o: ResearchOutcome) => void;
  reject: (e: Error) => void;
  sent: boolean;
}

interface Pod {
  id: string;
  parentId: string;
  cellId: string;
  clientId: string;
  tokenHash: string;
  memoryBytes: number;
  /** Settled at the pod's first poll. */
  up: Promise<void>;
  markUp: () => void;
  heard: boolean;
  queue: Pending[];
  wake: (() => void) | null;
  ended: boolean;
}

const g = globalThis as unknown as { __afkResearchPods?: { byParent: Map<string, Pod>; byId: Map<string, Pod>; starting: Map<string, Promise<Pod>> } };
const pods = (g.__afkResearchPods ??= { byParent: new Map(), byId: new Map(), starting: new Map() });

export { researchParent, researchWithToken } from "../research/tokens";

/** Whether this id is a research pod's this hub knows. */
export function isResearchPod(id: string): boolean {
  return pods.byId.has(id);
}

/** A research pod's size where this hub knows it. */
export function researchPodOf(parentId: string): { id: string; cellId: string; memoryBytes: number } | null {
  const pod = pods.byParent.get(parentId);
  return pod && !pod.ended ? { id: pod.id, cellId: pod.cellId, memoryBytes: pod.memoryBytes } : null;
}

/**
 * What becomes of a research pod's Sandbox: running while it boots and while
 * its parent's runner pulls from its pod, deleted otherwise. Null where the
 * id is no research pod's, so the session rule decides.
 */
export function researchVerdict(id: string, now = Date.now()): SandboxVerdict["mode"] | null {
  const pod = pods.byId.get(id);
  if (!pod) return null;
  if (!pod.ended && (booting(id, now) || !pod.heard)) return "Running";
  if (!pod.ended && liveLink(pod.parentId)?.pull) return "Running";
  endPod(pod, "the pod of its parent session is no longer running");
  return "Delete";
}

function endPod(pod: Pod, why: string): void {
  if (pod.ended) return;
  pod.ended = true;
  for (const p of pod.queue.splice(0)) p.reject(new Error(`the research pod ended: ${why}`));
  pod.wake?.();
  if (pods.byParent.get(pod.parentId) === pod) pods.byParent.delete(pod.parentId);
  forgetResearchPod(pod.id);
  releaseAccountSlot(pod.id);
  void revokeGatewayTokens(pod.id, Date.now()).catch(() => {});
  setTimeout(() => pods.byId.delete(pod.id), 10 * 60_000).unref?.();
}

/** The parent's research pod, started where it has none. */
async function podFor(parentId: string, account: Account, model: string): Promise<Pod> {
  const held = pods.byParent.get(parentId);
  if (held && !held.ended) return held;
  const starting = pods.starting.get(parentId);
  if (starting) return starting;
  const start = startPod(parentId, account, model).finally(() => pods.starting.delete(parentId));
  pods.starting.set(parentId, start);
  return start;
}

async function startPod(parentId: string, account: Account, model: string): Promise<Pod> {
  const parent = await placementOf(parentId);
  const id = randomUUID();
  const placement = { ...parent, sessionId: id, job: RESEARCH_JOB as never, size: researchPodSize(), warm: null };
  await admit(placement);
  try {
    if (!cellGateway(parent.cellId)) throw new Error(`${parent.cellName} runs no egress gateway, so a research pod there could not reach the web through one`);
    // Only the account's own credential is written: no product credential reaches research.
    const cell = await getCell(parent.cellId);
    const written = await writeGatewayCredentials({
      clientId: parent.clientId,
      productId: null,
      productSlug: null,
      job: RESEARCH_JOB,
      account,
      credentials: {},
      byAccount: takesAccountSlots(cell),
      bedrockByAccount: takesBedrockSlots(cell),
      rolesAnywhere: takesRolesAnywhere(cell),
      kiro: takesKiroSlots(cell),
      kiroResearch: takesKiroResearch(cell),
      kiroSignIn: takesKiroSignIn(cell),
    });
    // Its account's slot stays in the orders while the pod lives (AFK-2758).
    if (written.byAccount) holdAccountSlot(id, parent.clientId, account.id);
    const since = Date.now();
    const product = gatewayProductOf(parent.clientId, parent.productId);
    const gatewayToken = mintGatewayToken({
      session: id,
      client: parent.clientId,
      product,
      job: RESEARCH_JOB,
      ...(written.byAccount ? { account: account.id } : {}),
    });
    const gateway = { token: gatewayToken, route: written.route };
    const images = cellImages();
    const token = `${RESEARCH_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const boot = await researchBoot({ id, parentId, account, model, token, gateway, toolchainPath: images.toolchain.path });
    let markUp!: () => void;
    const up = new Promise<void>((r) => (markUp = r));
    const pod: Pod = {
      id,
      parentId,
      cellId: parent.cellId,
      clientId: parent.clientId,
      tokenHash: hashToken(token),
      memoryBytes: researchPodSize().memoryBytes,
      up,
      markUp,
      heard: false,
      queue: [],
      wake: null,
      ended: false,
    };
    pods.byId.set(id, pod);
    noteResearchPod(id, pod.tokenHash, parentId);
    const args: SessionArgs = {
      clientId: parent.clientId,
      session: id,
      name: sandboxName(id),
      job: RESEARCH_JOB,
      // No product: nothing of the product's is mounted in a research pod.
      product: null,
      runnerImage: images.runner,
      toolchain: images.toolchain,
      resources: podResources(researchPodSize()),
      memoryBytes: researchPodSize().memoryBytes,
      ticket: issueBootTicket(boot, parent.cellId, BOOT_WAIT_MS + 5 * 60_000),
      warm: null,
      // The pool it was admitted to, as a conversation is (AFK-1292).
      ...(placement.pool ? { pool: placement.pool } : {}),
    };
    // Asked for once every replica carries its slot, as a session's pod is (AFK-2972).
    await awaitGatewayRoute(parent.cellId, parent.cellName, { client: parent.clientId, product, job: RESEARCH_JOB, account: written.byAccount ? account.id : null }, since);
    noteBooting(id, Date.now() + BOOT_WAIT_MS);
    await askCell(parent.cellId, { action: "session", args }, 5 * 60_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      up,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the research pod in ${parent.cellName} did not start within ${BOOT_WAIT_MS / 60_000} min`)), BOOT_WAIT_MS);
      }),
    ]).catch((e) => {
      endPod(pod, (e as Error).message);
      throw e;
    }).finally(() => clearTimeout(timer));
    pods.byParent.set(parentId, pod);
    log.info("cells", `research pod ${id} for session ${parentId} in ${parent.cellName}: up`);
    return pod;
  } catch (e) {
    released(id);
    releaseAccountSlot(id);
    throw e;
  }
}

/**
 * A research pod's boot (AFK-1007): its runner's, with no repo, memory, plugin
 * or afk tool, and its CLI's credential the gateway's placeholder where the
 * gateway injects it. On a Kiro account (AFK-7049) it names kiro-cli as its
 * engine, or the scripted ACP agent where Kiro is the stand-in, and the model
 * as the account names it: Claude Code takes afk's alias as it is.
 */
export async function researchBoot(d: {
  id: string;
  parentId: string;
  account: Account;
  model: string;
  token: string;
  gateway: PodGateway;
  toolchainPath: string;
}): Promise<RunnerBoot> {
  const { id, parentId, account, model, token, gateway } = d;
  const engine = kiroEngineOf(account, kiroStubbed());
  // kiro-cli has no alias pins, so an alias goes as the newest ID of its family the account maps.
  const podModel = engine ? (providerModelId(account, model) ?? mapModel(account, model) ?? model) : model;
  const launched = await podLaunch(account, id, {}, d.toolchainPath, gateway);
  const env = launched.env;
  // Research reaches the open web, so Anthropic's blocklist stays its domain
  // check: its variant reaches claude.ai, where every other pod's doesn't (AFK-3970).
  const settings = { ...launched.settings, skipWebFetchPreflight: false };
  const base: RunnerBoot = {
    protocol: RUNNER_PROTOCOL,
    sessionId: id,
    token,
    server: POD_SERVER,
    label: `research for ${parentId}`,
    options: { settings, pathToClaudeCodeExecutable: `${POD.runner}/bin/claude` },
    env,
    hooks: [],
    canUseTool: false,
    mcp: [],
    // Its default toolchain's image env beneath afk's, and nothing of a product's devcontainer.json (AFK-5869).
    toolchainEnv: { container: {}, remote: {} },
  };
  return {
    ...(await podBoot(
      base,
      {
        cwd: path.join("/nonexistent-research", id),
        memoryDir: null,
        plugin: "/nonexistent-plugin",
        repoRoot: "/nonexistent-repo",
        origin: afkOrigin() ?? null,
        engine,
        // The stand-in's agent answers from the board's keyed scripts, as a session's does.
        scripts: engine?.scripted ? await scriptedScripts() : null,
      },
      { token: gateway.token, placeholders: new Map(), routed: gateway.route !== null },
    )),
    repos: [],
    research: {
      model: podModel,
      browser: { command: `${POD.runner}/bin/playwright-mcp`, args: ["--isolated", "--headless", "--idle-timeout", "0", "--config", "/afk-secrets/playwright-mcp.json"] },
    },
  };
}

/** Run one research turn in the parent's research pod, starting it where it has none. */
export async function researchInCell(
  parentId: string,
  account: Account,
  model: string,
  question: string,
  resume: string | null,
): Promise<{ outcome: ResearchOutcome; place: string; podId: string; memoryBytes: number }> {
  const pod = await podFor(parentId, account, model);
  const request: ResearchRequest = { id: randomUUID(), question, resume };
  const outcome = await new Promise<ResearchOutcome>((resolve, reject) => {
    const timer = setTimeout(() => {
      pod.queue = pod.queue.filter((p) => p.request.id !== request.id);
      reject(new Error(`the research pod gave no answer within ${TURN_WAIT_MS / 60_000} min`));
    }, TURN_WAIT_MS);
    pod.queue.push({
      request,
      sent: false,
      resolve: (o) => (clearTimeout(timer), resolve(o)),
      reject: (e) => (clearTimeout(timer), reject(e)),
    });
    pod.wake?.();
  });
  return { outcome, place: pod.cellId, podId: pod.id, memoryBytes: pod.memoryBytes };
}

/** A research pod's poll for its next request, held while there is none. Null where the pod is over. */
export async function nextResearchRequest(id: string, holdMs = INBOX_HOLD_MS): Promise<ResearchRequest | null | "over"> {
  const pod = pods.byId.get(id);
  if (!pod || pod.ended) return "over";
  if (!pod.heard) {
    pod.heard = true;
    // Heard, so no longer booting: from here its parent's pull alone keeps it (AFK-1384).
    booted(id);
    pod.markUp();
  }
  const until = Date.now() + holdMs;
  for (;;) {
    const next = pod.queue.find((p: Pending) => !p.sent);
    if (next) {
      next.sent = true;
      return next.request;
    }
    if (pod.ended) return "over";
    const left = until - Date.now();
    if (left <= 0) return null;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, left);
      function done() {
        clearTimeout(timer);
        if (pod!.wake === done) pod!.wake = null;
        resolve();
      }
      pod.wake = done;
    });
  }
}

/** A research pod's answer to one request. False where nothing was waiting on it. */
export function answerResearchRequest(id: string, requestId: string, outcome: ResearchOutcome): boolean | "over" {
  const pod = pods.byId.get(id);
  if (!pod || pod.ended) return "over";
  const at = pod.queue.findIndex((p: Pending) => p.request.id === requestId);
  if (at < 0) return false;
  const [p] = pod.queue.splice(at, 1);
  p.resolve(outcome);
  return true;
}

/** For tests: forget every research pod. */
export function forgetResearchPods(): void {
  pods.byParent.clear();
  pods.byId.clear();
  pods.starting.clear();
  forgetResearchTokens();
}
