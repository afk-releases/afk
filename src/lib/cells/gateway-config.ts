import { readCellRegistries } from "../gateway/base-list";
import type { AlertReading } from "../store/alert-poll";
import type { Cell, CellGatewayConfig, CellRegistries } from "./types";

/**
 * Each cell's gateway config size, shown (AFK-1815). Every file of a cell's
 * gateway shares one ConfigMap, which Kubernetes caps at 1 MiB, and Dev
 * Squad's outgrew it on 20 Oct 2026: for about a day no revocation, kill
 * switch, credential or entry reached that gateway (AFK-1707). Its agent
 * sizes the ConfigMap at each render (`configSize` in
 * `cell-agent/gateway.mts`) and says it at each hello; the hub keeps it on
 * the cell (`cells.gateway_config`) and the Cells card shows it, flagged
 * from the figure the agent starts warning at.
 */

/** What Kubernetes takes in one object: the agent sends no ConfigMap over it. Equal to the agent's `CONFIGMAP_LIMIT`. */
export const GATEWAY_CONFIG_LIMIT = 1024 * 1024;
/** Where the card flags it, as the agent's log warns: equal to the agent's `CONFIGMAP_WARN`. */
export const GATEWAY_CONFIG_WARN = 768 * 1024;

/**
 * A size as an agent sent it; null only where it said none, as an agent that
 * runs no gateway does. Unsaid is undefined, so the hub keeps what it last
 * said: an agent older than this, or one that hasn't rendered since it
 * restarted. So is one that doesn't parse (AFK-2339), as a hub rolled back
 * behind its agents reads one, since none would read as running no gateway,
 * which the kill switch would then not count.
 */
export function readCellGatewayConfig(v: unknown): CellGatewayConfig | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object") return undefined;
  const { bytes, largest, largestBytes, at, accountSlots, bedrockSlots, rolesAnywhere, kiroSlots, kiroResearch, kiroSignIn, ruleKeys, revokedCut, registries } = v as Record<string, unknown>;
  if (typeof bytes !== "number" || typeof largestBytes !== "number" || typeof largest !== "string" || typeof at !== "string") return undefined;
  if (!Number.isFinite(bytes) || !Number.isFinite(largestBytes) || bytes < 0 || largestBytes < 0 || Number.isNaN(Date.parse(at))) return undefined;
  return {
    bytes,
    largest: largest.slice(0, 120),
    largestBytes,
    at,
    ...(accountSlots === true ? { accountSlots: true } : {}),
    ...(bedrockSlots === true ? { bedrockSlots: true } : {}),
    ...(rolesAnywhere === true ? { rolesAnywhere: true } : {}),
    ...(kiroSlots === true ? { kiroSlots: true } : {}),
    ...(kiroResearch === true ? { kiroResearch: true } : {}),
    ...(kiroSignIn === true ? { kiroSignIn: true } : {}),
    ...(ruleKeys === true ? { ruleKeys: true } : {}),
    ...withCut(readRevokedCut(revokedCut)),
    ...withRegistries(readCellRegistries(registries)),
  };
}

const withRegistries = (r: CellRegistries | null) => (r ? { registries: r } : {});
const withCut = (c: CellGatewayConfig["revokedCut"] | null) => (c ? { revokedCut: c } : {});

/** The cut an agent said its revocations were rendered with (AFK-8986), or null where it said none or one that doesn't parse. */
function readRevokedCut(v: unknown): CellGatewayConfig["revokedCut"] | null {
  if (!v || typeof v !== "object") return null;
  const { dropped, before } = v as Record<string, unknown>;
  if (typeof dropped !== "number" || !Number.isFinite(dropped) || dropped < 0 || typeof before !== "string" || Number.isNaN(Date.parse(before))) return null;
  return { dropped, before };
}

/** The cell's own registries (AFK-2149), as its agent last said them. */
export function cellRegistries(cell: { gatewayConfig?: CellGatewayConfig | null } | null | undefined): CellRegistries | null {
  return cell?.gatewayConfig?.registries ?? null;
}

/** Whether a cell's gateway routes model calls by account (AFK-2758), as its agent last said. */
export function takesAccountSlots(cell: { gatewayConfig?: CellGatewayConfig | null } | null | undefined): boolean {
  return cell?.gatewayConfig?.accountSlots === true;
}

/** Whether it signs Bedrock by account too (AFK-3059), as its agent last said: only where it routes model calls by account. */
export function takesBedrockSlots(cell: { gatewayConfig?: CellGatewayConfig | null } | null | undefined): boolean {
  return takesAccountSlots(cell) && cell?.gatewayConfig?.bedrockSlots === true;
}

/** Whether its gateway signs Bedrock through IAM Roles Anywhere (AFK-2634), as its agent last said. */
export function takesRolesAnywhere(cell: { gatewayConfig?: CellGatewayConfig | null } | null | undefined): boolean {
  return cell?.gatewayConfig?.rolesAnywhere === true;
}

/** Whether it puts a Kiro account's key in by account (AFK-6740), as its agent last said: only where it routes model calls by account. */
export function takesKiroSlots(cell: { gatewayConfig?: CellGatewayConfig | null } | null | undefined): boolean {
  return takesAccountSlots(cell) && cell?.gatewayConfig?.kiroSlots === true;
}

/** Whether it lets research on a Kiro account through to that account's hosts (AFK-7049), as its agent last said. */
export function takesKiroResearch(cell: { gatewayConfig?: CellGatewayConfig | null } | null | undefined): boolean {
  return takesKiroSlots(cell) && cell?.gatewayConfig?.kiroResearch === true;
}

/** Whether it puts a Kiro account's sign-in in (AFK-8027), as its agent last said: only where it takes Kiro's slots. */
export function takesKiroSignIn(cell: { gatewayConfig?: CellGatewayConfig | null } | null | undefined): boolean {
  return takesKiroSlots(cell) && cell?.gatewayConfig?.kiroSignIn === true;
}

/** Whether its gateway takes a key, query and search's qualifiers on each rule (AFK-9815), as its agent last said. */
export function takesRuleKeys(cell: { gatewayConfig?: CellGatewayConfig | null } | null | undefined): boolean {
  return cell?.gatewayConfig?.ruleKeys === true;
}

/** How the card reads a size: under the warning, near the limit, or over it and not applied. */
export function gatewayConfigLevel(c: CellGatewayConfig): "ok" | "near" | "over" {
  return c.bytes > GATEWAY_CONFIG_LIMIT ? "over" : c.bytes >= GATEWAY_CONFIG_WARN ? "near" : "ok";
}

/** In KB of 1,024 bytes, as the agent's log line counts them. */
export const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;

/**
 * Where a cell whose config read bad reads good again (AFK-6374): 64 KB under
 * the warning. The config steps by about 10 KB for each pinned copy standing,
 * each with a variant of its own in the orders (AFK-3726), and copies come and
 * go within the hour, so without it a config near the warning would wake the
 * ops manager at every crossing up and every one back.
 */
export const GATEWAY_CONFIG_CLEAR = GATEWAY_CONFIG_WARN - 64 * 1024;

/** The alert group's key for a cell's gateway config, in the `gateway_behind` source. */
export const gatewayConfigGroupKey = (cellId: string) => `gateway-config:${cellId}`;

const CONFIG_RUNBOOK =
  "Every file of the cell's gateway shares a ConfigMap, which Kubernetes refuses past 1 MiB, and the cell's agent says the fuller of its two at each render; `largest` names the file to cut. `revoked.txt` is ConfigMap afk-gateway-revoked, which grows by about 21 bytes with every session ended within a gateway token's 14 days. Any other file is ConfigMap afk-gateway, which grows with inspected hosts (about 1.77 KB of the listener each), products, Kiro accounts' slots and each standing copy's variant of its product. Over 1 MiB, afk-gateway is not written at all: the gateway keeps its last config, so no credential, allow-list entry, revocation or kill switch reaches it, and the cell's `gateway-behind` group reads bad 3 minutes on. Revocations that would pass 1 MiB are cut instead (AFK-8986): the agent drops the oldest and its gateway refuses every token issued at or before the newest dropped one, rounded up to the hour, so sessions whose token is older than that cut are refused until they take a new one; `revokedCut` names the cut and how many were dropped. Only a `hub` install carrying a smaller render shrinks either, since a cell's agent upgrades itself to the version its hub names. Read the size on the Cells card's Gateway config chip, and the agent's `gateway: config` lines in its log (deployment afk-cell-agent in the cell's namespace).";

/**
 * The alert poll's readings of each cell's gateway config size (AFK-6374),
 * in the `gateway_behind` source: one group per cell whose agent has said a
 * size, read through {@link gatewayConfigLevel} as the Cells card reads it.
 * Bad from the warning, and worded as too large to apply past the limit; a
 * group whose last reading was bad (`wasBad`) reads good again only under
 * {@link GATEWAY_CONFIG_CLEAR}. A cell that has said no size gives no
 * reading. No age cuts a size off: it holds until the agent renders again,
 * and the source's quiet groups tell an agent gone silent.
 */
export function gatewayConfigReadings(cellList: Cell[], wasBad: (groupKey: string) => boolean): AlertReading[] {
  const out: AlertReading[] = [];
  for (const cell of cellList) {
    const c = cell.gatewayConfig;
    if (!c) continue;
    const groupKey = gatewayConfigGroupKey(cell.id);
    const level = gatewayConfigLevel(c);
    const bad = level !== "ok" || !!c.revokedCut || (wasBad(groupKey) && c.bytes >= GATEWAY_CONFIG_CLEAR);
    const size = `${kb(c.bytes)} of ${kb(GATEWAY_CONFIG_LIMIT)}`;
    const label =
      level === "over"
        ? `${cell.name}'s gateway config too large to apply (${size})`
        : c.revokedCut
          ? `${cell.name}'s gateway refuses every token issued by ${c.revokedCut.before}: its revocations outgrew their ConfigMap`
          : bad
          ? `${cell.name}'s gateway config near its limit (${size})`
          : `${cell.name}'s gateway config at ${size}`;
    out.push({
      groupKey,
      label,
      bad,
      details: {
        cell: cell.name,
        bytes: c.bytes,
        largest: c.largest,
        largestBytes: c.largestBytes,
        saidAt: c.at,
        warnBytes: GATEWAY_CONFIG_WARN,
        limitBytes: GATEWAY_CONFIG_LIMIT,
        clearBytes: GATEWAY_CONFIG_CLEAR,
        ...(c.revokedCut ? { revokedCut: c.revokedCut } : {}),
        ...(bad ? { runbook: CONFIG_RUNBOOK } : {}),
      },
    });
  }
  return out;
}
