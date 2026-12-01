import { z } from "zod";
import { askCell } from "../cells/ask";
import { CELL_READ_SYSTEM, MAX_ITEMS, MAX_MINUTES, SCAN_LINES, readCell, type CellReadDeps } from "../cell-read";
import { listCells } from "../store/bound/cells";
import { recordHistoryQuery } from "../store/bound/history";
import { getProduct } from "../store/bound/products";
import { recordAfkReadsElsewhere } from "../store/bound/reach";
import { historyReach } from "../history/reach";
import { currentRules } from "../redaction-rules";
import { hubPeople } from "./hub-log";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * `read_cell` (AFK-7221): a cell's own log, its clients' events and pod
 * state, and the cluster's system pods, for product afk's sessions alone, on
 * the Security lead's terms (AFK-7189), shaped as `read_hub_log` is. Which
 * product calls is the seat's, from the session's token. A cell's log and
 * events name every client it serves, so each call is recorded against its
 * session in history_queries, refused ones too, and one that read anything
 * goes in every other client's log of afk's reads. What the cell reads, and
 * how it is reduced, masked and redacted, is the agent's `cellRead` and
 * `cell-read.ts`'s.
 */

export interface CellReadToolDeps extends CellReadDeps {
  record: typeof recordHistoryQuery;
  logRead(sessionId: string, ownClientId: string, what: string): Promise<void>;
}

export const CELL_READ_REFUSAL =
  "a cell's logs and events are read only by afk's own sessions: they name every client the cell serves, so a session of another product never reads them";

/** How long the hub waits for a cell's answer. */
export const CELL_READ_MS = 60_000;

export const READ_CELL_DESCRIPTION = `Read what a cell joined to this hub holds, through its agent, which reads as its own account: \`read\` is \`agent-log\` (the cell agent's own log), \`events\` or \`pods\` (in ${CELL_READ_SYSTEM.join(" and ")}, and in the cell's client namespaces), or \`pod-log\` (one pod's log, all its containers, in ${CELL_READ_SYSTEM.join(" or ")} alone: never a client's pod). \`cell\` is its name or id, as Settings › Cells shows it. \`namespace\` reads one namespace (every one it may read unless named), \`pod\` one pod, \`minutes\` the window back from now (60 unless named, at most ${MAX_MINUTES}), \`lines\` how many of the newest matching lines, events or pods come back (100 unless named, at most ${MAX_ITEMS}, and at most 256 KB), and \`grep\` a text each must contain, case-blind, matched on it as it is returned. A log read scans the newest ${SCAN_LINES.toLocaleString("en-GB")} lines of each container in the window: where it left any unread, \`unread\` names each \`pod/container\` whose older lines it didn't scan, and how many lines the cell read and didn't send, so narrow \`minutes\` to reach them. A pod comes back only as its phase, conditions, reasons, node, priority class, each container's requests, limits, restarts, state and image digest, and in kube-system alone its labels and whether it runs on the host network (\`hostNetwork\`): never its spec, env, args, volumes or annotations, and no Secret or ConfigMap is read. In the cell, every namespace and object of a client other than yours is masked, as \`[another client N]-<purpose>\` and \`[name]\`, numbered within one answer alone. Secrets are taken out as afk's redaction rules now read them, and People is masked as [person]; a text either fails on is withheld and counted in \`dropped\`. A secret no rule knows can still come back: never look for, repeat, copy or use a credential you read. Only product afk's sessions read it; any other product's session is refused. Every call is recorded against this session, and listed in every other client's log of afk's reads.`;

export function cellReadTools(opts: { productId: string; sessionId: string }, deps: CellReadToolDeps = LIVE): HarnessTool[] {
  return [
    defTool(
      "read_cell",
      READ_CELL_DESCRIPTION,
      {
        cell: z.string().min(1).max(200).describe("The cell's name or id, e.g. Dev Squad's cell"),
        read: z.enum(["agent-log", "events", "pods", "pod-log"]).describe("What to read"),
        namespace: z.string().min(1).max(253).optional().describe("One namespace (every one it may read); pod-log needs kube-system or external-secrets"),
        pod: z.string().min(1).max(253).optional().describe("One pod; pod-log needs one"),
        minutes: z.number().int().min(1).max(MAX_MINUTES).optional().describe("How far back from now, in minutes (60)"),
        lines: z.number().int().min(1).max(MAX_ITEMS).optional().describe("How many of the newest matching lines, events or pods (100)"),
        grep: z.string().min(1).max(200).optional().describe("A text each must contain, case-blind, e.g. FailedScheduling"),
      },
      async (ask) => {
        const what = `read_cell ${JSON.stringify(ask)}`;
        const started = Date.now();
        try {
          const product = await getProduct(opts.productId);
          // Board-wide readers are history/reach.ts's to decide: product afk's sessions.
          const reach = product ? historyReach({ job: undefined, productSlug: product.slug, clientId: product.clientId }) : null;
          if (!product || !reach || !("role" in reach) || reach.role !== "platform") throw new Error(CELL_READ_REFUSAL);
          const result = await readCell(ask, product.clientId, deps);
          const rows = (result.lines ?? result.events ?? result.pods ?? []).length;
          await deps.record({ sessionId: opts.sessionId, clientId: null, sql: what, rows, ms: Date.now() - started, cut: null, error: null });
          await deps.logRead(opts.sessionId, product.clientId, what);
          return JSON.stringify(result, null, 2);
        } catch (e) {
          const message = (e as Error).message;
          await deps.record({ sessionId: opts.sessionId, clientId: null, sql: what, rows: 0, ms: Date.now() - started, cut: null, error: message });
          throw new Error(`read_cell: ${message}`);
        }
      },
    ),
  ];
}

/** A read of a cell may hold any client's work, so it goes in every other client's log of afk's reads. */
export async function logCellRead(sessionId: string, ownClientId: string, what: string): Promise<void> {
  await recordAfkReadsElsewhere({
    sessionId,
    ownClientId,
    kind: "history",
    what: "Read a cell's logs and events, which name every client it serves",
    detail: what,
  });
}

const LIVE: CellReadToolDeps = {
  cells: listCells,
  ask: (cellId, args) => askCell(cellId, { action: "cell-read", args }, CELL_READ_MS),
  rules: () => currentRules(),
  people: hubPeople,
  record: recordHistoryQuery,
  logRead: logCellRead,
};
