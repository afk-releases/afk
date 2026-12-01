import { randomUUID } from "node:crypto";
import type { ClockSpec } from "../clock";
import { log } from "../log";
import type { ClientConnectionRow } from "../store/connections";
import { listAllConnections, listClientConnections, putConnection } from "../store/bound/connections";
import { recordSettingWrite } from "../store/bound/people";
import type { CheckFound } from "./check";
import { dropConnectionCredential, readConnectionCredential, writeConnectionCredential } from "./credential";
import { placeRepos } from "./github-binding";
import type { ConnectionTool } from "./types";

/**
 * One connection to an installation (AFK-11556). A client's connections
 * through the same installation of one of afk's Apps are one connection,
 * holding every use either had: AFK-9810's move made a connection of each
 * product connection, so a product that read code and kept issues through
 * the reader App left two, each bound to the repos of its own last bind. A
 * connect to an installation the client holds writes into the connection
 * holding it, and a clock folds any pair still standing, a minute after the
 * leader starts and daily after. A fold decides
 * which repos the connection reaches, the union of what each was bound to,
 * which only GitHub's own listing for an installing person put there.
 */

/** Which of afk's Apps a connection goes through: the reader App (code and issues), afk's GitHub App, or none. */
export function appOf(tool: ConnectionTool): "reader" | "app" | null {
  if (tool === "github" || tool === "github-issues") return "reader";
  return tool === "github-app" ? "app" : null;
}

/** A credential bound to every repo each one names, in the first one's order: an App's, which names none, stays the first. */
export function unionCredential(credentials: Record<string, string>[]): Record<string, string> {
  const repos = new Map<string, string>();
  for (const c of credentials) for (const r of placeRepos(c.repos ?? "")) if (!repos.has(r.toLowerCase())) repos.set(r.toLowerCase(), r);
  return repos.size ? { ...credentials[0], repos: [...repos.values()].join(", ") } : credentials[0];
}

/** The repos `after` names that `before` didn't, for the record. */
function added(before: Record<string, string>, after: Record<string, string>): string[] {
  const had = new Set(placeRepos(before.repos ?? "").map((r) => r.toLowerCase()));
  return placeRepos(after.repos ?? "").filter((r) => !had.has(r.toLowerCase()));
}

/** What a fold's record keeps: the rows folded in and the one they became, never a credential, and the repos the union added to each. */
export interface Folded {
  before: { id: string; tool: ConnectionTool; reach: string; name: string | null; installationId: number | null; reposAdded: string[] }[];
}

const recorded = (row: ClientConnectionRow, reposAdded: string[]) => ({ id: row.id, tool: row.tool, reach: row.reach, name: row.name, installationId: row.installationId, reposAdded });

/**
 * What a connect's write takes from the client's connection that a check
 * bound to an installation it already holds through that App: the row the
 * write replaces, its uses moving with it, the check's credential bound to
 * the repos of both, and what it folds in, for the record. Nothing to
 * replace, and the check as it was, where the client holds no such
 * connection.
 */
export async function heldInstallation(
  clientId: string,
  tool: ConnectionTool,
  checked: CheckFound,
): Promise<{ row: ClientConnectionRow | undefined; checked: CheckFound; folded: { folded?: Folded } }> {
  const bound = checked.bound;
  const app = appOf(tool);
  const row = app && bound?.installationId ? (await listClientConnections(clientId)).find((c) => appOf(c.tool) === app && c.installationId === bound.installationId) : undefined;
  if (!row || !bound) return { row: undefined, checked, folded: {} };
  const held = await readConnectionCredential(row.credentialRef);
  const credential = unionCredential([bound.credential, held]);
  return { row, checked: { ...checked, bound: { ...bound, credential } }, folded: { folded: { before: [recorded(row, added(held, credential))] } } };
}

/** Each client's connections sharing an installation of one App, oldest first, where there are two or more. */
export function sameInstallations(rows: ClientConnectionRow[]): ClientConnectionRow[][] {
  const groups = new Map<string, ClientConnectionRow[]>();
  for (const r of rows) {
    const app = appOf(r.tool);
    if (!app || r.installationId === null) continue;
    const key = `${r.clientId}\n${app}\n${r.installationId}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

/** The names people gave a group's rows, each once: more than one, and folding them would lose all but one. */
const namesGiven = (rows: ClientConnectionRow[]) => [...new Set(rows.flatMap((r) => (r.name ? [r.name] : [])))];

/**
 * Fold `rest` into `keep`, the oldest, in `writeConnection`'s order: a key
 * bound to every repo any of them was, written first; then one new row in
 * keep's place, as keep was checked, with the name a person gave any of
 * them and every use of all of them moved by its id; then the keys the
 * folded rows held dropped, and the fold recorded. Nothing is written where
 * keep went meanwhile. How many were folded in.
 */
async function foldInto(keep: ClientConnectionRow, rest: ClientConnectionRow[]): Promise<number> {
  const keys = await Promise.all([keep, ...rest].map((r) => readConnectionCredential(r.credentialRef)));
  const credential = unionCredential(keys);
  const id = randomUUID();
  const credentialRef = await writeConnectionCredential(keep.clientId, id, credential);
  const write = {
    id,
    clientId: keep.clientId,
    // The reader App reads code and keeps issues through one connection, and a `github-issues` row can't be Checked.
    tool: appOf(keep.tool) === "reader" ? ("github" as const) : keep.tool,
    reach: keep.reach,
    name: namesGiven([keep, ...rest])[0] ?? null,
    identity: keep.identity,
    credentialRef,
    lapsesAt: keep.lapsesAt,
    installationId: keep.installationId,
    checkedAt: keep.checkedAt,
  };
  const put = await putConnection(write, keep.id, rest.map((r) => r.id));
  if (!put) {
    await dropConnectionCredential(credentialRef);
    return 0;
  }
  for (const r of [put.replaced!, ...put.absorbed]) await dropConnectionCredential(r.credentialRef);
  const before = [keep, ...rest].map((r, i) => recorded(r, added(keys[i], credential)));
  await recordSettingWrite({ person: null, scope: `client:${keep.clientId}`, what: "client.connection.fold", value: { by: "afk", connection: id, before, after: recorded(put.row, []) } });
  return put.absorbed.length;
}

/**
 * The fold of every client's connections sharing an installation, doing
 * nothing once none do: how many it folded in. A group
 * whose rows carry two names people gave is left as it is, told apart by
 * its names, and logged.
 */
export async function foldSameInstallations(): Promise<number> {
  let folded = 0;
  for (const [keep, ...rest] of sameInstallations(await listAllConnections())) {
    if (namesGiven([keep, ...rest]).length > 1) {
      log.info("connections", `left ${rest.length + 1} connections of client ${keep.clientId} to installation ${keep.installationId} apart: people named them differently`);
      continue;
    }
    folded += await foldInto(keep, rest);
  }
  return folded;
}

/** The fold's clock: once a minute after the leader starts, so the release that brings it folds what the move left, then daily. */
export const sameInstallationsClock: ClockSpec = {
  name: "same-installation fold",
  everyMs: 24 * 3_600_000,
  first: 60_000,
  tick: async () => {
    const n = await foldSameInstallations();
    if (n > 0) log.info("connections", `${n} connections folded into another connection to the same installation`);
  },
};
