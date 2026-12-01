import { hostname } from "node:os";
import { z } from "zod";
import { kube, ownNamespace } from "../cells/kube";
import { listClients } from "../store/bound/clients";
import { recordHistoryQuery } from "../store/bound/history";
import { leaseOf, livePods } from "../store/bound/leases";
import { listPeople, personIdentities } from "../store/bound/people";
import { getProduct } from "../store/bound/products";
import { listPushDevices } from "../store/bound/push";
import { recordAfkRead } from "../store/bound/reach";
import { historyReach } from "../history/reach";
import { HOLDER, LEASE, leaseOn } from "../leader";
import { AFK_PG, MAX_LINES, MAX_MINUTES, pgInstanceNames, readHubLog, type HubLogContainer, type HubLogDeps, type HubPod } from "../hub-log";
import { currentRules } from "../redaction-rules";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * `read_hub_log` (AFK-4064): the hub server's own log, for product afk's
 * sessions alone, on the Security lead's terms (AFK-4102). Which product
 * calls is the seat's, which afk's server took from the session's token,
 * never from anything the call says. A shared hub's log names every
 * client's work, so each call is recorded against its session in
 * history_queries, refused ones too, as read_session's are, and one that
 * read anything goes in every other client's log of afk's reads, as
 * query_history's board-wide calls do. What it reads, and how each line is
 * redacted and masked, is `hub-log.ts`'s.
 */

export interface HubLogToolDeps extends HubLogDeps {
  record: typeof recordHistoryQuery;
  logRead(sessionId: string, ownClientId: string, what: string): Promise<void>;
}

export const HUB_LOG_REFUSAL =
  "the hub's log is read only by afk's own sessions: it names every client's work, so a session of another product never reads it";

export const READ_HUB_LOG_DESCRIPTION = `Read the hub server's own log, as its pods wrote it: the leader's lines and the standby's, each line led by its timestamp, then \`leader\` or \`standby\`, then its pod, in time order across them. A pod whose server restarted in it is also read from its previous container, until the pod is replaced: those lines carry \`previous\` after the pod, and its entry in \`pods\` counts them as \`previous\`, so an unclean end's last lines can be read. \`pod\` \`afk-pg\` reads afk-pg's own log instead, the \`postgres\` container of each of its instances, each line marked \`afk-pg\` and its instance: only each record's severity, SQLSTATE, message and statement text are returned, after the timestamp, so a statement Postgres cancelled at the timeout shows its SQL, and never its DETAIL, context, user or client; a line that is no Postgres record is withheld and counted in \`dropped\`. Only product afk's sessions read it, since a shared hub's log names every client's work; any other product's session is refused. \`minutes\` is the window back from now (60 unless named, at most ${MAX_MINUTES}), \`lines\` how many of the newest matching lines come back (100 unless named, at most ${MAX_LINES}, and at most 256 KB), \`grep\` a text every line must contain, case-blind, matched on the line as it is returned, and \`pod\` which server (both unless named), or afk-pg. Each pod's newest 20,000 lines in the window are read, and \`scanned\` marks a pod whose window held more. Secrets are taken out as afk's redaction rules now read them, and People is masked: every email address, and every name, sign-in identity, push endpoint and tailnet login afk holds, as [person]. A line either fails on is withheld and counted in \`dropped\`. A secret no rule knows can still come back: never look for, repeat, copy or use a credential you read. Every call is recorded against this session, and listed in every other client's log of afk's reads.`;

export function hubLogTools(opts: { productId: string; sessionId: string }, deps: HubLogToolDeps = LIVE): HarnessTool[] {
  return [
    defTool(
      "read_hub_log",
      READ_HUB_LOG_DESCRIPTION,
      {
        minutes: z.number().int().min(1).max(MAX_MINUTES).optional().describe("How far back from now, in minutes (60)"),
        lines: z.number().int().min(1).max(MAX_LINES).optional().describe("How many of the newest matching lines (100)"),
        grep: z.string().min(1).max(200).optional().describe("A text each line must contain, case-blind, e.g. ready-sweep"),
        pod: z.enum(["leader", "standby", "both", AFK_PG]).optional().describe("Which server's lines (both), or afk-pg's own log"),
      },
      async (ask) => {
        const what = `read_hub_log ${JSON.stringify(ask)}`;
        const started = Date.now();
        try {
          const product = await getProduct(opts.productId);
          // Board-wide readers are history/reach.ts's to decide: product afk's sessions.
          const reach = product ? historyReach({ job: undefined, productSlug: product.slug, clientId: product.clientId }) : null;
          if (!product || !reach || !("role" in reach) || reach.role !== "platform") throw new Error(HUB_LOG_REFUSAL);
          const result = await readHubLog(ask, deps);
          await deps.record({ sessionId: opts.sessionId, clientId: null, sql: what, rows: result.lines.length, ms: Date.now() - started, cut: null, error: null });
          await deps.logRead(opts.sessionId, product.clientId, what);
          return JSON.stringify(result, null, 2);
        } catch (e) {
          const message = (e as Error).message;
          await deps.record({ sessionId: opts.sessionId, clientId: null, sql: what, rows: 0, ms: Date.now() - started, cut: null, error: message });
          throw new Error(`read_hub_log: ${message}`);
        }
      },
    ),
  ];
}

/** A read of the hub's log may hold any client's work, so it goes in every other client's log of afk's reads. */
export async function logHubRead(sessionId: string, ownClientId: string, what: string): Promise<void> {
  for (const client of await listClients()) {
    if (client.id === ownClientId) continue;
    await recordAfkRead({ sessionId, clientId: client.id, kind: "history", what: "Read the hub's log, which names every client's work", detail: what });
  }
}

/** This server's pod, where it runs in one: the chart's POD_NAME, else the pod's hostname. */
function ownPod(): string | null {
  return process.env.POD_NAME || (process.env.KUBERNETES_SERVICE_HOST ? hostname() : null);
}

async function hubPods(): Promise<HubPod[]> {
  const own = ownPod();
  if (!own) return [];
  if (!leaseOn()) return [{ pod: own, role: "leader" }];
  const lease = await leaseOf(LEASE);
  const leader = lease?.live ? lease.holder.split("/")[0] : HOLDER.split("/")[0];
  const names = new Set([own, ...(await livePods()).map((p) => p.pod)]);
  return [...names].sort().map((pod) => ({ pod, role: pod === leader ? "leader" : "standby" }));
}

/** Every person's name, email, issuer and subject, push endpoint and tailnet login afk holds: what a read of the hub's or a cell's log masks. */
export async function hubPeople(): Promise<string[]> {
  const out: string[] = [];
  for (const p of await listPeople()) {
    out.push(p.name, ...(p.email ? [p.email] : []));
    for (const i of await personIdentities(p.id)) out.push(i.issuer, i.subject);
  }
  for (const d of await listPushDevices()) out.push(d.endpoint);
  if (process.env.AFK_USER) out.push(process.env.AFK_USER);
  return out;
}

/** afk-pg's instances, by the afk-pg-disk reader's answer (AFK-8118): the server lists no pods. */
async function pgPods(url = process.env.AFK_HUB_PG_DISK_URL): Promise<string[]> {
  if (!url || !ownPod()) return [];
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`the afk-pg-disk reader answered ${res.status}, so afk-pg's instances aren't known`);
  return pgInstanceNames(await res.json().catch(() => null));
}

/** A pod's log, its live container's or, with `previous`, the one it restarted from. */
async function podLog(pod: string, sinceSeconds: number, tailLines: number, container: HubLogContainer, previous: boolean): Promise<string> {
  const api = kube();
  if (!api.text) throw new Error("this cluster API can't read a pod's log");
  const q = new URLSearchParams({ container, sinceSeconds: String(sinceSeconds), tailLines: String(tailLines), timestamps: "true", ...(previous ? { previous: "true" } : {}) });
  return api.text(`/api/v1/namespaces/${ownNamespace()}/pods/${encodeURIComponent(pod)}/log?${q}`);
}

/** Kubernetes's answer where a container never restarted: there is no previous one to read. */
export const NO_PREVIOUS = /answered 400\b.*previous terminated container/i;

const LIVE: HubLogToolDeps = {
  pods: hubPods,
  pgPods: () => pgPods(),
  read: (pod, sinceSeconds, tailLines, container) => podLog(pod, sinceSeconds, tailLines, container, false),
  previous: (pod, sinceSeconds, tailLines, container) =>
    podLog(pod, sinceSeconds, tailLines, container, true).catch((e: Error) => {
      if (NO_PREVIOUS.test(e.message)) return "";
      throw e;
    }),
  rules: () => currentRules(),
  people: hubPeople,
  record: recordHistoryQuery,
  logRead: logHubRead,
};
