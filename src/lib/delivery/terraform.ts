import type { ChangeItem } from "../domain/declared-tools";
import type { ProductRepo } from "../domain/products";
import type { TerraformTargetSpec } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { configChanges, hashOf } from "./config";
import { archive, WHOLE_REPO } from "./delivery-job";
import { run, tool } from "./exec";
import { waitHealthy } from "./health";
import { deliveryToken, readDeliverySecret } from "./secrets";
import { tfcStubFetch } from "./tfc-stub";
import type { DeliveryContext, Evaluation, TargetAdapter } from "./types";
import { MAIN_UNREAD, mainRefOf } from "../main-ref";

/**
 * A Terraform Cloud target (AFK-636, ADR 0064): one workspace, planned and
 * applied only as a delivery, through Terraform Cloud's API.
 *
 * Evaluate uploads the target repo's directory at the version as a
 * configuration version, queues a run on it with auto-apply off, waits for
 * its plan and reads the plan's JSON: each resource change is a line of the
 * change set, a delete or a replace marked destructive. The run's id and the
 * workspace's state version are pinned. The confirming call's look queues
 * nothing: it reads the pinned run, and if the run is no longer the
 * workspace's current one and still planned, or the state has moved under
 * it, the change set reads differently and the delivery is evaluated again.
 * Execute applies exactly that run.
 *
 * Terraform Cloud runs a workspace's runs one at a time, and a normal run
 * waiting for confirmation holds every run behind it, with no timeout
 * (AFK-9317). So a delivery that ends without applying its run discards it
 * (`abandon`, and an execute that applies nothing), and evaluate first
 * discards any run an earlier delivery to the target queued and left
 * waiting, where something missed that, and refuses at once, naming it,
 * where someone else's run waits for confirmation. Each discard is a line in
 * the delivery's output.
 *
 * Where the target's `config` changes a workspace variable (AFK-9174), a
 * plan made now would run on the values the workspace holds, not the ones
 * the delivery writes. So that delivery plans nothing: its change set is the
 * variables and a line saying no plan is made, and its execute writes them
 * and hands back `again`. It then ends superseded rather than delivered, so
 * neither the record nor a chain reads the target as running the version,
 * and a fresh evaluation of the same version plans on the values written,
 * its change set the plan alone, for a confirming call of its own judged by
 * every gate of its step. A key new to the secret, a rotated value and a
 * removed key each take two confirming calls, and every judged change set is
 * exactly what runs.
 *
 * The token is a delivery credential, read only here, and sent only to the
 * API it names. An `api` of `stub://tfc` is the integration tier's fixture
 * (`tfc-stub.ts`), which speaks the same documented shapes in memory.
 */

type Spec = TerraformTargetSpec;

const specOf = (ctx: DeliveryContext): Spec => {
  if (ctx.target.spec.kind !== "terraform") throw new Error(`${ctx.target.name} is not a Terraform target`);
  return ctx.target.spec;
};

/** Run states a plan is waiting in, where it can still be applied. */
const APPLIABLE = new Set(["planned", "cost_estimated", "policy_checked", "policy_override"]);
const PLANNING = new Set(["pending", "fetching", "fetching_completed", "queuing", "plan_queued", "planning", "pre_plan_running", "pre_plan_completed", "cost_estimating", "policy_checking", "post_plan_running", "post_plan_completed"]);
/** Run states Terraform Cloud's discard action takes: waiting its turn, or a plan waiting for confirmation. */
const DISCARDABLE = new Set(["pending", ...APPLIABLE]);
const APPLYING = new Set(["confirmed", "apply_queued", "applying", "queuing_apply", "pre_apply_running", "pre_apply_completed", "post_apply_running"]);

interface Api {
  <T = { data: Record<string, unknown> }>(method: string, path: string, body?: unknown): Promise<T>;
  upload(url: string, bytes: Buffer): Promise<void>;
  raw(path: string): Promise<string>;
  /** A signed URL the API handed back (a state download): the token goes with it only to the API's own origin. */
  download(url: string): Promise<string>;
}

async function api(spec: Spec): Promise<Api> {
  const token = await deliveryToken(spec.credential);
  const stubbed = spec.api.startsWith("stub://");
  if (stubbed && process.env.AFK_TIER !== "1" && !process.env.VITEST) throw new Error(`${spec.api} is the integration tier's stand-in for Terraform Cloud, and this afk is not the tier`);
  const doFetch: typeof fetch = stubbed ? tfcStubFetch : fetch;
  const base = spec.api.replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/vnd.api+json" };
  const call = (async (method: string, p: string, body?: unknown) => {
    const res = await doFetch(`${base}/api/v2${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Terraform Cloud ${method} ${p}: ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }) as Api;
  call.upload = async (url, bytes) => {
    const res = await doFetch(url, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(bytes), signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`uploading the configuration failed: ${res.status}`);
  };
  call.raw = async (p) => {
    // The plan's JSON redirects to a signed URL, which fetch follows without the token.
    const res = await doFetch(`${base}/api/v2${p}`, { headers, redirect: "follow", signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Terraform Cloud GET ${p}: ${res.status}`);
    return res.text();
  };
  call.download = async (url) => {
    const same = new URL(url).origin === new URL(base).origin;
    const res = await doFetch(url, { headers: same ? { Authorization: `Bearer ${token}` } : {}, redirect: "follow", signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Terraform Cloud download: ${res.status}`);
    return res.text();
  };
  return call;
}

interface Workspace {
  id: string;
  autoApply: boolean;
  currentRun: string | null;
  stateVersion: string | null;
}

async function workspace(a: Api, spec: Spec): Promise<Workspace> {
  const res = await a<{ data: { id: string; attributes: Record<string, unknown>; relationships: Record<string, { data?: { id?: string } | null }> } }>(
    "GET",
    `/organizations/${encodeURIComponent(spec.organization)}/workspaces/${encodeURIComponent(spec.workspace)}`,
  );
  const r = res.data.relationships ?? {};
  return {
    id: res.data.id,
    autoApply: res.data.attributes["auto-apply"] === true,
    currentRun: r["current-run"]?.data?.id ?? null,
    stateVersion: r["current-state-version"]?.data?.id ?? null,
  };
}

interface RunState {
  status: string;
  planId: string | null;
  autoApply: boolean;
}

async function runOf(a: Api, id: string): Promise<RunState> {
  const res = await a<{ data: { attributes: Record<string, unknown>; relationships: Record<string, { data?: { id?: string } | null }> } }>("GET", `/runs/${id}`);
  return {
    status: String(res.data.attributes.status),
    planId: res.data.relationships?.plan?.data?.id ?? null,
    autoApply: res.data.attributes["auto-apply"] === true,
  };
}

async function waitWhile(a: Api, id: string, states: Set<string>, ms: number): Promise<RunState> {
  const until = Date.now() + ms;
  for (;;) {
    const r = await runOf(a, id);
    if (!states.has(r.status) || Date.now() > until) return r;
    await new Promise((res) => setTimeout(res, 3000));
  }
}

interface PlanJson {
  resource_changes?: { address: string; change: { actions: string[]; before?: unknown; after?: unknown; importing?: { id?: string } | null } }[];
}

/** The plan's resource changes as change-set lines: a delete or a replace is destructive, and an import is a line even where it changes nothing. */
export function planItems(plan: PlanJson, where: string): ChangeItem[] {
  return (plan.resource_changes ?? []).map((c) => {
    const keys = (o: unknown) => (o && typeof o === "object" ? Object.keys(o as object) : []);
    const changed = [...new Set([...keys(c.change.before), ...keys(c.change.after)])].filter(
      (k) => JSON.stringify((c.change.before as Record<string, unknown> | null)?.[k]) !== JSON.stringify((c.change.after as Record<string, unknown> | null)?.[k]),
    );
    const importing = c.change.importing ? { id: c.change.importing.id ?? "" } : undefined;
    return { address: c.address, actions: c.change.actions, changed, importing };
  }).flatMap((r) => resourceItem(r, where) ?? []);
}

/**
 * One resource change as a change-set line, from its address, its actions
 * and the names of the attributes it changes (never their values): a delete
 * or a replace is destructive, and a no-op or a read is no line at all.
 *
 * An import (AFK-9216) is a line whatever its actions: Terraform plans a clean
 * import as a no-op with `importing`, and applying it adopts the resource
 * into the state, so a later destroy of it deletes the real thing. It reads
 * `import`, beside the verb of whatever else the change does.
 */
export function resourceItem(r: { address: string; actions: string[]; changed?: string[]; importing?: { id: string } }, where: string): ChangeItem | null {
  const a = r.actions;
  const noop = a.length === 1 && (a[0] === "no-op" || a[0] === "read");
  if (noop && !r.importing) return null;
  const replace = a.includes("delete") && a.includes("create");
  const verb = noop ? "import" : `${r.importing ? "import," : ""}${replace ? "replace" : a.join(",")}`;
  const changed = replace || a.includes("update") ? (r.changed ?? []) : [];
  const detail = [
    ...(r.importing ? [`imports ${r.importing.id || "an existing resource"}; a later destroy of it deletes the real resource`] : []),
    ...(changed.length ? [`changes ${changed.join(", ")}`] : []),
  ];
  return {
    adapter: "terraform" as const,
    what: r.address,
    where,
    from: a.includes("create") && !replace && !r.importing ? null : "exists",
    to: a.includes("delete") && !replace ? null : verb,
    ...(a.includes("delete") ? { destructive: true } : {}),
    ...(detail.length ? { detail } : {}),
  };
}

/** The repo's directory at the version (the whole repo, less docs/store, where none is named), as the tar.gz a configuration version takes. */
const configuration = (ctx: DeliveryContext, repo: ProductRepo, directory: string | null): Promise<Buffer> =>
  archive(bareRepoPath(ctx.product.slug, repo.name), ctx.version, directory ? [directory] : WHOLE_REPO);

async function variableItems(a: Api, spec: Spec, ws: Workspace): Promise<{ items: ChangeItem[]; want: Record<string, string> | null; vars: TfVar[] }> {
  if (!spec.config) return { items: [], want: null, vars: [] };
  const want = await readDeliverySecret(spec.config.source);
  const vars = await variables(a, ws.id);
  const live = Object.fromEntries(vars.map((v) => [v.key, /afk (sha256:[0-9a-f]+)/.exec(v.description ?? "")?.[1] ?? null]));
  return { items: configChanges(want, live, `${spec.workspace} variables`), want, vars };
}

interface TfVar {
  id: string;
  key: string;
  description: string | null;
}

async function variables(a: Api, workspaceId: string): Promise<TfVar[]> {
  const res = await a<{ data: { id: string; attributes: { key: string; description?: string | null } }[] }>("GET", `/workspaces/${workspaceId}/vars`);
  return res.data.map((v) => ({ id: v.id, key: v.attributes.key, description: v.attributes.description ?? null }));
}

/** Write each variable the change set changes, as a sensitive Terraform variable carrying its hash. */
async function writeVariables(a: Api, ws: Workspace, want: Record<string, string>, items: ChangeItem[], vars: TfVar[]): Promise<void> {
  for (const item of items.filter((i) => i.adapter === "config")) {
    const existing = vars.find((v) => v.key === item.what);
    if (item.to === null) {
      if (existing) await a("DELETE", `/workspaces/${ws.id}/vars/${existing.id}`);
      continue;
    }
    const attributes = { key: item.what, value: want[item.what], description: `afk ${hashOf(want[item.what])}`, category: "terraform", sensitive: true, hcl: false };
    if (existing) await a("PATCH", `/workspaces/${ws.id}/vars/${existing.id}`, { data: { type: "vars", id: existing.id, attributes } });
    else await a("POST", `/workspaces/${ws.id}/vars`, { data: { type: "vars", attributes } });
  }
}

/** The line a change set that writes variables carries in place of a plan (AFK-9174). */
const unplanned = (where: string): ChangeItem => ({ adapter: "terraform", what: "plan", where, from: "not planned", to: "evaluated again once these variables are written" });

/**
 * A speculative plan of the target's directory at the version (AFK-1001's
 * `terraform-plan`): a plan-only run, which Terraform Cloud can never apply
 * and which never becomes the workspace's current run, read as change-set
 * lines.
 */
export async function planOnly(ctx: DeliveryContext): Promise<{ run: string; items: ChangeItem[] }> {
  const spec = specOf(ctx);
  const a = await api(spec);
  const ws = await workspace(a, spec);
  const repo = ctx.product.repos.find((r) => r.name === spec.repo);
  if (!repo) throw new Error(`${ctx.product.name} has no repo ${spec.repo}, which ${ctx.target.name} plans from`);
  const where = `${spec.organization}/${spec.workspace}`;
  const cv = await a<{ data: { id: string; attributes: { "upload-url": string } } }>("POST", `/workspaces/${ws.id}/configuration-versions`, {
    data: { type: "configuration-versions", attributes: { "auto-queue-runs": false, speculative: true } },
  });
  await a.upload(cv.data.attributes["upload-url"], await configuration(ctx, repo, spec.directory));
  for (let i = 0; i < 40; i++) {
    const s = await a<{ data: { attributes: { status: string } } }>("GET", `/configuration-versions/${cv.data.id}`);
    if (s.data.attributes.status === "uploaded") break;
    if (s.data.attributes.status === "errored") throw new Error("Terraform Cloud couldn't read the uploaded configuration");
    await new Promise((r) => setTimeout(r, 1500));
  }
  const queued = await a<{ data: { id: string } }>("POST", "/runs", {
    data: {
      type: "runs",
      attributes: { message: `afk: a plan of ${ctx.version.slice(0, 7)} on ${ctx.target.name}, never applied`, "plan-only": true, "auto-apply": false },
      relationships: {
        workspace: { data: { type: "workspaces", id: ws.id } },
        "configuration-version": { data: { type: "configuration-versions", id: cv.data.id } },
      },
    },
  });
  const id = queued.data.id;
  ctx.log(`queued plan-only ${id} on ${where}`);
  const planned = await waitWhile(a, id, PLANNING, 20 * 60_000);
  if (planned.status !== "planned_and_finished" && !APPLIABLE.has(planned.status)) throw new Error(`${id} ended ${planned.status} rather than planned`);
  if (!planned.planId) return { run: id, items: [] };
  const plan = JSON.parse(await a.raw(`/plans/${planned.planId}/json-output`)) as PlanJson;
  return { run: id, items: planItems(plan, where) };
}

/** Discard a run the delivery code queued and won't apply, so it holds nothing behind it in the workspace's queue (AFK-9317), saying so in the log. */
export async function discardRun(ctx: DeliveryContext, id: string, a?: Api): Promise<void> {
  a ??= await api(specOf(ctx));
  const r = await runOf(a, id);
  if (!DISCARDABLE.has(r.status)) return;
  await a("POST", `/runs/${id}/actions/discard`, { comment: "afk: not applied" });
  ctx.log(`discarded ${id} (${r.status}) on ${specOf(ctx).organization}/${specOf(ctx).workspace}, not applied`);
}

/** The message a delivery's run carries, by which a later evaluation knows it as afk's own (AFK-9317). */
const deliveryMessage = (ctx: DeliveryContext) => `afk delivery of ${ctx.version.slice(0, 7)} to ${ctx.target.name}`;
const isDeliveryRun = (ctx: DeliveryContext, message: unknown) => typeof message === "string" && /^afk delivery of [0-9a-f]{7} to /.test(message) && message.endsWith(` to ${ctx.target.name}`);

/**
 * Before an evaluation queues anything (AFK-9317): every run an earlier
 * delivery to this target queued and left waiting, its turn or for
 * confirmation, is discarded, since a run behind it would wait with no end.
 * Anyone else's run waiting for confirmation is refused here, naming it,
 * rather than waited behind. The workspace's runs are listed, never only its
 * current run, which can name a run queued behind the one that waits.
 */
async function clearQueue(a: Api, ctx: DeliveryContext, ws: Workspace, where: string): Promise<void> {
  const res = await a<{ data: { id: string; attributes: Record<string, unknown> }[] }>(
    "GET",
    `/workspaces/${ws.id}/runs?filter%5Bstatus%5D=${[...DISCARDABLE].join(",")}&page%5Bsize%5D=100`,
  );
  const waiting = res.data.filter((r) => DISCARDABLE.has(String(r.attributes.status)) && r.attributes["plan-only"] !== true);
  for (const r of waiting.filter((r) => isDeliveryRun(ctx, r.attributes.message))) await discardRun(ctx, r.id, a);
  const theirs = waiting.find((r) => !isDeliveryRun(ctx, r.attributes.message) && APPLIABLE.has(String(r.attributes.status)));
  if (theirs) throw new Error(`${theirs.id} on ${where} waits for confirmation, and no afk delivery to ${ctx.target.name} queued it, so a run afk queued would wait behind it: apply or discard it in Terraform Cloud, then evaluate again`);
}

/** A JSON value of a state's resource attributes. */
export type StateAttributes = Record<string, unknown>;

/**
 * The resources of the workspace's current state whose type `want` admits,
 * each with its attributes (AFK-1001's `dns-check`). The rest of the state,
 * which holds secrets, is read here and dropped here.
 */
export async function stateResources(spec: Spec, want: (type: string) => boolean): Promise<{ type: string; name: string; attributes: StateAttributes }[]> {
  const a = await api(spec);
  const ws = await workspace(a, spec);
  const sv = await a<{ data: { attributes: Record<string, unknown> } }>("GET", `/workspaces/${ws.id}/current-state-version`);
  const url = sv.data.attributes["hosted-state-download-url"];
  if (typeof url !== "string") throw new Error(`${spec.organization}/${spec.workspace} has no state to read`);
  const state = JSON.parse(await a.download(url)) as { resources?: { mode?: string; type: string; name: string; instances?: { attributes?: StateAttributes }[] }[] };
  return (state.resources ?? [])
    .filter((r) => r.mode !== "data" && want(r.type))
    .flatMap((r) => (r.instances ?? []).map((i) => ({ type: r.type, name: r.name, attributes: i.attributes ?? {} })));
}

export const terraformTarget: TargetAdapter = {
  async evaluate(ctx, recheck) {
    const spec = specOf(ctx);
    const a = await api(spec);
    const ws = await workspace(a, spec);
    if (ws.autoApply) throw new Error(`${spec.organization}/${spec.workspace} applies its own runs (auto-apply is on). A delivered workspace never does: turn it off, which the policy of its product reserves to the user.`);
    const where = `${spec.organization}/${spec.workspace}`;
    const vars = await variableItems(a, spec, ws);
    // Variables first (AFK-9174): read again, the same keys still to write read as the same change set.
    if (recheck?.variables) return { items: [...vars.items, unplanned(where)], pins: recheck };
    if (recheck?.run) {
      // The judged run, as it stands now. No new run: a moved workspace reads as a different change set.
      const run = await runOf(a, recheck.run);
      // An empty plan ends planned_and_finished: there is nothing to apply, and it is still current while nothing has moved.
      const empty = run.status === "planned_and_finished";
      const stale = !(empty || APPLIABLE.has(run.status)) || ws.currentRun !== recheck.run || (ws.stateVersion ?? "") !== (recheck.state ?? "");
      if (stale) {
        return {
          items: [{ adapter: "terraform", what: `run ${recheck.run}`, where, from: "planned", to: `${run.status}${ws.currentRun !== recheck.run ? `, superseded by ${ws.currentRun}` : ""}${(ws.stateVersion ?? "") !== (recheck.state ?? "") ? ", state moved" : ""}` }],
          pins: recheck,
        };
      }
      if (empty) return { items: vars.items, pins: recheck };
      const plan = JSON.parse(await a.raw(`/plans/${run.planId}/json-output`)) as PlanJson;
      return { items: [...vars.items, ...planItems(plan, where)], pins: recheck };
    }
    const repo = ctx.product.repos.find((r) => r.name === spec.repo);
    if (!repo) throw new Error(`${ctx.product.name} has no repo ${spec.repo}, which ${ctx.target.name} plans from`);
    const git = bareRepoPath(ctx.product.slug, repo.name);
    const main = await mainRefOf(git);
    if (!main) throw new Error(`${repo.name}: ${MAIN_UNREAD}`);
    const onMain = await run(tool("git"), ["merge-base", "--is-ancestor", ctx.version, main], { cwd: git });
    if (!onMain.ok) throw new Error(`${ctx.version.slice(0, 7)} is not on ${repo.name}'s main, and only a commit on main is delivered`);
    await clearQueue(a, ctx, ws, where);
    if (vars.items.length) {
      ctx.log(`${vars.items.length} variable(s) change on ${spec.workspace}: this delivery writes them and plans nothing, and the next delivery of ${ctx.version.slice(0, 7)} plans on them`);
      return { items: [...vars.items, unplanned(where)], pins: { variables: String(vars.items.length) } };
    }
    const cv = await a<{ data: { id: string; attributes: { "upload-url": string } } }>("POST", `/workspaces/${ws.id}/configuration-versions`, {
      data: { type: "configuration-versions", attributes: { "auto-queue-runs": false } },
    });
    await a.upload(cv.data.attributes["upload-url"], await configuration(ctx, repo, spec.directory));
    for (let i = 0; i < 40; i++) {
      const s = await a<{ data: { attributes: { status: string } } }>("GET", `/configuration-versions/${cv.data.id}`);
      if (s.data.attributes.status === "uploaded") break;
      if (s.data.attributes.status === "errored") throw new Error("Terraform Cloud couldn't read the uploaded configuration");
      await new Promise((r) => setTimeout(r, 1500));
    }
    const queued = await a<{ data: { id: string } }>("POST", "/runs", {
      data: {
        type: "runs",
        attributes: { message: deliveryMessage(ctx), "auto-apply": false },
        relationships: {
          workspace: { data: { type: "workspaces", id: ws.id } },
          "configuration-version": { data: { type: "configuration-versions", id: cv.data.id } },
        },
      },
    });
    const id = queued.data.id;
    ctx.log(`queued ${id} on ${where}, auto-apply off`);
    const planned = await waitWhile(a, id, PLANNING, 20 * 60_000);
    // Still waiting its turn: discarded, so it never plans later and holds the queue with no delivery to apply it.
    if (planned.status === "pending") await discardRun(ctx, id, a);
    if (planned.autoApply) throw new Error(`${id} was queued to apply itself; afk never asks for that`);
    if (planned.status === "planned_and_finished") {
      return { items: vars.items, pins: { run: id, state: ws.stateVersion ?? "" } };
    }
    if (!APPLIABLE.has(planned.status)) throw new Error(`${id} ended ${planned.status} rather than planned`);
    const plan = JSON.parse(await a.raw(`/plans/${planned.planId}/json-output`)) as PlanJson;
    const items = [...vars.items, ...planItems(plan, where)];
    // Re-read: the run is the workspace's current one once it is queued.
    const now = await workspace(a, spec);
    return { items, pins: { run: id, state: now.stateVersion ?? "" } };
  },

  async execute(ctx, judged) {
    const spec = specOf(ctx);
    const a = await api(spec);
    const ws = await workspace(a, spec);
    const written = judged.items.filter((i) => i.adapter === "config");
    if (judged.pins.variables) {
      const vars = await variableItems(a, spec, ws);
      if (!vars.want) throw new Error(`${ctx.target.name} names no config any more, so there are no variables to write: deliver again`);
      await writeVariables(a, ws, vars.want, judged.items, vars.vars);
      return { again: `wrote ${written.length} variable(s) on ${spec.workspace}, and planned nothing: ${ctx.version.slice(0, 7)} is evaluated again, planned on them` };
    }
    if (written.length) {
      if (judged.pins.run) await discardRun(ctx, judged.pins.run, a);
      throw new Error(`this change set writes variables beside a plan made before them, as afk evaluated before AFK-9174: deliver again`);
    }
    if (!judged.items.some((i) => i.adapter === "terraform")) {
      ctx.log("the plan changes nothing, so nothing is applied");
      // A plan whose only changes no line reads, such as outputs, still waits for confirmation (AFK-9317).
      if (judged.pins.run) await discardRun(ctx, judged.pins.run, a);
      return;
    }
    const id = judged.pins.run;
    await a("POST", `/runs/${id}/actions/apply`, { comment: `afk: applying exactly the judged plan of delivery to ${ctx.target.name}` });
    ctx.log(`applying ${id}`);
    const done = await waitWhile(a, id, APPLYING, 30 * 60_000);
    if (done.status !== "applied") throw new Error(`${id} ended ${done.status} rather than applied`);
    ctx.log(`${id} applied`);
  },

  async abandon(ctx, judged) {
    if (judged.pins.run) await discardRun(ctx, judged.pins.run);
  },

  async verify(ctx, judged) {
    const spec = specOf(ctx);
    if (!judged.pins.variables && judged.items.some((i) => i.adapter === "terraform")) {
      const a = await api(spec);
      const r = await runOf(a, judged.pins.run);
      if (r.status !== "applied") throw new Error(`${judged.pins.run} is ${r.status}, not applied`);
    }
    if (spec.health) {
      ctx.log(`${spec.health} answered ${await waitHealthy(spec.health)}`);
    }
  },
};
