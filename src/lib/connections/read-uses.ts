import { randomUUID } from "node:crypto";
import { deleteUse, getConnection, listReadUses as readUsesOf, putUse } from "../store/bound/connections";
import type { ClientConnectionRow, UseRow } from "../store/connections";
import { requireAdapter } from "./check";
import { syncExpiries } from "./connect";
import { readConnectionCredential } from "./credential";
import { ConnectionRefused } from "./types";
import { connectionLabel, githubOwnerOf, placeRepos, refuseOutside, wholeScope } from "./place";
import { getClient } from "../store/bound/clients";
import { listProducts } from "../store/bound/products";
import { readFence, readOverflow } from "../gateway/read-entries";
import { clientReadListeners, readReach, refreshReadTokens, WHOLE_OWNER } from "../gateway/read-token";

/**
 * A connection's `read` use (AFK-9816, P7 of AFK-9778's plan): what every
 * session on the client's products reads through it, set at the client
 * from the connection's ⋯ › *Read by every session…*. It names no product,
 * and a connection has at most one, which a new save replaces. On
 * Confluence its scope is the spaces' keys. On code (AFK-9815), a token's or
 * the reader App's over HTTPS, it is `*` for every repo under a GitHub
 * owner, or the repos it names, which the gateway reads for every session.
 */

const SPACE_KEY = /^[A-Za-z0-9_~-]{1,255}$/;

/** A read use's spaces, as its scope keeps them: keys, comma- or space-separated. */
export function spacesOf(scope: string): string[] {
  return [...new Set(scope.split(/[\s,]+/).filter(Boolean))];
}

/** The read uses of a client's connections, or every client's with null, each with its connection, in one read. */
export async function listReadUses(clientId: string | null): Promise<{ use: UseRow; connection: ClientConnectionRow }[]> {
  return readUsesOf(clientId);
}

/** The connection's read use, or null where it has none. */
export async function readUseOf(clientId: string, connectionId: string): Promise<UseRow | null> {
  return (await listReadUses(clientId)).find((r) => r.connection.id === connectionId)?.use ?? null;
}

/**
 * Set what every session of the client reads through a connection, from a
 * `{ read }` body: a Confluence connection's `spaces`. Refuses any other
 * tool, by name, until its part of AFK-9778's plan adds it.
 */
export async function setReadUse(clientId: string, connectionId: string, read: Record<string, unknown>): Promise<{ use: UseRow; replaced: UseRow | null }> {
  const conn = await getConnection(connectionId);
  if (!conn || conn.clientId !== clientId) throw new ConnectionRefused("No such connection on this client.");
  if (conn.tool === "confluence") return setWikiReadUse(clientId, connectionId, typeof read.spaces === "string" ? read.spaces : "");
  if (readsCode(conn)) return setCodeReadUse(clientId, conn, typeof read.repos === "string" ? read.repos : "");
  throw new ConnectionRefused("Only a Confluence connection's spaces, or a token's or the reader App's code over HTTPS, are read by every session.");
}

/**
 * Whether every session may read code through this connection (AFK-9815):
 * afk's reader App, or a token over HTTPS, which the gateway puts in. A key
 * the gateway can't put in (SSH) has no such read.
 */
export function readsCode(c: Pick<ClientConnectionRow, "tool" | "reach">): boolean {
  return c.tool === "github" || (c.tool === "git" && /^https:\/\//i.test(c.reach));
}

/** Where a code read reaches, for the one-a-place rule: a GitHub owner, or a host's origin. */
function placeOf(c: Pick<ClientConnectionRow, "tool" | "reach">): string {
  const owner = c.tool === "github" ? c.reach : githubOwnerOf(c.reach);
  return owner ? `github:${owner.toLowerCase()}` : c.reach.toLowerCase();
}

/** The connection's key, or a refusal saying afk can't read it, where a write must read it first. */
async function heldKey(conn: ClientConnectionRow): Promise<Record<string, string>> {
  try {
    return await readConnectionCredential(conn.credentialRef);
  } catch {
    throw new ConnectionRefused(`afk can't read the key ${connectionLabel(conn.tool, conn.reach)} holds, so nothing was changed: Check the connection, or connect it again.`);
  }
}

/**
 * Set the code every session of the client reads through a connection
 * (AFK-9815): `*`, every repo under its GitHub owner, or the repos it names.
 * Each lies inside the connection's place and outside the fence, and a whole
 * owner another client holds first is refused, as a use's write is
 * (`place.ts`). One read of code a place: another of the client's
 * connections already read on that owner or host is named in the refusal.
 * The gateway's keys are written at once (`read-token.ts`).
 */
export async function setCodeReadUse(clientId: string, conn: ClientConnectionRow, typed: string): Promise<{ use: UseRow; replaced: UseRow | null }> {
  const raw = typed.trim();
  if (!raw) throw new ConnectionRefused("Choose every repo, or name the repos.");
  const owner = conn.tool === "github" ? conn.reach : githubOwnerOf(conn.reach);
  let scope: string;
  if (raw === WHOLE_OWNER) {
    if (!owner) throw new ConnectionRefused(`Name the repos on ${connectionLabel(conn.tool, conn.reach)}: every repo is read only under a GitHub owner.`);
    if (readFence(clientId, { owner, origin: "https://github.com" }, await listProducts()).whole) {
      throw new ConnectionRefused(`Another client's product names the GitHub owner ${owner}, and afk reads and writes one client's repos only for that client.`);
    }
    scope = WHOLE_OWNER;
  } else {
    // On the reader App a repo is owner/name; on a token, a path on its host, or on GitHub owner/name, as its URL.
    scope = conn.tool === "github" ? placeRepos(raw).map((r) => (r.includes("/") ? r : `${conn.reach}/${r}`)).join(", ") : wholeScope(conn.tool, conn.reach, raw);
    await refuseOutside(conn, scope);
    if (conn.tool === "github") {
      const bound = placeRepos((await heldKey(conn)).repos ?? "");
      const missing = placeRepos(scope).find((r) => !bound.some((b) => b.toLowerCase() === r.toLowerCase()));
      if (missing) throw new ConnectionRefused(`afk's reader App's installation on ${conn.reach} reaches no repo ${missing} for this connection.`);
    }
  }
  const reach = readReach(conn, scope);
  if (!reach) throw new ConnectionRefused("Name each repo by its URL, or as owner/name on GitHub.");
  // The gateway's rules name each repo, in every listener the client's sessions meet the host through (AFK-10348,
  // AFK-10360). Only the use's own names are refused here: a fence that takes it past later goes to its row.
  const over = readOverflow(reach, [], await clientReadListeners(clientId));
  if (over?.by === "names") {
    const named = reach.repos === "all" ? 0 : reach.repos.length;
    throw new ConnectionRefused(
      `The gateway can't hold the rules for these ${named} repos, since their names are too long together. Name at most ${over.fit} of them${reach.owner ? `, or choose every repo under ${reach.owner}` : ""}.`,
    );
  }
  const others = (await listReadUses(clientId)).filter((r) => r.connection.id !== conn.id && readsCode(r.connection) && placeOf(r.connection) === placeOf(conn));
  if (others.length) {
    const client = (await getClient(clientId))?.name ?? "the client";
    const by = others[0].connection;
    throw new ConnectionRefused(
      `${by.name ?? connectionLabel(by.tool, by.reach)} already gives every session of ${client} its code there: change what that one reads, or stop it, first.`,
    );
  }
  const had = await readUseOf(clientId, conn.id);
  const put = await putUse({ id: had?.id ?? randomUUID(), connectionId: conn.id, productId: null, purpose: "read", scope, public: false }, had?.id);
  if (!put) throw new ConnectionRefused("That connection was disconnected or replaced meanwhile, so nothing was changed.");
  await syncExpiries(clientId);
  // The gateway's keys for it, written now rather than at the next sweep.
  await refreshReadTokens({ clientId, force: true });
  return { use: put.row, replaced: put.replaced };
}

/**
 * Set the spaces every session of the client reads through a Confluence
 * connection: each key is read with the connection's key first, so a space
 * the key can't see is refused by name and nothing is written. Answers the
 * use as written, and the one it replaced.
 */
export async function setWikiReadUse(clientId: string, connectionId: string, typed: string): Promise<{ use: UseRow; replaced: UseRow | null }> {
  const conn = await getConnection(connectionId);
  if (!conn || conn.clientId !== clientId) throw new ConnectionRefused("No such connection on this client.");
  if (conn.tool !== "confluence") throw new ConnectionRefused("Only a Confluence connection's spaces are read by every session so far.");
  const spaces = spacesOf(typed.replace(/^https?:\/\/[^/]+\/wiki\/spaces\//i, ""));
  if (spaces.length === 0) throw new ConnectionRefused("Name at least one space, by its key, such as PAY.");
  const bad = spaces.find((k) => !SPACE_KEY.test(k));
  if (bad) throw new ConnectionRefused(`${bad} is not a Confluence space's key: name each by its key, such as PAY.`);
  const adapter = requireAdapter("confluence");
  const credential = await heldKey(conn);
  // The identity check at a space reads the space with the key (`confluence.ts`), refusing one it can't see.
  for (const key of spaces) await adapter.whoAmI({ tool: "confluence", place: `${conn.reach}/${key}`, reach: conn.reach, credential, clientId });
  const had = await readUseOf(clientId, connectionId);
  const put = await putUse({ id: had?.id ?? randomUUID(), connectionId, productId: null, purpose: "read", scope: spaces.join(", "), public: false }, had?.id);
  if (!put) throw new ConnectionRefused("That connection was disconnected or replaced meanwhile, so nothing was changed.");
  // A use for every product puts the connection's lapse on each product's register.
  await syncExpiries(clientId);
  return { use: put.row, replaced: put.replaced };
}

/** Stop the connection's read use: the row as it stood, or null where it had none. */
export async function stopReadUse(clientId: string, connectionId: string): Promise<UseRow | null> {
  const conn = await getConnection(connectionId);
  if (!conn || conn.clientId !== clientId) throw new ConnectionRefused("No such connection on this client.");
  const had = await readUseOf(clientId, connectionId);
  const gone = had ? await deleteUse(had.id) : null;
  if (gone) await syncExpiries(clientId);
  // A code read's keys written empty now (AFK-9815), rather than at the next sweep.
  if (gone && readsCode(conn)) await refreshReadTokens({ clientId });
  return gone;
}
