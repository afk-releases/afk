import { readFileSync } from "node:fs";
import { caFetch } from "../ca-fetch";
import { kube, ownNamespace } from "../cells/kube";
import { mintCellJwt } from "../cells/openbao-jwt";

/**
 * How afk's server writes what a cell's egress gateway injects (AFK-1000):
 * through the hub's own `jwt-cells` mount, which already trusts the hub's
 * cells key, with a JWT for one client and the purpose `gateway-writer`.
 * That role writes `gateway/<scope>/clients/<client>/*` for the client the
 * JWT names, and reads nothing. So writing needs no OpenBao identity of the
 * server's own (a fixture hub has none), and each write's token reaches
 * only its own client's path. `deploy/hub/openbao/cells.py` makes the role.
 *
 * The hub reaches its OpenBao in its own cluster, at `AFK_CELLS_OPENBAO_ADDR`:
 * over https on a hub with an internal CA (AFK-1063), whose certificate is
 * checked against `AFK_CELLS_OPENBAO_CA_FILE` and the address's host.
 *
 * A hub with no OpenBao (afk-integration's, AFK-1507) names instead, in
 * `AFK_GATEWAY_SECRET`, the Secret its slim cell's gateway mounts, in the
 * server's own namespace inside their virtual cluster: it writes each value
 * there under the key the orders name it by, and no ExternalSecret gathers
 * it. Its service account may change that one Secret and read no other.
 */

function defaultFetch(env: Record<string, string | undefined> = process.env): typeof fetch {
  const file = env.AFK_CELLS_OPENBAO_CA_FILE?.trim();
  return file ? caFetch(readFileSync(/*turbopackIgnore: true*/ file, "utf8")) : (...a) => fetch(...a);
}

let fetchImpl: typeof fetch | null = null;

export function setGatewayWriterFetchForTests(impl: typeof fetch | null): void {
  fetchImpl = impl;
}

export function gatewayWriterAddr(env: Record<string, string | undefined> = process.env): string | null {
  return env.AFK_CELLS_OPENBAO_ADDR?.trim().replace(/\/+$/, "") || null;
}

/**
 * How long one call to the hub's OpenBao may take, its answer read (AFK-9370): a gateway slot's claim is held across
 * the writes, so one that never answers fails, closed, rather than holding every writer of that slot behind it.
 */
export const OPENBAO_CALL_TIMEOUT_MS = 30_000;

let callTimeoutMs = OPENBAO_CALL_TIMEOUT_MS;

/** A shorter wait for a test of a call that never answers; null puts the 30 s back. */
export function setGatewayWriterTimeoutForTests(ms: number | null): void {
  callTimeoutMs = ms ?? OPENBAO_CALL_TIMEOUT_MS;
}

async function call(addr: string, method: string, path: string, token: string | null, body?: unknown): Promise<Record<string, any>> {
  fetchImpl ??= defaultFetch();
  const where = `${method} ${path.split("/").slice(0, 2).join("/")}`;
  const signal = AbortSignal.timeout(callTimeoutMs);
  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(`${addr}/v1/${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { "x-vault-token": token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    text = await res.text();
  } catch (e) {
    if (signal.aborted) throw new Error(`the hub's OpenBao didn't answer ${where} within ${callTimeoutMs / 1000} s`);
    throw e;
  }
  if (!res.ok) throw new Error(`the hub's OpenBao refused ${where}: ${res.status} ${text.slice(0, 200)}`);
  return text ? (JSON.parse(text) as Record<string, any>) : {};
}

/**
 * One call to the hub's OpenBao for its cells, as the writer makes them: for
 * the installation's CA (`roles-anywhere-pki.ts`). Throws where the hub names
 * no OpenBao for its cells.
 */
export async function cellsOpenBao(method: string, path: string, token: string | null, body?: unknown): Promise<Record<string, any>> {
  const addr = gatewayWriterAddr();
  if (!addr) throw new Error("this hub names no OpenBao for its cells (AFK_CELLS_OPENBAO_ADDR)");
  return call(addr, method, path, token, body);
}

/** A path's body as text, unauthenticated: the installation's CA certificate, which is public. Null where OpenBao has none. */
export async function cellsOpenBaoText(path: string): Promise<string | null> {
  const addr = gatewayWriterAddr();
  if (!addr) return null;
  fetchImpl ??= defaultFetch();
  const res = await fetchImpl(`${addr}/v1/${path}`);
  if (!res.ok) return null;
  return res.text();
}

/** The Secret a hub with no OpenBao writes its gateway's credentials to (AFK-1507), or null. */
export function gatewaySecret(env: Record<string, string | undefined> = process.env): string | null {
  return env.AFK_GATEWAY_SECRET?.trim() || null;
}

/** Whether this hub has somewhere to write what its cells' gateways inject. */
export function gatewayWritable(env: Record<string, string | undefined> = process.env): boolean {
  return gatewayWriterAddr(env) !== null || gatewaySecret(env) !== null;
}

/**
 * Where a slot's version sits beside it in the gateway's credentials Secret (AFK-11195): `<key>.version`, which a
 * cell's agent syncs from the slot's `version` and each gateway replica compares with the orders'.
 */
export const VERSION_SUFFIX = ".version";
export const versionKey = (key: string) => `${key}${VERSION_SUFFIX}`;

/** One value for the gateway: its path under `gateway/`, and the key the orders name it by. */
export interface GatewayWrite {
  path: string;
  key: string;
  data: Record<string, string>;
}

/**
 * Write values for one client under `gateway/`: each path is under
 * `<scope>/clients/<client>/`. One login for the lot, revoked after. On a
 * hub with no OpenBao, into its gateway's Secret instead.
 */
export async function writeForClient(clientId: string, writes: GatewayWrite[]): Promise<void> {
  if (writes.length === 0) return;
  const secret = gatewaySecret();
  if (secret) return writeToSecret(secret, writes);
  const addr = gatewayWriterAddr();
  if (!addr) throw new Error("this hub names no OpenBao for its cells (AFK_CELLS_OPENBAO_ADDR): its gateways have nowhere to read credentials from");
  const { jwt } = mintCellJwt("hub", clientId, "gateway-writer");
  const login = await call(addr, "POST", "auth/jwt-cells/login", null, { role: "gateway-writer", jwt });
  const token = String(login.auth?.client_token ?? "");
  if (!token) throw new Error("the hub's OpenBao gave no token for the gateway's writer");
  try {
    for (const w of writes) await call(addr, "POST", `gateway/data/${w.path}`, token, { data: w.data });
  } finally {
    await call(addr, "POST", "auth/token/revoke-self", token).catch(() => {});
  }
}

/**
 * One write's keys in the gateway's Secret, base64: its one value under its key, and a sign-in slot's version beside
 * it under `<key>.version` (AFK-11195), as a cell's agent syncs it from OpenBao.
 */
function secretEntries(w: GatewayWrite): Record<string, string> {
  const { version, ...rest } = w.data;
  const values = Object.values(rest);
  if (values.length !== 1) throw new Error(`the gateway's ${w.key} is ${values.length} values: a Secret's key holds one`);
  const b64 = (v: string) => Buffer.from(v).toString("base64");
  return { [w.key]: b64(values[0]), ...(version !== undefined ? { [versionKey(w.key)]: b64(version) } : {}) };
}

/**
 * Each value into the gateway's Secret under its key, the rest of the Secret
 * kept. A write that meets another (the API's 409 on a stale
 * resourceVersion) reads it again and retries.
 */
async function writeToSecret(name: string, writes: GatewayWrite[]): Promise<void> {
  const data = Object.assign({}, ...writes.map(secretEntries)) as Record<string, string>;
  const ns = ownNamespace();
  const k = kube();
  const path = `/api/v1/namespaces/${ns}/secrets/${name}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const have = (await k.get(path)) as { metadata?: { resourceVersion?: string }; data?: Record<string, string> } | null;
      const body = (resourceVersion?: string) => ({
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name, namespace: ns, labels: { app: "afk-gateway" }, ...(resourceVersion ? { resourceVersion } : {}) },
        type: "Opaque",
        data: { ...(have?.data ?? {}), ...data },
      });
      if (!have) await k.create(`/api/v1/namespaces/${ns}/secrets`, body());
      else if (k.replace) await k.replace(path, body(have.metadata?.resourceVersion));
      else throw new Error("this cluster's client can't replace a Secret");
      return;
    } catch (e) {
      if (attempt >= 3 || !/answered 409\b/.test((e as Error).message)) throw e;
    }
  }
}
