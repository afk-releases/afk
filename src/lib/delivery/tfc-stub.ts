import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

/**
 * A Terraform Cloud that lives in memory, for the integration tier's
 * fixture target and the suite (AFK-636): what a target whose `api` is
 * `stub://tfc` talks to, since no session or tier holds a real token.
 *
 * It speaks the shapes Terraform Cloud's API documents for the calls the
 * adapter makes (workspaces, configuration versions and their upload, runs,
 * a plan's JSON output, apply, variables), JSON:API envelopes and all, and
 * nothing else. Its "Terraform" reads the uploaded `.tf` files for
 * `resource "type" "name" { key = value … }` blocks and plans them against
 * what it last applied: a new block is a create, a changed one an update, a
 * missing one a delete. A new block that an `import { to = … id = … }` block
 * names is a clean import instead: a no-op with `importing`, as Terraform
 * plans one whose attributes match what it adopts. An attribute written
 * `var.<key>` takes the workspace variable of that key, and a run on a
 * workspace without it ends errored, as Terraform's plan does on a required
 * variable with no value. Its queue is Terraform Cloud's (AFK-9317): a
 * normal run waits `pending` while an earlier one waits for confirmation,
 * plans only once that one is applied or discarded, and nothing discards a
 * run by itself. Only `stub://` reaches it, and only on the tier or in the
 * suite.
 */

interface Resource {
  address: string;
  attributes: Record<string, string>;
  /** The id an `import` block adopts it by, where one names it. */
  importId?: string;
}

interface StubRun {
  id: string;
  workspace: string;
  status: string;
  autoApply: boolean;
  message: string;
  planId: string;
  planned: Resource[];
  planOnly?: boolean;
  changes: { address: string; change: { actions: string[]; before: Record<string, string> | null; after: Record<string, string> | null; importing?: { id: string } } }[];
}

interface StubWorkspace {
  id: string;
  org: string;
  name: string;
  autoApply: boolean;
  state: Resource[];
  stateVersion: string;
  currentRun: string | null;
  vars: { id: string; key: string; description: string | null; value: string }[];
}

interface Stub {
  seq: number;
  workspaces: Map<string, StubWorkspace>;
  uploads: Map<string, { workspace: string; status: string; resources: Resource[] | null }>;
  runs: Map<string, StubRun>;
}

const g = globalThis as unknown as { __afkTfcStub?: Stub };
const stub = () => (g.__afkTfcStub ??= { seq: 0, workspaces: new Map(), uploads: new Map(), runs: new Map() });
const next = (prefix: string) => `${prefix}-${String(++stub().seq).padStart(8, "0")}${createHash("sha1").update(String(stub().seq)).digest("hex").slice(0, 8)}`;

/** For the suite: start over. */
export function resetTfcStub(): void {
  g.__afkTfcStub = { seq: 0, workspaces: new Map(), uploads: new Map(), runs: new Map() };
}

/**
 * For a rehearsal of drift: something other than afk queues a run on the workspace, as a person in Terraform Cloud's
 * UI would, planned and finished with nothing to apply; or, with `status`, one left `planned` (waiting for
 * confirmation) or `pending`, carrying `message`, as a run whose evaluation never recorded it would (AFK-9317).
 */
export function queueRunOutsideAfk(org: string, name: string, opts: { status?: "planned_and_finished" | "planned" | "pending"; message?: string } = {}): string {
  const ws = workspaceOf(org, name);
  const id = next("run");
  stub().runs.set(id, { id, workspace: ws.id, status: opts.status ?? "planned_and_finished", autoApply: false, message: opts.message ?? "Queued manually in Terraform Cloud", planId: next("plan"), planned: ws.state, changes: [] });
  if (opts.status !== "pending") ws.currentRun = id;
  return id;
}

/** For the suite: each run on the workspace and its status, oldest first. */
export function runsOn(org: string, name: string): { id: string; status: string; message: string }[] {
  const ws = workspaceOf(org, name);
  return [...stub().runs.values()].filter((r) => r.workspace === ws.id).map((r) => ({ id: r.id, status: r.status, message: r.message }));
}

/** For a rehearsal of drift: something other than afk changes what the workspace holds, as a person applying by hand would. */
export function applyOutsideAfk(org: string, name: string, tf: string): void {
  const ws = workspaceOf(org, name);
  ws.state = resourcesIn(tf);
  ws.stateVersion = next("sv");
}

function workspaceOf(org: string, name: string): StubWorkspace {
  const key = `${org}/${name}`;
  let ws = stub().workspaces.get(key);
  if (!ws) {
    ws = { id: next("ws"), org, name, autoApply: false, state: [], stateVersion: next("sv"), currentRun: null, vars: [] };
    stub().workspaces.set(key, ws);
  }
  return ws;
}

const byId = (id: string) => [...stub().workspaces.values()].find((w) => w.id === id) ?? null;

/** Each file of a tar archive, by name. */
export function untar(tar: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    const name = header.subarray(0, 100).toString("utf8").replace(/\0[\s\S]*$/, "");
    if (!name) break;
    const size = parseInt(header.subarray(124, 136).toString("utf8").replace(/\0[\s\S]*$/, "").trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0[\s\S]*$/, "");
    if (type === "0" || type === "\0") files.set(prefix ? `${prefix}/${name}` : name, tar.subarray(at + 512, at + 512 + size).toString("utf8"));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** The `resource` blocks of some Terraform, with their top-level `key = value` lines. */
export function resourcesIn(tf: string): Resource[] {
  const out: Resource[] = [];
  const re = /resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/g;
  for (let m = re.exec(tf); m; m = re.exec(tf)) {
    let depth = 1;
    let i = re.lastIndex;
    for (; i < tf.length && depth > 0; i++) depth += tf[i] === "{" ? 1 : tf[i] === "}" ? -1 : 0;
    const body = tf.slice(re.lastIndex, i - 1);
    const attributes: Record<string, string> = {};
    let level = 0;
    for (const line of body.split("\n")) {
      const kv = /^\s*([A-Za-z0-9_]+)\s*=\s*(.+?)\s*$/.exec(line);
      if (level === 0 && kv) attributes[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1");
      level += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
    }
    out.push({ address: `${m[1]}.${m[2]}`, attributes });
  }
  const imports = /import\s*\{([^}]*)\}/g;
  for (let m = imports.exec(tf); m; m = imports.exec(tf)) {
    const to = /\bto\s*=\s*([A-Za-z0-9_.]+)/.exec(m[1])?.[1];
    const id = /\bid\s*=\s*"([^"]*)"/.exec(m[1])?.[1];
    const r = out.find((x) => x.address === to);
    if (r && id !== undefined) r.importId = id;
  }
  return out;
}

/** The resources with each `var.<key>` attribute read from the workspace's variables; null where one has none. */
function withVariables(resources: Resource[], vars: StubWorkspace["vars"]): Resource[] | null {
  const out: Resource[] = [];
  for (const r of resources) {
    const attributes: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.attributes)) {
      const key = /^var\.([A-Za-z0-9_]+)$/.exec(v)?.[1];
      const held = key === undefined ? v : vars.find((x) => x.key === key)?.value;
      if (held === undefined) return null;
      attributes[k] = held;
    }
    out.push({ ...r, attributes });
  }
  return out;
}

/** A run waiting for confirmation, which holds every normal run behind it. */
const waits = (r: StubRun) => r.status === "planned";

/** Once the run at the head ends: the oldest pending run on the workspace plans against the state as it stands, and is current. */
function promote(ws: StubWorkspace): void {
  if ([...stub().runs.values()].some((r) => r.workspace === ws.id && waits(r))) return;
  const r = [...stub().runs.values()].find((x) => x.workspace === ws.id && x.status === "pending");
  if (!r) return;
  const changes: StubRun["changes"] = plan(ws.state, r.planned);
  r.changes = changes;
  r.status = changes.some((c) => c.change.actions[0] !== "no-op" || c.change.importing) ? "planned" : "planned_and_finished";
  ws.currentRun = r.id;
}

function plan(state: Resource[], planned: Resource[]): StubRun["changes"] {
  const changes: StubRun["changes"] = [];
  for (const p of planned) {
    const was = state.find((s) => s.address === p.address);
    if (!was && p.importId !== undefined) changes.push({ address: p.address, change: { actions: ["no-op"], before: p.attributes, after: p.attributes, importing: { id: p.importId } } });
    else if (!was) changes.push({ address: p.address, change: { actions: ["create"], before: null, after: p.attributes } });
    else if (JSON.stringify(was.attributes) !== JSON.stringify(p.attributes)) changes.push({ address: p.address, change: { actions: ["update"], before: was.attributes, after: p.attributes } });
    else changes.push({ address: p.address, change: { actions: ["no-op"], before: was.attributes, after: p.attributes } });
  }
  for (const s of state) if (!planned.some((p) => p.address === s.address)) changes.push({ address: s.address, change: { actions: ["delete"], before: s.attributes, after: null } });
  return changes;
}

/**
 * The workspace's state as Terraform writes it (version 4): each resource
 * one instance, an attribute whose text is a JSON array or object read as
 * one (`records = ["0 ."]`), every other attribute a string.
 */
function stateOf(ws: StubWorkspace) {
  const value = (v: string): unknown => {
    if (/^[[{]/.test(v)) {
      try {
        return JSON.parse(v);
      } catch {}
    }
    return v;
  };
  return {
    version: 4,
    serial: Number(ws.stateVersion.replace(/\D/g, "").slice(0, 8)) || 1,
    resources: ws.state.map((r) => {
      const [type, name] = r.address.split(".");
      return { mode: "managed", type, name, instances: [{ attributes: Object.fromEntries(Object.entries(r.attributes).map(([k, v]) => [k, value(v)])) }] };
    }),
  };
}

const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/vnd.api+json" } });

const wsBody = (ws: StubWorkspace) => ({
  data: {
    id: ws.id,
    type: "workspaces",
    attributes: { name: ws.name, "auto-apply": ws.autoApply },
    relationships: {
      "current-run": { data: ws.currentRun ? { id: ws.currentRun, type: "runs" } : null },
      "current-state-version": { data: { id: ws.stateVersion, type: "state-versions" } },
    },
  },
});

const runBody = (r: StubRun) => ({
  data: { id: r.id, type: "runs", attributes: { status: r.status, "auto-apply": r.autoApply, message: r.message, "plan-only": r.planOnly === true }, relationships: { plan: { data: { id: r.planId, type: "plans" } } } },
});

/** `fetch`, as Terraform Cloud would answer it, for a `stub://tfc` base. */
export const tfcStubFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  const auth = new Headers(init?.headers).get("authorization");
  const p = url.pathname.replace(/^\/+/, "/");
  let m: RegExpExecArray | null;
  if (p.startsWith("/upload/") && method === "PUT") {
    const cv = stub().uploads.get(p.slice("/upload/".length));
    if (!cv) return json(404, null);
    const files = untar(gunzipSync(Buffer.from(await new Response(init?.body as BodyInit).arrayBuffer())));
    cv.resources = [...files.entries()].filter(([n]) => n.endsWith(".tf")).flatMap(([, text]) => resourcesIn(text));
    cv.status = "uploaded";
    return json(200, null);
  }
  if ((m = /^\/state\/([^/]+)\/([^/]+)$/.exec(p)) && method === "GET") {
    const ws = byId(m[1]);
    if (!ws || ws.stateVersion !== m[2]) return json(404, null);
    return new Response(JSON.stringify(stateOf(ws)), { status: 200 });
  }
  if (!auth?.startsWith("Bearer ") || auth.length < 10) return json(401, { errors: [{ status: "401", title: "unauthorized" }] });
  const body = init?.body ? (JSON.parse(String(init.body)) as { data?: { attributes?: Record<string, unknown>; relationships?: Record<string, { data: { id: string } }> } }) : {};
  if ((m = /^\/api\/v2\/organizations\/([^/]+)\/workspaces\/([^/]+)$/.exec(p)) && method === "GET") return json(200, wsBody(workspaceOf(decodeURIComponent(m[1]), decodeURIComponent(m[2]))));
  if ((m = /^\/api\/v2\/workspaces\/([^/]+)\/configuration-versions$/.exec(p)) && method === "POST") {
    const id = next("cv");
    stub().uploads.set(id, { workspace: m[1], status: "pending", resources: null });
    return json(201, { data: { id, type: "configuration-versions", attributes: { status: "pending", "upload-url": `stub://tfc/upload/${id}` } } });
  }
  if ((m = /^\/api\/v2\/configuration-versions\/([^/]+)$/.exec(p))) {
    const cv = stub().uploads.get(m[1]);
    return cv ? json(200, { data: { id: m[1], type: "configuration-versions", attributes: { status: cv.status } } }) : json(404, null);
  }
  if (p === "/api/v2/runs" && method === "POST") {
    const ws = byId(body.data?.relationships?.workspace?.data.id ?? "");
    const cv = stub().uploads.get(body.data?.relationships?.["configuration-version"]?.data.id ?? "");
    if (!ws || !cv?.resources) return json(422, { errors: [{ status: "422", title: "configuration version not uploaded" }] });
    const id = next("run");
    const message = String(body.data?.attributes?.message ?? "");
    const planned = withVariables(cv.resources, ws.vars);
    if (!planned) {
      stub().runs.set(id, { id, workspace: ws.id, status: "errored", autoApply: false, message, planId: next("plan"), planned: [], changes: [] });
      if (body.data?.attributes?.["plan-only"] !== true) ws.currentRun = id;
      return json(201, runBody(stub().runs.get(id)!));
    }
    const changes = plan(ws.state, planned);
    if (body.data?.attributes?.["plan-only"] === true) {
      // A speculative plan: never appliable, never the workspace's current run.
      stub().runs.set(id, { id, workspace: ws.id, status: "planned_and_finished", autoApply: false, message, planOnly: true, planId: next("plan"), planned, changes });
      return json(201, runBody(stub().runs.get(id)!));
    }
    // Pending behind any run before it, and planned once it reaches the head.
    stub().runs.set(id, { id, workspace: ws.id, status: "pending", autoApply: body.data?.attributes?.["auto-apply"] === true, message, planId: next("plan"), planned, changes: [] });
    promote(ws);
    return json(201, runBody(stub().runs.get(id)!));
  }
  if ((m = /^\/api\/v2\/workspaces\/([^/]+)\/runs$/.exec(p)) && method === "GET") {
    const ws = byId(m[1]);
    if (!ws) return json(404, null);
    const statuses = url.searchParams.get("filter[status]")?.split(",");
    const runs = [...stub().runs.values()].filter((r) => r.workspace === ws.id && (!statuses || statuses.includes(r.status))).reverse();
    return json(200, { data: runs.map((r) => runBody(r).data) });
  }
  if ((m = /^\/api\/v2\/runs\/([^/]+)$/.exec(p))) {
    const r = stub().runs.get(m[1]);
    return r ? json(200, runBody(r)) : json(404, null);
  }
  if ((m = /^\/api\/v2\/plans\/([^/]+)\/json-output$/.exec(p))) {
    const r = [...stub().runs.values()].find((x) => x.planId === m![1]);
    return r ? new Response(JSON.stringify({ format_version: "1.2", resource_changes: r.changes }), { status: 200 }) : json(404, null);
  }
  if ((m = /^\/api\/v2\/runs\/([^/]+)\/actions\/discard$/.exec(p)) && method === "POST") {
    const r = stub().runs.get(m[1]);
    if (!r) return json(404, null);
    if (r.status !== "planned" && r.status !== "pending") return json(409, { errors: [{ status: "409", title: "transition not allowed", detail: `run is ${r.status}` }] });
    r.status = "discarded";
    promote(byId(r.workspace)!);
    return json(202, null);
  }
  if ((m = /^\/api\/v2\/workspaces\/([^/]+)\/current-state-version$/.exec(p)) && method === "GET") {
    const ws = byId(m[1]);
    if (!ws) return json(404, null);
    return json(200, { data: { id: ws.stateVersion, type: "state-versions", attributes: { "hosted-state-download-url": `stub://tfc/state/${ws.id}/${ws.stateVersion}` } } });
  }
  if ((m = /^\/api\/v2\/runs\/([^/]+)\/actions\/apply$/.exec(p)) && method === "POST") {
    const r = stub().runs.get(m[1]);
    if (!r) return json(404, null);
    if (r.status !== "planned") return json(409, { errors: [{ status: "409", title: "transition not allowed", detail: `run is ${r.status}` }] });
    const ws = byId(r.workspace)!;
    ws.state = r.planned;
    ws.stateVersion = next("sv");
    r.status = "applied";
    promote(ws);
    return json(202, null);
  }
  if ((m = /^\/api\/v2\/workspaces\/([^/]+)\/vars(?:\/([^/]+))?$/.exec(p))) {
    const ws: StubWorkspace | null = byId(m[1]);
    if (!ws) return json(404, null);
    type V = StubWorkspace["vars"][number];
    const a = body.data?.attributes ?? {};
    if (method === "GET") return json(200, { data: ws.vars.map((v: V) => ({ id: v.id, type: "vars", attributes: { key: v.key, description: v.description, sensitive: true, value: null } })) });
    if (method === "POST") ws.vars.push({ id: next("var"), key: String(a.key), description: (a.description as string) ?? null, value: String(a.value ?? "") });
    if (method === "PATCH") Object.assign(ws.vars.find((v: V) => v.id === m![2]) ?? {}, { description: (a.description as string) ?? null, value: String(a.value ?? "") });
    if (method === "DELETE") ws.vars = ws.vars.filter((v: V) => v.id !== m![2]);
    return json(method === "POST" ? 201 : method === "DELETE" ? 204 : 200, method === "DELETE" ? null : { data: {} });
  }
  return json(404, { errors: [{ status: "404", title: `no stub for ${method} ${p}` }] });
};
