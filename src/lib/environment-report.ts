import { readFileSync } from "node:fs";
import path from "node:path";
import type { ClockSpec } from "./clock";
import { kube, ownNamespace } from "./cells/kube";
import { takesDriver } from "./gateway/environment-driver";

/**
 * What an environment of afk's says of itself (AFK-1368): the ConfigMap
 * `afk-environment-report` in its own namespace, the only thing its chart's
 * Role lets it write, which the hub reads through its cell's agent
 * (`env-report`, `environmentReport` in `environments/deploy.ts`). Nothing
 * new is reachable from outside.
 *
 * Each writer keeps its own keys, merged into what is there. The one writer
 * now:
 * - `mac-door` and `mac-door-ca`, a Do's own environment's machines door
 *   and the public certificate of the CA that signs it (AFK-1683), so the hub
 *   can hand a branch's Mac agent in a VM the door's name and what to trust
 *   it by, though the door is a ClusterIP nobody outside reaches.
 */
export const REPORT_CONFIGMAP = "afk-environment-report";

/** Write these keys into the report, keeping every other writer's. */
export async function writeReport(entries: Record<string, string>): Promise<void> {
  const ns = ownNamespace();
  const at = `/api/v1/namespaces/${ns}/configmaps/${REPORT_CONFIGMAP}`;
  const k = kube();
  const have = (await k.get(at)) as { metadata?: { resourceVersion?: string }; data?: Record<string, string> } | null;
  const body = {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: REPORT_CONFIGMAP, namespace: ns, ...(have?.metadata?.resourceVersion ? { resourceVersion: have.metadata.resourceVersion } : {}) },
    data: { ...(have?.data ?? {}), ...entries },
  };
  if (have && k.replace) await k.replace(at, body);
  else if (!have) await k.create(`/api/v1/namespaces/${ns}/configmaps`, body);
}

/** The keys a Do's environment reports its machines door by (AFK-1683). */
export const DOOR_KEY = "mac-door";
export const DOOR_CA_KEY = "mac-door-ca";

/**
 * This environment's machines door and its CA's certificate, where it has
 * one: a board a hub deployed (it takes the hub's driver), whose `AFK_URL` is
 * its door and whose `AFK_CELLS_CA_DIR` holds the CA. Only the certificate is
 * read, never the key beside it.
 */
export function doorReport(env: Record<string, string | undefined> = process.env, read = (p: string) => readFileSync(/*turbopackIgnore: true*/ p, "utf8")): Record<string, string> | null {
  if (!reportsDoor(env)) return null;
  const ca = read(path.join(/*turbopackIgnore: true*/ env.AFK_CELLS_CA_DIR!.trim(), "ca.crt"));
  const door = env.AFK_URL!.trim();
  if (!/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/.test(ca) || (ca.match(/-----BEGIN /g) ?? []).length !== 1) throw new Error(`${env.AFK_CELLS_CA_DIR}/ca.crt is not one certificate`);
  return { [DOOR_KEY]: door, [DOOR_CA_KEY]: ca.trim() };
}

/** Whether this board has a door to report: one a hub deployed, with its CA's directory and a door of https. */
export function reportsDoor(env: Record<string, string | undefined> = process.env): boolean {
  return takesDriver(env) && Boolean(env.AFK_CELLS_CA_DIR?.trim()) && Boolean(env.AFK_URL?.trim().startsWith("https://"));
}

/** The door's report, written at boot and again every hour in case the ConfigMap was lost. */
export const doorReportClock: ClockSpec = {
  name: "machines door report",
  everyMs: 3_600_000,
  first: 30_000,
  on: "hub",
  enabled: () => reportsDoor(),
  tick: async () => {
    const report = doorReport();
    if (report) await writeReport(report);
  },
};
