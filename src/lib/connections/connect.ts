import { randomUUID } from "node:crypto";
import type { ClientConnectionRow, ConnectionRow, LandUseRow, UnclaimedConnectionRow, UsePurpose, UseRow } from "../store/connections";
import { KIND_OF_PURPOSE, KIND_OF_TOOL, PURPOSE_OF_KIND, VercelTeamHeld } from "../store/connections";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { listAllDeliveryTargets } from "../store/bound/deliveries";
import {
  deleteConnection,
  deleteOwnUse,
  deleteUse,
  getConnection,
  getUnclaimed,
  getUse,
  listAllConnections,
  giveConnection,
  listLandUses,
  listUnclaimed,
  publishUseOf,
  setHostKey,
  listClientConnections,
  listConnections,
  listUses,
  putConnection,
  putUse,
  renameConnection,
  writeDeliverUses,
} from "../store/bound/connections";
import { getClient } from "../store/bound/clients";
import { listExpiries, writeExpiries } from "../store/bound/expiries";
import { claimGitHubInstallation, releaseGitHubInstallation } from "../store/bound/github-bindings";
import { linkVercelConnection, releaseVercelInstallation, vercelInstallationOf } from "../store/bound/vercel";
import { readVercelTeam, vercelTokenOf } from "./vercel";
import { getProduct, listAllProducts, listProductsForClient } from "../store/bound/products";
import { clientReadListeners, readNothingWords, readReach } from "../gateway/read-token";
import { checkClientConnection, checkConnection, checkUse, identityLine, shownLapse, toolForUse, type CheckFound, type ConnectionInput, type ReachInput, type UseInput } from "./check";
import { dropConnectionCredential, readConnectionCredential, writeConnectionCredential } from "./credential";
import { mirrorViews, type MirrorView } from "../mirror";
import { connectionLabel, githubOwnerOf, placeRepos, reachOf, refuseFenced, toolNameOf } from "./place";
import { heldInstallation, type Folded } from "./same-installation";
import { confirmedKey, isDeployKey, pinState, readDeployKey } from "./deploy-key";
import { LOOPBACK_HOST } from "../git-upstream";
import { readAppReady, rereadInstallations } from "../git-of-record";
import { checkRouteHost, keyOfLine, reachHostOf, remoteOf, scopeUrlOf, unreachable, type HostKey, type HostRoute } from "../git-hosts";
import { ConnectionRefused, TOOLS, type ConnectionKind, type ConnectionTool, type Connecting, type Identity } from "./types";

/**
 * A client's connections and its products' uses of them (AFK-2649,
 * AFK-9810). Connecting, changing and disconnecting are the client's:
 * every write runs the identity check again in afk's server, whatever a
 * form showed, and writes the credential where only the server reads it.
 * Using a connection is a product's: each use's scope is checked inside the
 * connection's reach and outside the fence, then read with the credential.
 * The expiry register stays per product: a lapsing connection keeps one
 * entry on each product it serves.
 */

/** How afk signs in through a connection, as its row's right-hand column says it. */
export function signInWords(tool: ConnectionTool, identity: Pick<Identity, "kind">): string {
  if (tool === "github-app") return "afk's GitHub App";
  if (tool === "github" || tool === "github-issues") return "afk's reader App";
  if (tool === "vercel") return identity.kind === "integration" ? "afk's Vercel integration" : "A token";
  if (identity.kind === "key") return "A deploy key";
  if (tool === "git") return "A token";
  return identity.kind === "service" ? "A service account" : "A person's API token";
}

/** One of a product's uses as a page shows it: never the credential, nor where it is kept. */
export interface ConnectionView {
  /** The use's id. */
  id: string;
  connectionId: string;
  kind: ConnectionKind;
  tool: ConnectionTool;
  toolName: string;
  place: string;
  public: boolean;
  identity: Identity;
  /** "afk-payments, a service account". */
  identityLine: string;
  /** A provider's instant, or the date alone a person typed (`shownLapse`, AFK-10616). */
  lapsesAt: string | null;
  checkedAt: string;
  /** The client's connection it goes through: "harbour-foods on GitHub". */
  connectionName: string;
  /** How afk signs in there: "afk's reader App". */
  signIn: string;
  /** What it does there, in the act's words: "reads payments-api", "files in project PAY". */
  act: string;
  /** What the use is for: a code host, tracker or wiki's, or `land` and `import` on a managed product (AFK-9811). */
  purpose: UsePurpose;
  /** A use serving every product of the client, which the client's Settings set (AFK-9811): shown here read-only. */
  everyProduct?: boolean;
  /** A code use's mirrors on afk's remote (AFK-2651): each repo it names, and how its last fetch went. */
  mirrors?: MirrorView[];
}

/** One use under a client's connection, in the act's words. */
export interface UseLine {
  id: string;
  productId: string | null;
  productName: string | null;
  productSlug: string | null;
  purpose: UsePurpose;
  scope: string;
  /** What it does there, after the product's name: "reads payments-api", "files in project PAY". */
  words: string;
}

/** A client's connection as its Settings show it. */
export interface ClientConnectionView {
  id: string;
  /** Null for a connection Another host's move found no client for (AFK-9811). */
  clientId: string | null;
  tool: ConnectionTool;
  toolName: string;
  reach: string;
  /** Its name: a person's, or its place and tool. */
  name: string;
  signIn: string;
  identity: Identity;
  identityLine: string;
  /** A provider's instant, or the date alone a person typed (`shownLapse`, AFK-10616). */
  lapsesAt: string | null;
  checkedAt: string;
  /** What a product may use it for. */
  kinds: ConnectionKind[];
  uses: UseLine[];
  /** Where another of the client's connections has the same name, the words that tell this one apart (AFK-11556), else null. */
  apart?: string | null;
  /** Where nothing else tells it apart, when it was made, which the page words as a day (AFK-11556), else null. */
  apartAt?: string | null;
  /** While something uses it, what Disconnect… gives way to: what uses it and what to do first. */
  inUse: string | null;
  /** A deploy key's connection, over SSH (AFK-9811). */
  deployKey: boolean;
  /** The host key a deploy key's connection pinned, once its Admin confirmed it. */
  hostKey: { type: string; fingerprint: string } | null;
  /** Whether a product may use it to land and import: a git connection (AFK-9811). */
  lands: boolean;
  /** On an installation of afk's GitHub App (AFK-9812): the client's products' repos it reaches that still land by their own remote, for *Land through it*. */
  landable?: { productId: string; productName: string; productSlug: string; repo: string; github: string }[];
}

/** The short name of each repo a scope names: the repo on GitHub, its path elsewhere. */
function repoWords(tool: ConnectionTool, reach: string, scope: string): string {
  const names = placeRepos(scope).map((r) => {
    if (tool !== "git") return r.split("/")[1] ?? r;
    try {
      const path = new URL(r).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
      return githubOwnerOf(reach) ? (path.split("/")[1] ?? path) : path;
    } catch {
      return r;
    }
  });
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** A use's act, in the words afk shows for it: "reads payments-api", "files in project PAY", "writes pages in space PAY". */
export function useWords(tool: ConnectionTool, reach: string, purpose: UsePurpose, scope: string): string {
  const key = scope.split("/")[1] ?? scope;
  if (purpose === "mirror") return `reads ${repoWords(tool, reach, scope)}`;
  if (purpose === "land") return `lands on ${repoWords(tool, reach, scope)}`;
  if (purpose === "import") return `imports ${repoWords(tool, reach, scope)}`;
  if (purpose === "tracker") return tool === "jira" ? `files in project ${key}` : `files in ${repoWords(tool, reach, scope)}`;
  if (purpose === "wiki") return `writes pages in space ${key}`;
  // What every session of the client reads (AFK-9816): a Confluence use's scope is its spaces' keys.
  if (purpose === "read" && tool === "confluence") {
    const keys = scope.split(/[\s,]+/).filter(Boolean);
    return `reads ${keys.length === 1 ? "space" : "spaces"} ${keys.length <= 1 ? (keys[0] ?? "") : `${keys.slice(0, -1).join(", ")} and ${keys[keys.length - 1]}`}`;
  }
  if (purpose === "deliver") return `delivers to ${scope}`;
  // What every session of the client reads of its code (AFK-9815): every repo under the owner, or the repos named.
  if (purpose === "read" && (tool === "git" || tool === "github")) return scope.trim() === "*" ? "reads every repo" : `reads ${repoWords(tool, reach, scope)}`;
  return `${purpose}s ${scope}`;
}

/** What a client's connection can be used for, by its tool: a deploy key reads code for a mirror over SSH (AFK-10066), as a token does over HTTPS; afk's GitHub App lands and imports, and no product picks it for code it reads (AFK-9812). */
function kindsOf(tool: ConnectionTool): ConnectionKind[] {
  if (tool === "vercel" || tool === "github-app") return [];
  return tool === "github" || tool === "github-issues" ? ["code", "tracker"] : [KIND_OF_TOOL[tool]];
}

function toView(row: ConnectionRow, conn?: Pick<ClientConnectionRow, "name">): ConnectionView {
  return {
    id: row.id,
    connectionId: row.connectionId,
    kind: row.kind,
    tool: row.tool,
    toolName: toolNameOf(row.tool, row.reach),
    place: row.place,
    public: row.public,
    identity: row.identity,
    identityLine: identityLine(row.identity),
    lapsesAt: shownLapse(row),
    checkedAt: row.checkedAt,
    connectionName: conn?.name ?? connectionLabel(row.tool, row.reach),
    signIn: signInWords(row.tool, row.identity),
    act: useWords(row.tool, row.reach, PURPOSE_OF_KIND[row.kind], row.place),
    purpose: PURPOSE_OF_KIND[row.kind],
  };
}

/** The line in place of *Disconnect…* while products use a connection, as *Remove…* reads on a model account. */
function inUseLine(lines: UseLine[]): string | null {
  if (lines.length === 0) return null;
  const said = lines.map((l) => `${l.purpose === "read" ? "Every session" : (l.productName ?? "Every product")} ${l.words.replace(/ here$/, "")}`);
  const what = said.length === 1 ? said[0] : `${said.slice(0, -1).join(", ")} and ${said[said.length - 1]}`;
  // A Vercel target's use goes with the target (AFK-9817), which a product's delivery declarations hold.
  if (lines.every((l) => l.purpose === "deliver")) return `${what} through it. Remove ${lines.length === 1 ? "that target" : "those targets"} before you disconnect this one.`;
  // A read use is the client's own, stopped from this connection's ⋯ (AFK-9816).
  const where = lines.every((l) => l.purpose === "read") ? "under Read by every session…" : lines.some((l) => l.purpose === "read") ? "in the product's Settings and under Read by every session…" : "in the product's Settings";
  return `${what} through it. ${lines.length === 1 ? "Stop that use" : "Stop those uses"} ${where} before you disconnect this one.`;
}

/** A client's connections as its Settings show them, each with its uses. */
export async function clientConnectionViews(clientId: string): Promise<ClientConnectionView[]> {
  const [rows, uses, products, targets] = await Promise.all([listClientConnections(clientId), listUses(clientId), listProductsForClient(clientId), listAllDeliveryTargets()]);
  return viewsOf(rows, uses, products, { nothing: await readsNothing(clientId, rows, uses), targets });
}

/**
 * The words for each of a client's code read uses that reaches nothing now
 * (AFK-10360), by the use's id, in place of what it reads: read from every
 * product, and only where the client has such a use.
 */
async function readsNothing(clientId: string, rows: ClientConnectionRow[], uses: UseRow[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const code = uses.flatMap((u) => {
    const row = rows.find((r) => r.id === u.connectionId);
    const reach = u.purpose === "read" && !u.productId && row ? readReach(row, u.scope) : null;
    return reach ? [{ id: u.id, reach }] : [];
  });
  if (!code.length) return out;
  // Every product from the kept reading, since the fence reads other clients' too.
  const products = await listAllProducts();
  const listeners = await clientReadListeners(clientId, products);
  for (const { id, reach } of code) {
    const words = readNothingWords(clientId, reach, products, listeners);
    if (words) out.set(id, words);
  }
  return out;
}

/** A use's words on its connection's row: a publish target's use of afk's GitHub App names the repo it publishes to (AFK-12418), and a publish use says no place (AFK-14487). */
function lineWords(row: Pick<ClientConnectionRow, "tool" | "reach">, u: UseRow, publishes: ReadonlyMap<string, string>): string {
  if (row.tool === "github-app" && u.purpose === "deliver") return `publishes to ${publishes.get(`${u.productId}\0${u.scope}`) ?? u.scope}`;
  // A managed product's artefacts (AFK-14487): the use names the connection alone, so each artefact says where it goes.
  if (u.purpose === "publish") return "publishes artefacts here";
  return useWords(toolForUse(row.tool, KIND_OF_PURPOSE[u.purpose] ?? "code"), row.reach, u.purpose, u.scope);
}

/** Views of connections and their uses, read already: All clients reads every client's at once, and those of no client's (AFK-9811). */
export function viewsOf(
  rows: (ClientConnectionRow | UnclaimedConnectionRow)[],
  uses: UseRow[],
  products: Pick<Product, "id" | "name" | "slug">[],
  read: { nothing?: ReadonlyMap<string, string>; targets?: Pick<DeliveryTarget, "productId" | "name" | "spec">[] } = {},
): ClientConnectionView[] {
  const nothing = read.nothing ?? new Map<string, string>();
  const named = new Map(products.map((p) => [p.id, p]));
  // Where each publish target publishes to, for its use of an installation of afk's GitHub App (AFK-12418).
  const publishes = new Map((read.targets ?? []).flatMap((t) => (t.spec.kind === "publish" ? [[`${t.productId}\0${t.name}`, t.spec.to] as const] : [])));
  const views = rows.map((row) => {
    const lines = uses
      .filter((u) => u.connectionId === row.id)
      .map((u): UseLine => {
        const p = u.productId ? named.get(u.productId) : null;
        return {
          id: u.id,
          productId: u.productId,
          productName: p?.name ?? null,
          productSlug: p?.slug ?? null,
          purpose: u.purpose,
          scope: u.scope,
          words: nothing.get(u.id) ?? lineWords(row, u, publishes),
        };
      });
    return {
      id: row.id,
      clientId: row.clientId,
      tool: row.tool,
      toolName: toolNameOf(row.tool, row.reach),
      reach: row.reach,
      name: row.name ?? connectionLabel(row.tool, row.reach),
      signIn: signInWords(row.tool, row.identity),
      identity: row.identity,
      identityLine: identityLine(row.identity),
      lapsesAt: shownLapse(row),
      checkedAt: row.checkedAt,
      kinds: kindsOf(row.tool),
      uses: lines,
      // A land use serving every product is the connection's own (AFK-9811), and goes with it at Disconnect.
      inUse: inUseLine(lines.filter((l) => l.productId !== null || (l.purpose !== "land" && l.purpose !== "import"))),
      deployKey: row.tool === "git" && isDeployKey(row.reach),
      hostKey: row.hostKey ? pick(keyOfLine(row.hostKey)) : null,
      lands: row.tool === "git",
    };
  });
  const apart = apartWords(rows.map((r, i) => ({ ...views[i], createdAt: r.createdAt })));
  return views.map((v) => ({ ...v, ...(apart.get(v.id) ?? NOT_APART) }));
}

/** What tells a connection from another of its client's of the same name: words, or the instant it was made, which the page words as a day in its reader's zone. */
export interface Apart {
  apart: string | null;
  apartAt: string | null;
}

const NOT_APART: Apart = { apart: null, apartAt: null };

/** What a connection is apart from its name, for telling it from another of that name. */
type Twin = Pick<ClientConnectionView, "id" | "clientId" | "name" | "identityLine"> & { uses: Pick<UseLine, "productName" | "purpose" | "words">[]; createdAt: string };

/** What a connection's uses do, after whose they are: "tarnwell-api reads tarnwell-api, every session reads every repo". */
const usesWords = (t: Twin) => t.uses.map((u) => `${u.productName ?? (u.purpose === "read" ? "every session" : "every product")} ${u.words}`).join(", ");

/**
 * The words that tell apart each of a client's connections sharing a name
 * with another (AFK-11556), by id: its identity line where none of the
 * others' is the same (two tokens, each a person's), else what its uses
 * do where none of the others' do the same, else when it was made, which
 * the page words as a day.
 */
export function apartWords(twins: Twin[]): Map<string, Apart> {
  const out = new Map<string, Apart>();
  const named = (t: Twin) => `${t.clientId}\n${t.name}`;
  for (const t of twins) {
    const others = twins.filter((o) => o.id !== t.id && named(o) === named(t));
    if (!others.length) continue;
    const uses = usesWords(t);
    if (others.every((o) => o.identityLine !== t.identityLine)) out.set(t.id, { apart: t.identityLine, apartAt: null });
    else if (uses && others.every((o) => usesWords(o) !== uses)) out.set(t.id, { apart: uses, apartAt: null });
    else out.set(t.id, { apart: null, apartAt: t.createdAt });
  }
  return out;
}

const pick = (k: HostKey | null) => (k ? { type: k.type, fingerprint: k.fingerprint } : null);

const KIND_WORD: Record<ConnectionKind, string> = { code: "code host", tracker: "tracker", wiki: "wiki", deliver: "Vercel" };

/**
 * The expiry register's entry for a connection's credential: keyed by the
 * tool and its kind, so a renewal updates it. Git over HTTPS's names the
 * token, never whose it is (AFK-9786); the other tools keep the words
 * entries already stored carry.
 */
function expiryKey(tool: ConnectionTool): { service: string; whatLapses: string } {
  const kind = KIND_OF_TOOL[tool];
  if (tool === "git") return { service: TOOLS.git.name, whatLapses: `the token for its ${KIND_WORD[kind]} connection` };
  if (tool === "vercel") return { service: TOOLS.vercel.name, whatLapses: "the token for its Vercel connection" };
  return { service: TOOLS[tool]?.name ?? tool, whatLapses: `afk's key for its ${KIND_WORD[kind]} connection` };
}

/** Whether a connection's credential lapses: afk's reader App's installation never does, nor afk's GitHub App's (AFK-9812), nor afk's Vercel integration's (AFK-9817), nor a deploy key (AFK-9811). */
const lapses = (row: Pick<ClientConnectionRow, "tool" | "identity" | "reach">) =>
  row.tool !== "github" && row.tool !== "github-issues" && row.tool !== "github-app" && row.identity.kind !== "integration" && !(row.tool === "git" && isDeployKey(row.reach));

/**
 * Keep the client's products' expiry registers in step with its
 * connections: a lapsing connection keeps one entry on each product it
 * serves, and one with no use yet, or a use for every product, serves every
 * product of the client. Where two connections of a tool serve one product,
 * its entry carries the sooner date. An entry no connection serves goes.
 * `only` keeps the writes to those products, as a new product's are.
 */
export async function syncExpiries(clientId: string, only?: string[]): Promise<void> {
  const [rows, uses, products] = await Promise.all([listClientConnections(clientId), listUses(clientId), listProductsForClient(clientId)]);
  const live = products.filter((p) => p.status !== "archived");
  const want = new Map<string, Map<string, { service: string; whatLapses: string; expiresAt: string | null }>>();
  for (const row of rows) {
    if (!lapses(row)) continue;
    const mine = uses.filter((u) => u.connectionId === row.id);
    const served = mine.length === 0 || mine.some((u) => u.productId === null) ? live.map((p) => p.id) : [...new Set(mine.map((u) => u.productId!))];
    const key = expiryKey(row.tool);
    const k = `${key.service}\n${key.whatLapses}`;
    for (const productId of served) {
      const entries = want.get(productId) ?? new Map();
      const had = entries.get(k);
      const expiresAt = had ? soonest(had.expiresAt, row.lapsesAt) : row.lapsesAt;
      entries.set(k, { ...key, expiresAt });
      want.set(productId, entries);
    }
  }
  const known = new Set((Object.keys(TOOLS) as ConnectionTool[]).map((t) => expiryKey(t)).map((k) => `${k.service}\n${k.whatLapses}`));
  // One read of the register, and at most three writes, whatever the client's size.
  const all = await listExpiries();
  const deletes: number[] = [];
  const dates: { id: number; expiresAt: string | null }[] = [];
  const adds: { service: string; whatLapses: string; productId: string; expiresAt: string | null }[] = [];
  const same = (a: string | null, b: string | null) => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b));
  for (const product of live.filter((p) => !only || only.includes(p.id))) {
    const entries = want.get(product.id) ?? new Map();
    const stored = all.filter((e) => e.productId === product.id);
    for (const e of stored) {
      const k = `${e.service}\n${e.whatLapses}`;
      if (known.has(k) && !entries.has(k)) deletes.push(e.id);
    }
    for (const [k, entry] of entries) {
      const had = stored.find((e) => `${e.service}\n${e.whatLapses}` === k);
      if (!had) adds.push({ ...entry, productId: product.id });
      else if (!same(had.expiresAt, entry.expiresAt)) dates.push({ id: had.id, expiresAt: entry.expiresAt });
    }
  }
  await writeExpiries({ deletes, dates, adds });
}

/** Release the Vercel installation whose token a disconnected connection kept. */
async function releaseVercelOf(connectionId: string): Promise<void> {
  const inst = await vercelInstallationOf(connectionId);
  if (inst) await releaseVercelInstallation(inst.teamId, inst.clientId);
}

function soonest(a: string | null, b: string | null): string | null {
  if (!a || !b) return a ?? b;
  return a < b ? a : b;
}

/** Refuses a connection that isn't this client's, without naming whose it is. */
async function clientsConnection(clientId: string, connectionId: string): Promise<ClientConnectionRow> {
  const row = await getConnection(connectionId);
  if (!row || row.clientId !== clientId) throw new ConnectionRefused("No such connection on this client.");
  return row;
}

/**
 * Write a client's connection that passed its check: the credential under
 * a new id, then the row, which replaces `replacing` (a Change, or Check
 * again) only while it still stands, its uses moving with it. Exactly the
 * replaced connection's key is dropped once the new one stands.
 */
async function writeConnection(
  clientId: string,
  tool: ConnectionTool,
  reach: string,
  checked: CheckFound,
  credential: Record<string, string>,
  replacing?: ClientConnectionRow,
  hostKey?: string | null,
  fixture?: boolean,
): Promise<ClientConnectionRow> {
  const installationId = checked.bound?.installationId ?? null;
  // A claim this write made goes again where no connection ends up bound to it.
  const release = async () => {
    if (installationId !== null && installationId !== replacing?.installationId) await releaseGitHubInstallation(installationId).catch(() => {});
  };
  const id = randomUUID();
  let credentialRef: string;
  try {
    credentialRef = await writeConnectionCredential(clientId, id, checked.bound?.credential ?? credential);
  } catch (e) {
    await release();
    throw e;
  }
  let put;
  try {
    put = await putConnection(
      { id, clientId, tool, reach, identity: checked.identity, credentialRef, lapsesAt: checked.lapsesAt, ...(checked.lapseTyped ? { lapseTyped: true } : {}), installationId, ...(hostKey !== undefined ? { hostKey } : {}), ...(fixture !== undefined ? { fixture } : {}) },
      replacing?.id,
    );
  } catch (e) {
    await dropConnectionCredential(credentialRef).catch(() => {});
    await release();
    // Another write took the team between the check and this one (AFK-9817): refused in the check's own words.
    if (e instanceof VercelTeamHeld) {
      throw new ConnectionRefused(e.clientId === clientId ? vercelTeamHeld((await getClient(clientId))?.name ?? "This client", e.team) : otherClient(e.team));
    }
    throw e;
  }
  if (!put) {
    await dropConnectionCredential(credentialRef).catch(() => {});
    await release();
    throw new ConnectionRefused("That connection was disconnected or replaced meanwhile, so nothing was changed.");
  }
  if (put.replaced) {
    if (put.replaced.installationId !== null && put.replaced.installationId !== put.row.installationId) await releaseGitHubInstallation(put.replaced.installationId);
    await dropConnectionCredential(put.replaced.credentialRef);
  }
  await syncExpiries(clientId);
  return put.row;
}

/** Read a client's new connection from a request body: `{ tool, reach, credential, lapsesAt? }`. */
export function readReachInput(body: unknown): ReachInput {
  const b = (body ?? {}) as Record<string, unknown>;
  return {
    tool: b.tool as ConnectionTool,
    reach: typeof b.reach === "string" ? b.reach : "",
    credential: readPastedKey(b.credential),
    lapsesAt: typeof b.lapsesAt === "string" && b.lapsesAt.trim() ? b.lapsesAt : null,
    ...(typeof b.hostKey === "string" && b.hostKey.trim() ? { hostKey: b.hostKey } : {}),
  };
}

/**
 * Connect a new connection at a client: checked again here, whatever the
 * dialog's Check showed. A deploy key's host key the Admin confirmed in the
 * dialog is pinned only where a fresh scan still shows it (AFK-9811). An
 * installation of afk's reader App the client already has a connection to
 * replaces that connection, bound to the repos of both (AFK-11556), and
 * the row says what it folded in, for the record.
 */
export async function connectClient(clientId: string, input: ReachInput, connecting: Omit<Connecting, "consume" | "clientId">): Promise<ClientConnectionRow & { folded?: Folded }> {
  const checked = await checkClientConnection(input, { ...connecting, clientId, consume: true });
  if (input.tool === "vercel") await refuseVercelTeamHeld(clientId, checked.place);
  // A connection to this machine is a fixture, which only an Admin at All clients names (AFK-9808's term 4): only its git calls skip the host check.
  const fixture = connecting.fixtures === true && input.tool === "git" && loopbackReach(checked.place);
  const hostKey = input.hostKey && input.tool === "git" && isDeployKey(checked.place) ? await confirmedKey(checked.place, input.hostKey, fixture) : undefined;
  // An installation the client holds through that App already is written into the connection that holds it (AFK-11556).
  const held = await heldInstallation(clientId, input.tool, checked);
  const credential = input.tool === "git" && isDeployKey(checked.place) ? { privateKey: readDeployKey(input.credential) } : input.credential;
  const row = await writeConnection(clientId, input.tool, checked.place, held.checked, credential, held.row, hostKey, fixture);
  // A Vercel team or an installation of afk's GitHub App serves the targets that name it from here (AFK-9817, AFK-12418).
  await writeDeliverUses(clientId);
  // An installation of afk's GitHub App puts its owner among those afk reads repos on (AFK-9812): a look answers from the reading held, stale, while a fresh one lists its repos (AFK-12686).
  if (row.tool === "github-app") rereadInstallations({ app: await readAppReady() });
  return Object.assign(row, held.folded);
}

/**
 * The connection afk's Vercel integration's installation keeps its token in
 * (AFK-9817): written once the callback has traded the code, as afk's own
 * identity, with nothing to renew. An installation made again replaces the
 * connection its last one wrote, its uses moving with it; a token connection
 * of the client's to the team is refused, and so is another client's.
 */
export async function connectVercelInstallation(
  clientId: string,
  i: { token: string; teamId: string; teamSlug: string; integration: string; replacing: string | null },
): Promise<ClientConnectionRow> {
  const held = (await listAllConnections()).filter((c) => c.tool === "vercel" && c.reach === i.teamSlug && c.id !== i.replacing);
  if (held.some((c) => c.clientId !== clientId)) throw new ConnectionRefused(otherClient(i.teamSlug));
  if (held.length) throw new ConnectionRefused(vercelTeamHeld((await getClient(clientId))?.name ?? "This client", i.teamSlug));
  const replacing = i.replacing ? await getConnection(i.replacing) : null;
  // The token alone, as a delivery secret held it (AFK-7112): the installation's row keeps the team's id.
  const credential = { token: i.token };
  const checked: CheckFound = {
    place: i.teamSlug,
    identity: { kind: "integration", name: i.integration },
    lapsesAt: null,
    public: false,
    lapses: false,
    bound: { credential, installationId: null },
    bindOwed: false,
  };
  const row = await writeConnection(clientId, "vercel", i.teamSlug, checked, credential, replacing && replacing.clientId === clientId ? replacing : undefined);
  await writeDeliverUses(clientId);
  return row;
}

/** The refusal where an installation of one of afk's Apps serves another client, which never names it (AFK-9808's term 3). */
export const APP_HELD = "That installation of afk's GitHub App is held by another client, so afk can't use it here.";

/**
 * The connection an installation of afk's GitHub App becomes for a client
 * (AFK-9812): *Give to a client…* at All clients, an Admin at All clients'
 * act alone (AFK-9808's term 2), with no uses, so nothing lands through it
 * until the client's Admin presses *Land through it*. The installation is
 * claimed for the client first, and refused where another client holds it.
 */
export async function connectAppInstallation(clientId: string, inst: { installationId: number; owner: string }, slug: string): Promise<ClientConnectionRow> {
  const holder = await claimGitHubInstallation(inst.installationId, clientId, inst.owner);
  if (holder !== clientId) throw new ConnectionRefused(APP_HELD);
  const credential = { installationId: String(inst.installationId), owner: inst.owner };
  const checked: CheckFound = {
    place: inst.owner,
    identity: { kind: "app", name: slug },
    lapsesAt: null,
    public: false,
    lapses: false,
    bound: { credential, installationId: inst.installationId },
    bindOwed: false,
  };
  const row = await writeConnection(clientId, "github-app", inst.owner, checked, credential);
  // A publish target naming the owner delivers through it from here (AFK-12418).
  await writeDeliverUses(clientId);
  return row;
}

/** The refusal where the client already has a connection to that Vercel team (the words table of AFK-9817). */
export const vercelTeamHeld = (client: string, team: string) => `${client} already has a connection to Vercel team ${team}. Change that one instead.`;
/** The refusal where another client's connection or installation reaches that Vercel team: one team serves one client. Vercel's callback says it too. */
export const otherClient = (team: string) => `Vercel team ${team} is connected to another client in afk, so nothing was kept.`;

/**
 * Refuses a Vercel team one of the client's connections already reaches,
 * and one another client's does (AFK-9817): a product's Vercel target goes
 * through the one connection to its team.
 */
export async function refuseVercelTeamHeld(clientId: string, team: string): Promise<void> {
  const held = (await listAllConnections()).filter((c) => c.tool === "vercel" && c.reach === team);
  if (held.some((c) => c.clientId !== clientId)) throw new ConnectionRefused(otherClient(team));
  if (held.length) throw new ConnectionRefused(vercelTeamHeld((await getClient(clientId))?.name ?? "This client", team));
}

/**
 * Change a client's connection: its credential, its lapse date, or neither,
 * which is *Check*: the credential afk holds asked again. Every use is held
 * to the same reach, which a change never moves.
 */
export async function changeClientConnection(
  clientId: string,
  connectionId: string,
  patch: { credential?: Record<string, string> | null; lapsesAt?: string | null },
  connecting: Omit<Connecting, "consume" | "clientId" | "held">,
): Promise<ClientConnectionRow> {
  const row = await clientsConnection(clientId, connectionId);
  if (row.tool === "vercel" && row.identity.kind === "integration") return checkVercelInstallation(clientId, row);
  const held = !patch.credential;
  const credential = patch.credential ?? (await readConnectionCredential(row.credentialRef));
  const input: ReachInput = { tool: row.tool, reach: row.reach, credential, lapsesAt: patch.lapsesAt !== undefined ? patch.lapsesAt : shownLapse(row) };
  // A fixture an Admin at All clients made stays one, whoever checks it again.
  const checked = await checkClientConnection(input, { ...connecting, fixtures: connecting.fixtures === true || row.fixture, clientId, consume: true, held });
  const written = await writeConnection(clientId, row.tool, row.reach, checked, row.tool === "git" && isDeployKey(row.reach) ? { privateKey: readDeployKey(credential) } : credential, row);
  // A deploy key's Check shows the keys its host shows now, against the one pinned (AFK-9811).
  return checked.hostKeys ? Object.assign(written, { hostKeys: checked.hostKeys }) : written;
}

/** Whether a connection's reach is this machine, by its literal name or address. */
function loopbackReach(reach: string): boolean {
  const at = reachHostOf(reach);
  return !!at && LOOPBACK_HOST.test(at.host);
}

/** What a deploy key's Check found of its host's keys, for its row: the keys, and whether the pinned one is among them. */
export function hostKeyCheck(row: Pick<ClientConnectionRow, "hostKey">, keys: HostKey[]): { keys: { type: string; fingerprint: string; line: string }[]; pinned: "none" | "matches" | "changed" } {
  return { keys: keys.map((k) => ({ type: k.type, fingerprint: k.fingerprint, line: k.line })), pinned: pinState(row.hostKey, keys) };
}

/**
 * *Confirm this key* on a deploy key's row (AFK-9811): the line the
 * client's Admin compared, pinned only where a fresh scan of the host, at
 * the address checked, still shows it. Nothing is fetched or pushed through
 * the connection before. `clientId` null confirms one of no client's, an
 * Admin at All clients' act.
 */
export async function confirmHostKey(clientId: string | null, connectionId: string, line: string): Promise<ClientConnectionRow> {
  const row = clientId ? await clientsConnection(clientId, connectionId) : await getUnclaimed(connectionId);
  if (!row) throw new ConnectionRefused("No such connection.");
  if (row.tool !== "git" || !isDeployKey(row.reach)) throw new ConnectionRefused("Only a deploy key's host has a key to confirm.");
  const pinned = await setHostKey(connectionId, clientId, await confirmedKey(row.reach, line, row.fixture));
  if (!pinned) throw new ConnectionRefused("That connection was disconnected or given away meanwhile, so nothing was pinned.");
  return pinned;
}

/**
 * *Check* on afk's Vercel integration's installation (AFK-9817): its team
 * read again with its token, and written as it stands, stamped as checked
 * now. It takes no new key: an installation is made again from Vercel.
 */
async function checkVercelInstallation(clientId: string, row: ClientConnectionRow): Promise<ClientConnectionRow> {
  const inst = await vercelInstallationOf(row.id);
  if (!inst) throw new ConnectionRefused("afk holds no installation for this connection. Install afk's Vercel integration again from + Connection › Vercel.");
  const credential = await readConnectionCredential(row.credentialRef);
  const team = await readVercelTeam(vercelTokenOf(credential), inst.teamId);
  if (team !== row.reach) throw new ConnectionRefused(`Vercel calls this team ${team} now, not ${row.reach}. Install afk's Vercel integration again from + Connection › Vercel.`);
  const checked: CheckFound = { place: team, identity: row.identity, lapsesAt: null, public: false, lapses: false, bound: { credential, installationId: null }, bindOwed: false };
  const written = await writeConnection(clientId, "vercel", row.reach, checked, credential, row);
  await linkVercelConnection(inst.teamId, written.id);
  return written;
}

/** Rename a client's connection; an empty name puts back its place and tool. */
export async function renameClientConnection(clientId: string, connectionId: string, name: string): Promise<ClientConnectionRow> {
  await clientsConnection(clientId, connectionId);
  const trimmed = name.trim().slice(0, 120);
  const row = await renameConnection(connectionId, trimmed || null);
  if (!row) throw new ConnectionRefused("That connection was disconnected meanwhile.");
  return row;
}

/**
 * Disconnect a client's connection, only while nothing uses it: the row,
 * its credential and its expiry entries go. Refuses, naming what uses it,
 * while a use stands. False where there was none.
 */
export async function disconnectClient(clientId: string, connectionId: string): Promise<boolean> {
  const row = await getConnection(connectionId);
  if (!row || row.clientId !== clientId) return false;
  const gone = await deleteConnection(row.id);
  if (gone === "used") {
    const view = (await clientConnectionViews(clientId)).find((v) => v.id === row.id);
    throw new ConnectionRefused(view?.inUse ?? "Something still uses this connection: stop that use first.");
  }
  if (!gone) return false;
  await dropConnectionCredential(gone.credentialRef);
  // Freed once no connection is bound to it: bound again only through the checked flow.
  if (gone.installationId !== null) await releaseGitHubInstallation(gone.installationId);
  // A Vercel team's installation goes with the connection that kept its token (AFK-9817): installed again through Connect.
  if (gone.tool === "vercel") await releaseVercelOf(gone.id);
  await syncExpiries(clientId);
  return true;
}

/**
 * Check a use before anything is written (New product's *Where it lives*):
 * the connection must be the client's, and the scope inside its reach,
 * outside the fence and readable with its credential.
 */
export async function checkClientUse(clientId: string, connectionId: string, use: UseInput, fixtures = false): Promise<{ tool: ConnectionTool; place: string; public: boolean; line: string; connection: ClientConnectionRow }> {
  const conn = await clientsConnection(clientId, connectionId);
  const found = await checkUse(conn, await readConnectionCredential(conn.credentialRef), use, fixtures);
  return { ...found, connection: conn, line: useCheckLine(conn, found.tool, found.place) };
}

/** What a use's check says once it passes: who afk is there, and what it reaches. */
function useCheckLine(conn: ClientConnectionRow, tool: ConnectionTool, place: string): string {
  if (conn.tool === "github" || conn.tool === "github-issues") return `afk's reader App can ${tool === "github-issues" ? "keep issues in" : "read"} ${place}, and nothing else.`;
  // A deploy key's read held its host to the key its Admin confirmed (AFK-10066).
  if (conn.identity.kind === "key") return `Read with the deploy key, from ${conn.identity.name} showing the host key afk pinned.`;
  const who = conn.identity.kind === "unnamed" ? `Read with ${identityLine(conn.identity).replace(/^A /, "a ")}` : `Signed in as ${identityLine(conn.identity)}`;
  return `${who}.`;
}

/**
 * Use one of the client's connections for a product's code host, tracker
 * or wiki, replacing the use of that kind it has, or `replacing` (a Change
 * of the use's place). Checked here whatever a form showed.
 */
export async function useConnection(product: Product, connectionId: string, use: UseInput, replacing?: string, fixtures = false): Promise<ConnectionView> {
  return writeUse(product, connectionId, use, { replacing, fixtures });
}

/** Who a proof's steps' use is written as (AFK-13709): `by`, "a proof's steps · <ref>", and `own`, the mark of every use the steps added. */
export type StepsMark = { by: string; own: string };

/**
 * A proof's steps' use of one of the client's connections (AFK-13709, the
 * Security standard's *Staging, promotion and rollback*): checked as a
 * person's is, inside the connection's reach and outside the fence, written
 * marked `by`, and in place only of a use the steps added, `replacing` or
 * the product's use of that kind. A person's use stands, and is refused.
 */
export async function useConnectionAsSteps(product: Product, connectionId: string, use: UseInput, steps: StepsMark & { replacing?: string }): Promise<ConnectionView> {
  return writeUse(product, connectionId, use, { replacing: steps.replacing, steps });
}

/** {@link useConnection}'s write, and a proof's steps' where `steps` marks it. */
async function writeUse(product: Product, connectionId: string, use: UseInput, how: { replacing?: string; fixtures?: boolean; steps?: StepsMark }): Promise<ConnectionView> {
  requireUnmanaged(product);
  const { replacing, steps } = how;
  const checked = await checkClientUse(product.clientId, connectionId, use, how.fixtures);
  // A Change keeps the use's id, which linked issues name it by (AFK-2656).
  const write = { id: replacing ?? randomUUID(), connectionId, productId: product.id, purpose: PURPOSE_OF_KIND[use.kind], scope: checked.place, public: checked.public, addedBy: steps?.by };
  const put = steps ? await putUse(write, replacing, steps.own) : await putUse(write, replacing);
  if (!put) throw new ConnectionRefused("That connection or use was taken away meanwhile, so nothing was changed.");
  if ("kept" in put) throw new ConnectionRefused(`${product.name}'s ${use.kind} use is a person's, which a proof's steps never replace or change.`);
  await syncExpiries(product.clientId);
  const view = (await connectionViews(product.id)).find((v) => v.id === put.row.id);
  if (!view) throw new ConnectionRefused("That use was stopped meanwhile.");
  return view;
}

/** Change a use: its place or its public mark, through the connection it has. */
export async function changeUse(product: Product, useId: string, patch: { place?: string; public?: boolean }, fixtures = false): Promise<ConnectionView> {
  const use = await getUse(useId);
  if (!use || use.productId !== product.id) throw new ConnectionRefused("No such use on this product.");
  const kind = KIND_OF_PURPOSE[use.purpose];
  if (!kind) throw new ConnectionRefused("That use isn't one a product changes here.");
  return useConnection(product, use.connectionId, { kind, place: patch.place ?? use.scope, public: patch.public ?? use.public }, use.id, fixtures);
}

/** A proof's steps stop a use they added (AFK-13709), in the delete itself; null where the product has no such use of the steps'. */
export async function stopUseAsSteps(product: Product, useId: string, own: string): Promise<UseRow | null> {
  const use = await getUse(useId);
  if (!use || use.productId !== product.id) return null;
  const gone = await deleteOwnUse(use.id, own);
  if (gone) await syncExpiries(product.clientId);
  return gone;
}

/** Stop a product's use of a connection: the connection stays the client's. False where there was none. */
export async function stopUse(product: Product, useId: string): Promise<UseRow | null> {
  const use = await getUse(useId);
  if (!use || use.productId !== product.id) return null;
  const gone = await deleteUse(use.id);
  if (gone) await syncExpiries(product.clientId);
  return gone;
}

/** Refuses a product afk manages: its uses arrive with the parts that add land and import (AFK-9810). */
function requireUnmanaged(product: Product): void {
  if (product.managed !== false) throw new ConnectionRefused(`${product.name} is a product afk runs: what it can use a connection for comes later, and afk lands into its own repos meanwhile.`);
}

/**
 * Connect a product's tool in one step, as a connection of its client's
 * with one use (what the move made of every product's connection, and what
 * tests and the action budgets stand on): the place names the scope, and
 * the reach is read from it.
 */
export async function connect(
  product: Product,
  input: ConnectionInput,
  _found?: CheckFound,
  replacing?: string,
  personId: string | null = null,
  held = false,
  fixtures = false,
): Promise<ConnectionView> {
  requireUnmanaged(product);
  const checked = await checkConnection(input, { clientId: product.clientId, personId, consume: true, held, fixtures });
  const reach = reachOf(input.tool, checked.place);
  const conn = await writeConnection(product.clientId, input.tool === "github-issues" ? "github" : input.tool, reach, checked, input.credential);
  const put = await putUse({ id: randomUUID(), connectionId: conn.id, productId: product.id, purpose: PURPOSE_OF_KIND[input.kind], scope: checked.place, public: checked.public }, replacing);
  if (!put) throw new ConnectionRefused("That connection was disconnected or replaced meanwhile, so nothing was changed.");
  await syncExpiries(product.clientId);
  return (await connectionViews(product.id)).find((v) => v.id === put.row.id)!;
}

/** A product's uses as its pages show them. */
export async function connectionViews(productId: string): Promise<ConnectionView[]> {
  const product = await getProduct(productId);
  const [rows, lands, publish] = await Promise.all([listConnections(productId), product ? listLandUses(product.clientId, productId) : [], publishUseOf(productId)]);
  if ([...rows, ...lands].length === 0 && !publish) return [];
  const names = new Map((product ? await listClientConnections(product.clientId) : []).map((c) => [c.id, c]));
  return [
    ...lands.map((u) => landView(u)),
    ...(publish ? [publishView(publish.use, publish.connection)] : []),
    ...(await Promise.all(
      rows.map(async (row) => ({
        ...toView(row, names.get(row.connectionId) ?? undefined),
        ...(row.kind === "code" && product ? { mirrors: await mirrorViews({ slug: product.slug }, row.place) } : {}),
      })),
    )),
  ];
}

/** A land or import use as a product's Settings show it (AFK-9811): one serving every product is set at the client. */
function landView(u: LandUseRow): ConnectionView {
  const c = u.connection;
  return {
    id: u.useId,
    connectionId: c.id,
    kind: "code",
    tool: c.tool,
    toolName: toolNameOf(c.tool, c.reach),
    place: u.scope,
    public: false,
    identity: c.identity,
    identityLine: identityLine(c.identity),
    lapsesAt: shownLapse(c),
    checkedAt: c.checkedAt,
    connectionName: c.name ?? connectionLabel(c.tool, c.reach),
    signIn: signInWords(c.tool, c.identity),
    act: useWords(c.tool, c.reach, u.purpose, u.scope),
    purpose: u.purpose,
    ...(u.productId === null ? { everyProduct: true } : {}),
  };
}

/** The use a managed product publishes its artefacts through (AFK-14487), as its Settings show it: the connection's site, which each artefact's place is on. */
function publishView(u: UseRow, c: ClientConnectionRow): ConnectionView {
  return {
    id: u.id,
    connectionId: c.id,
    kind: "wiki",
    tool: c.tool,
    toolName: toolNameOf(c.tool, c.reach),
    place: u.scope,
    public: false,
    identity: c.identity,
    identityLine: identityLine(c.identity),
    lapsesAt: shownLapse(c),
    checkedAt: c.checkedAt,
    connectionName: c.name ?? connectionLabel(c.tool, c.reach),
    signIn: signInWords(c.tool, c.identity),
    act: `publishes artefacts to ${c.reach}`,
    purpose: "publish",
  };
}

/** Read a managed product's publish use from a request body (AFK-14487): `{ purpose: "publish", connectionId }`. */
export function readPublishInput(body: unknown): { connectionId: string } | null {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.purpose !== "publish") return null;
  return { connectionId: typeof b.connectionId === "string" ? b.connectionId : "" };
}

/**
 * *Publishes artefacts* in a managed product's *+ Use a connection*
 * (AFK-14487, the Security standard's *Routes*, an artefact's publishing):
 * one of the client's Confluence connections, named alone, so its scope is
 * the connection's site and each artefact records its own place on it. It
 * replaces the product's use of that purpose, which it hands back as
 * `replaced` for the record of before and after. Who may set it, the
 * client's Admin or an Admin at All clients, is the route's to hold.
 * A proof's steps' use (`steps`, AFK-14488) is marked as theirs, goes only
 * through a connection on the fixture Atlassian site `steps.site`, and
 * replaces only a use the steps added: a person's stands, and is refused.
 */
export async function useForPublishing(product: Product, connectionId: string, steps?: StepsMark & { site: string }): Promise<{ view: ConnectionView; replaced: UseRow | null }> {
  if (product.managed === false) throw new ConnectionRefused(`${product.name} is a product another team runs: afk publishes only a managed product's artefacts.`);
  const conn = await publishingConnection(product.clientId, connectionId, steps?.site);
  const write = { id: randomUUID(), connectionId, productId: product.id, purpose: "publish" as const, scope: conn.reach, public: false, addedBy: steps?.by };
  const put = steps ? await putUse(write, undefined, steps.own) : await putUse(write);
  if (!put) throw new ConnectionRefused("That connection was disconnected meanwhile, so nothing was changed.");
  if ("kept" in put) throw new ConnectionRefused(`${product.name}'s publish use is a person's, which a proof's steps never replace.`);
  const view = (await connectionViews(product.id)).find((v) => v.id === put.row.id);
  if (!view) throw new ConnectionRefused("That use was stopped meanwhile.");
  return { view, replaced: put.replaced };
}

/** The client's Confluence connection a publish use goes through; on `site`, a proof's steps' fixture Atlassian site, only one that reaches it (AFK-14488). */
async function publishingConnection(clientId: string, connectionId: string, site?: string): Promise<ClientConnectionRow> {
  const conn = await clientsConnection(clientId, connectionId);
  const named = conn.name ?? connectionLabel(conn.tool, conn.reach);
  if (conn.tool !== "confluence") throw new ConnectionRefused(`${named} isn't a Confluence connection: choose one of the client's Confluence connections.`);
  if (site !== undefined && conn.reach.toLowerCase() !== site) throw new ConnectionRefused(`${named} isn't on ${site}, the fixture Atlassian site, so a proof's steps never publish through it.`);
  return conn;
}

/** Read a managed product's land or import use from a request body (AFK-9811): `{ connectionId, purpose, repos }`, the repos by name. */
export function readLandInput(body: unknown): { connectionId: string; purpose: "land" | "import"; repos: string[] } | null {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.purpose !== "land" && b.purpose !== "import") return null;
  return {
    connectionId: typeof b.connectionId === "string" ? b.connectionId : "",
    purpose: b.purpose,
    repos: Array.isArray(b.repos) ? b.repos.filter((r): r is string => typeof r === "string") : [],
  };
}

/**
 * *+ Use a connection* on a managed product (AFK-9811): one of the client's
 * git connections, to land some of the product's repos (pushing main there
 * after each landing, and cloning through it at add_repo), or only to
 * import them. AFK-9808's terms: the connection is this client's (term 1)
 * and each repo this product's own (term 2); each remote lies on the
 * connection's host and outside the fence (term 7), over HTTPS for a token
 * and SSH for a deploy key, and the host passes its check now (term 4), as
 * it does at every connect. A repo another use of the product already lands
 * is refused, so one route reads it.
 */
export async function useForLanding(product: Product, connectionId: string, purpose: "land" | "import", repoNames: string[], fixtures = false): Promise<ConnectionView> {
  if (product.managed === false) throw new ConnectionRefused(`${product.name} is a product another team runs: afk never lands into it.`);
  const conn = await clientsConnection(product.clientId, connectionId);
  if (conn.tool !== "git") throw new ConnectionRefused(`${conn.name ?? connectionLabel(conn.tool, conn.reach)} can't land or import: choose a token or a deploy key on a git host.`);
  const names = [...new Set(repoNames.map((r) => r.trim()).filter(Boolean))];
  if (names.length === 0) throw new ConnectionRefused("Choose at least one of the product's repos.");
  const at = reachHostOf(conn.reach)!;
  const urls: string[] = [];
  for (const name of names) {
    const repo = product.repos.find((r) => r.name === name);
    if (!repo) throw new ConnectionRefused(`${product.name} has no repo ${name}.`);
    const remote = remoteOf(repo.remoteUrl);
    const url = repo.remoteUrl ? scopeUrlOf(repo.remoteUrl) : null;
    if (!remote || !url) throw new ConnectionRefused(`${name} has no remote yet, so there is nothing to ${purpose} it from.`);
    if (remote.host !== at.host) throw new ConnectionRefused(`${name}'s remote isn't on ${at.host}, which this connection reaches, so afk won't use it there.`);
    const route = { kind: at.kind, pin: conn.hostKey, host: at.host, clientName: "", fixture: conn.fixture } as HostRoute;
    const why = unreachable(route, remote);
    if (why && !/isn't pinned yet/.test(why)) throw new ConnectionRefused(`afk can't reach ${name} through this connection: ${why}.`);
    if (remote.transport === "http" && !fixtures) throw new ConnectionRefused("afk sends a credential over HTTPS or SSH only. A plain-HTTP fixture on this machine is an Admin at All clients' to add.");
    await checkRouteHost(route, remote);
    urls.push(url);
  }
  await refuseFenced(product.clientId, "git", urls.join(", "));
  const others = (await listLandUses(product.clientId, product.id)).filter((u) => u.productId === product.id && u.purpose === "land");
  if (purpose === "land") {
    const taken = urls.find((u) => others.some((o) => o.scope.split(/[\s,]+/).includes(u)));
    if (taken) throw new ConnectionRefused(`${product.name} already lands ${taken} through a connection: stop that use first.`);
  }
  const put = await putUse({ id: randomUUID(), connectionId, productId: product.id, purpose, scope: urls.join(", "), public: false });
  if (!put) throw new ConnectionRefused("That connection was disconnected meanwhile, so nothing was changed.");
  const view = (await connectionViews(product.id)).find((v) => v.id === put.row.id);
  if (!view) throw new ConnectionRefused("That use was stopped meanwhile.");
  return view;
}

/** The connections of no client's (AFK-9811), as All clients shows them under *No client's yet*. */
export async function unclaimedViews(): Promise<ClientConnectionView[]> {
  const { rows, uses } = await listUnclaimed();
  return viewsOf(rows, uses, []);
}

/**
 * *Give to a client…* (AFK-9811), an Admin at All clients' act alone
 * (AFK-9808's term 2): a connection of no client's becomes the client's,
 * its key moved to the client's path and the one at no client's dropped
 * once the connection stands there. Its uses go with it.
 */
export async function giveToClient(connectionId: string, clientId: string): Promise<ClientConnectionRow> {
  const row = await getUnclaimed(connectionId);
  if (!row) throw new ConnectionRefused("That connection is a client's already, or gone.");
  const credentialRef = await writeConnectionCredential(clientId, connectionId, await readConnectionCredential(row.credentialRef));
  const given = await giveConnection(connectionId, clientId, credentialRef);
  if (!given) {
    await dropConnectionCredential(credentialRef).catch(() => {});
    throw new ConnectionRefused("That connection was given to a client meanwhile, so nothing was changed.");
  }
  await dropConnectionCredential(row.credentialRef);
  // An installation of afk's GitHub App on the owner a publish target names serves it from here (AFK-12418).
  if (given.tool === "github-app") await writeDeliverUses(clientId);
  await syncExpiries(clientId);
  return given;
}

/** What a product's Settings shows of its client's connections: each, and what it can be used for, to pick from. */
export async function connectionChoices(
  clientId: string,
): Promise<({ id: string; name: string; signIn: string; tool: ConnectionTool; reach: string; kinds: ConnectionKind[]; lands: boolean; identityLine: string } & Apart)[]> {
  const rows = await listClientConnections(clientId);
  const choices = rows.map((c) => ({
    id: c.id,
    name: c.name ?? connectionLabel(c.tool, c.reach),
    signIn: signInWords(c.tool, c.identity),
    tool: c.tool,
    reach: c.reach,
    kinds: kindsOf(c.tool),
    lands: c.tool === "git",
    identityLine: identityLine(c.identity),
    ...NOT_APART,
  }));
  // Only where two share a name are their uses read, to tell them apart (AFK-11556).
  if (new Set(choices.map((c) => c.name)).size === choices.length) return choices;
  const apart = new Map(viewsOf(rows, await listUses(clientId), await listProductsForClient(clientId)).map((v) => [v.id, { apart: v.apart ?? null, apartAt: v.apartAt ?? null }]));
  return choices.map((c) => ({ ...c, ...(apart.get(c.id) ?? NOT_APART) }));
}

/** Read a use from a request body: `{ connectionId, kind, place, public? }`. */
export function readUseInput(body: unknown): { connectionId: string; use: UseInput } {
  const b = (body ?? {}) as Record<string, unknown>;
  return {
    connectionId: typeof b.connectionId === "string" ? b.connectionId : "",
    use: { kind: b.kind as ConnectionKind, place: typeof b.place === "string" ? b.place : "", public: b.public === true },
  };
}

/**
 * Read a connection's input from a request body: `{ kind, tool, place,
 * public?, credential, lapsesAt? }`, the credential pasted text or a JSON
 * object's fields, as a delivery secret's paste is read.
 */
export function readConnectionInput(body: unknown): ConnectionInput {
  const b = (body ?? {}) as Record<string, unknown>;
  return {
    kind: b.kind as ConnectionKind,
    tool: b.tool as ConnectionTool,
    place: typeof b.place === "string" ? b.place : "",
    public: b.public === true,
    credential: readPastedKey(b.credential),
    lapsesAt: typeof b.lapsesAt === "string" && b.lapsesAt.trim() ? b.lapsesAt : null,
  };
}

/** A pasted key: a JSON object's string fields, or the text as `value`. */
export function readPastedKey(pasted: unknown): Record<string, string> {
  if (typeof pasted !== "string") return {};
  const text = pasted.trim();
  if (text.length > 64 * 1024) throw new ConnectionRefused("That key is longer than 64 KB.");
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    }
  } catch {}
  return text ? { value: text } : {};
}
