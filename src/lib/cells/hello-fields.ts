import { readCellEnvironments } from "./environments";
import { readBuildkitDisks, readCellDisk } from "./registry-disk";
import { readCellGatewayConfig } from "./gateway-config";
import { readCellCluster } from "./cluster";
import { readAgentPod } from "./agent-restarts";
import { readWebhookPath } from "./webhook-path";
import type { CellHello, CellUnclaimed } from "./types";
import { heldTasks } from "@/lib/dial-out/mailbox";
import type { Fields } from "@/lib/wire-read";

const text = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

/**
 * What a cell holds unclaimed (AFK-3154): each client by id and its
 * namespaces' names, bounded; never a name, which is the hub's to give.
 * Absent where the agent said nothing, so the hub keeps what was last said.
 */
function readUnclaimed(v: unknown): CellUnclaimed[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v
    .filter((u): u is { clientId: string; namespaces: unknown } => !!u && typeof u === "object" && typeof (u as { clientId?: unknown }).clientId === "string")
    .slice(0, 100)
    .map((u) => ({
      clientId: u.clientId.slice(0, 200),
      namespaces: (Array.isArray(u.namespaces) ? u.namespaces : []).filter((n): n is string => typeof n === "string").slice(0, 50).map((n) => n.slice(0, 63)),
    }));
}

/** A cell's hello, read through a table of every key it declares (AFK-2014): the hello route's, and its tests'. */
export const HELLO = {
  name: (v) => text(v, 80) ?? "Cell",
  provider: (v) => text(v),
  cluster: (v) => text(v),
  poolType: (v) => text(v),
  sessionBudget: (v) => (typeof v === "number" ? v : 0),
  chartVersion: (v) => text(v, 40),
  agentVersion: (v) => text(v, 40),
  architectures: (v) => (Array.isArray(v) ? v.filter((a): a is string => typeof a === "string").slice(0, 4) : []),
  environments: readCellEnvironments,
  registryDisk: readCellDisk,
  // Its BuildKits' disks (AFK-6222): absent from an older agent, or one that has built nothing since it started, which keeps what was last said.
  buildkitDisks: readBuildkitDisks,
  gatewayConfig: readCellGatewayConfig,
  unclaimed: readUnclaimed,
  // What its cluster can do (AFK-2628): absent from an agent that predates the report.
  capabilities: readCellCluster,
  // Whether it joins a check it still runs for a hub that restarted (AFK-4042): absent from an older agent, which reads as no.
  adoptsChecks: (v) => v === true,
  // Whether it runs the probe forms beyond a GET (AFK-4639): absent from an older agent, which reads as no.
  probeForms: (v) => v === true,
  // Whether it places check pods on a checks pool (AFK-5387): absent from an older agent, which reads as none.
  checksPool: (v) => v === true,
  // Whether it stamps a release's chart with its own image (AFK-4677): absent from an older agent, which reads as no.
  stampsAgentImage: (v) => v === true,
  // Whether it honours a closed gateway variant (AFK-10222): absent from an older agent, which reads as no.
  closesVariants: (v) => v === true,
  // Whether it runs a click op's code-back run (AFK-11666): absent from an older agent, which reads as no.
  readsCodeBack: (v) => v === true,
  // The tasks it runs now (AFK-1273): absent from an agent that predates the report.
  tasks: heldTasks,
  // Its agent's own pod, its restarts and last end (AFK-5351): absent from an older agent, which says nothing of them.
  agentPod: readAgentPod,
  // Its webhook path's verdict (AFK-10973): absent from an older agent, null where it reads none.
  webhookPath: readWebhookPath,
} satisfies Fields<CellHello>;
