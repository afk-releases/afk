/**
 * Whom the cell agent's build forwarders admit (AFK-10583): a guardrail file,
 * so a change here waits for the Security lead's verdict.
 *
 * - **The step forwarder** (AFK-10183). Which step credentials are live, from
 *   mint to expiry or retire ({@link StepForwarder}), and the source addresses
 *   each is admitted from: the running pods ({@link runningAddresses}) of the
 *   client's fenced BuildKit ({@link fencedBuildkitPods}). Its worker's script
 *   is `STEP_FORWARDER_SCRIPT` in templates.mts, also listed.
 * - **The push forwarder** (AFK-1070). The repository a build's sign-in may
 *   push under ({@link pushScopeOf}); the paths that scope admits are
 *   `pushForwardable`'s, in templates.mts.
 *
 * agent.mts only wires these up, and src/lib/guardrails/forwarder-admission.test.ts
 * fails where one of them is declared again in a file .afk/guardrails.yaml
 * doesn't list.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Worker } from "node:worker_threads";
import { CLIENT_LABEL, FENCED_BUILDKIT, PUSH_USER, STEP_FORWARDER, STEP_FORWARDER_SCRIPT, type CellClient } from "./templates.mts";
import type { RunGateway } from "../src/lib/cells/types.ts";

/** How often the agent reads which pods of a fenced BuildKit run, while a step credential of its client is live (AFK-10183). */
export const STEP_SOURCES_MS = 5_000;
/** How long a read of those pods stands where the next fails, after which the worker admits none of them. */
export const STEP_SOURCES_STALE_MS = 30_000;

/** What the agent posts its step forwarder's worker ({@link STEP_FORWARDER_SCRIPT}). */
export type StepMessage =
  | { op: "add"; digest: string; id: string; client: string; basic: string; until: number }
  | { op: "remove"; digest: string }
  | { op: "sources"; client: string; ips: string[] | null }
  | { op: "sync"; n: number };

/**
 * The step forwarder's worker and the step credentials it holds (AFK-10183).
 * The agent mints one for each fenced build, live until the build's
 * deadline, and retires it once the build ends. While any is live, it reads
 * every {@link STEP_SOURCES_MS} which pods of that client's fenced BuildKit
 * are running, the only addresses the worker admits the credential from; a
 * read that fails leaves the last for {@link STEP_SOURCES_STALE_MS}, then
 * none. The worker is given each credential's SHA-256, never the credential.
 * A worker that ends is started again, holding every live credential.
 */
export class StepForwarder {
  live = new Map<string, { client: CellClient; add: Extract<StepMessage, { op: "add" }> }>();
  sources = new Map<string, { ips: string[] | null; at: number }>();
  timer: ReturnType<typeof setInterval> | null = null;
  worker: Worker | null = null;
  stopped = false;
  syncs = new Map<number, () => void>();
  nextSync = 0;

  readonly pods: (client: CellClient) => Promise<string[]>;
  readonly now: () => number;
  readonly log: (line: string, level?: "info" | "warn") => void;

  constructor(pods: (client: CellClient) => Promise<string[]>, now: () => number = Date.now, log: (line: string, level?: "info" | "warn") => void = (line) => process.stdout.write(`${line}\n`)) {
    this.pods = pods;
    this.now = now;
    this.log = log;
  }

  /** Run the worker on `port`, sending to the gateway's proxy at `gateway`; answers the port it listens on. */
  start(gateway: { host: string; port: number }, port: number = STEP_FORWARDER.port, host = "0.0.0.0"): Promise<number> {
    return new Promise((resolve, reject) => {
      const w = new Worker(STEP_FORWARDER_SCRIPT, { eval: true, workerData: { gateway: gateway.host, gatewayPort: gateway.port, port, host } });
      let up = false;
      w.on("message", (m: { listening?: number; error?: string; synced?: number }) => {
        if (m.synced !== undefined) {
          this.syncs.get(m.synced)?.();
          this.syncs.delete(m.synced);
        } else if (m.listening) {
          up = true;
          this.worker = w;
          for (const s of this.live.values()) w.postMessage(s.add);
          for (const [client, s] of this.sources) w.postMessage({ op: "sources", client, ips: s.ips });
          this.log(`forwards fenced builds' steps to the gateway on :${m.listening}`);
          resolve(m.listening);
        } else if (m.error) reject(new Error(`the step forwarder could not listen: ${m.error}`));
      });
      w.on("error", (e) => this.log(`the step forwarder failed: ${e.message}`, "warn"));
      w.on("exit", (code) => {
        if (this.worker === w) this.worker = null;
        if (!up) return reject(new Error(`the step forwarder ended (${code}) before it listened`));
        if (this.stopped) return;
        this.log(`the step forwarder ended (${code}): starting it again`, "warn");
        setTimeout(() => void this.start(gateway, port, host).catch((e) => this.log((e as Error).message, "warn")), 1_000).unref();
      });
      w.unref();
    });
  }

  /** End the worker, and start it no more. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.worker?.terminate();
  }

  post(m: StepMessage): void {
    this.worker?.postMessage(m);
  }

  /** Once the worker has taken everything posted before this; at once where none runs. */
  synced(): Promise<void> {
    const w = this.worker;
    if (!w) return Promise.resolve();
    const n = this.nextSync++;
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(lost);
        resolve();
      };
      // A worker that ends with it unanswered holds nobody up: it is started again holding every live credential.
      const lost = setTimeout(() => this.syncs.get(n)?.(), 5_000);
      lost.unref?.();
      this.syncs.set(n, done);
      w.postMessage({ op: "sync", n } satisfies StepMessage);
    });
  }

  /**
   * A step credential for one fenced build of `client`'s, as run `gw`, live
   * until `until` or its retire, whichever is first. It answers once the
   * client's BuildKit's pods have been read, so a step is admitted from its
   * first request.
   */
  async mint(client: CellClient, gw: RunGateway, until: number): Promise<{ credential: string; retire: () => void }> {
    const credential = `${STEP_FORWARDER.prefix}${randomBytes(32).toString("base64url")}`;
    const digest = createHash("sha256").update(credential).digest("hex");
    const add = { op: "add" as const, digest, id: gw.id, client: client.id, basic: `Basic ${Buffer.from(`${gw.id}:${gw.token}`).toString("base64")}`, until };
    this.live.set(digest, { client, add });
    this.post(add);
    await this.read(client);
    await this.synced();
    this.timer ??= setInterval(() => void this.readAll(), STEP_SOURCES_MS);
    this.timer.unref?.();
    let retired = false;
    return {
      credential,
      retire: () => {
        if (retired) return;
        retired = true;
        this.live.delete(digest);
        this.post({ op: "remove", digest });
        if ([...this.live.values()].some((s) => s.client.id === client.id)) return;
        this.sources.delete(client.id);
        this.post({ op: "sources", client: client.id, ips: null });
        if (this.live.size === 0 && this.timer) {
          clearInterval(this.timer);
          this.timer = null;
        }
      },
    };
  }

  /** Read each live credential's client's BuildKit pods again, dropping a credential past its expiry. */
  async readAll(): Promise<void> {
    const clients = new Map<string, CellClient>();
    for (const [digest, s] of this.live) {
      if (this.now() > s.add.until) {
        this.live.delete(digest);
        this.post({ op: "remove", digest });
      } else clients.set(s.client.id, s.client);
    }
    await Promise.all([...clients.values()].map((c) => this.read(c)));
  }

  async read(client: CellClient): Promise<void> {
    const was = this.sources.get(client.id);
    let ips: string[] | null;
    try {
      ips = await this.pods(client);
    } catch {
      if (was && this.now() - was.at <= STEP_SOURCES_STALE_MS) return;
      ips = null;
    }
    // A read that finished after the last credential was retired leaves nothing behind.
    if (![...this.live.values()].some((s) => s.client.id === client.id)) return;
    this.sources.set(client.id, { ips, at: ips ? this.now() : (was?.at ?? 0) });
    this.post({ op: "sources", client: client.id, ips });
  }
}

/** The addresses of the running pods of a fenced BuildKit, from a list of its pods. */
export function runningAddresses(pods: Record<string, any>[]): string[] {
  return pods
    .filter((p) => p.status?.phase === "Running" && !p.metadata?.deletionTimestamp)
    .flatMap((p) => (Array.isArray(p.status?.podIPs) && p.status.podIPs.length > 0 ? p.status.podIPs.map((i: any) => String(i.ip ?? "")) : [String(p.status?.podIP ?? "")]))
    .filter(Boolean);
}

/** The list path of the pods of `client`'s fenced BuildKit, in the cell's namespace `namespace`. */
export function fencedBuildkitPods(namespace: string, client: Pick<CellClient, "id">): string {
  const selector = `app=${FENCED_BUILDKIT.app},${CLIENT_LABEL}=${client.id}`;
  return `/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(selector)}`;
}

/** The repository a build's sign-in, `authorization`, may push under, from each running build's push token and its repository. */
export function pushScopeOf(authorization: string | undefined, tokens: ReadonlyMap<string, string>): string | null {
  const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(authorization ?? "");
  if (!m) return null;
  const pair = Buffer.from(m[1], "base64").toString("utf8");
  const colon = pair.indexOf(":");
  const user = colon < 0 ? pair : pair.slice(0, colon);
  const token = colon < 0 ? "" : pair.slice(colon + 1);
  if (user !== PUSH_USER || !token) return null;
  for (const [t, repository] of tokens) {
    if (t.length === token.length && timingSafeEqual(Buffer.from(t), Buffer.from(token))) return repository;
  }
  return null;
}
