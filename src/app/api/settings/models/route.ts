import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { NextResponse } from "next/server";
import { refusal } from "@/lib/access";
import { isEffortLevel } from "@/lib/domain/effort";
import { isSessionJob, SESSION_JOBS, type SessionJob } from "@/lib/domain/jobs";
import type { Account } from "@/lib/domain/clients";
import { kiroCatalogueNote } from "@/lib/kiro-catalogue";
import { catalogueAccount, memoOf } from "@/lib/model-catalogue";
import { listModels } from "@/lib/model-list";
import { modelRungs, setDial, type ModelLevel, type ModelScope } from "@/lib/model-dials";
import { providerModelId } from "@/lib/account-token";
import { getClient } from "@/lib/store/bound/clients";
import { getProduct } from "@/lib/store/bound/products";
import { readPools, type PoolWorld } from "@/lib/pool-read";
import { readRoute } from "@/lib/read-memo";
import { noteSettingWrite } from "@/lib/people";
import { proofSessionLevelRefusal } from "@/lib/person-only";

export const dynamic = "force-dynamic";

/**
 * The rungs at one level, each carrying two dials — the model and the effort
 * — read and written by a Models card in Settings, and the only writer of
 * any of them anywhere in the app, which is what makes them deliberate rather
 * than a residue of the last thing anyone clicked (AFK-118, AFK-116). A
 * base, then one per job: the ones above a todo (AFK-149, AFK-336), the one
 * at client altitude (AFK-348), and the two on one.
 *
 * The level is All clients, or `?client=<id>` / `?product=<id>` (AFK-982),
 * and a write names it the same way in its body. A narrower level's rungs
 * are read through its own chain — a product's, then its client's, then All
 * clients' — so each row can say where an inherited value comes from.
 *
 * Every rung sends **both** the stored value and what will actually run, for
 * both dials, with where each comes from and what its clear would leave, so
 * the page never re-implements either chain. A second copy of the resolution
 * rule in the surface whose whole job is to say what is going to happen is
 * the one thing this shape exists to prevent.
 *
 * At a client or a product, `offered` lists the catalogue's models the
 * client's account can run (AFK-839), which is all its picker offers, and
 * `account` names that account for a row whose stored model it can't run.
 * Where that account isn't the catalogue's, `models` holds the catalogue's
 * values described for the level's account (`describedFor`, AFK-12362).
 */
type Level = { level: ModelLevel; scope: ModelScope };

async function levelOf(client: unknown, product: unknown): Promise<Level | { error: string } | null> {
  if (typeof product === "string" && product) {
    if (!(await getProduct(product))) return { error: `no product ${product}` };
    return { level: { kind: "product", id: product }, scope: { productId: product } };
  }
  if (typeof client === "string" && client) {
    if (!(await getClient(client))) return { error: `no client ${client}` };
    return { level: { kind: "client", id: client }, scope: { clientId: client } };
  }
  return null;
}

/**
 * Who may write a level's models: its Admin, and All clients' an Admin at
 * All's (AFK-1039); Proof session, a proof's steps on staging's fixture
 * board, a fixture product's alone (AFK-13307).
 */
function levelRefusal(req: Request, at: Level | null): Response | null {
  const refused = at?.scope.productId
    ? refusal(req, "admin", { kind: "product", id: at.scope.productId })
    : at?.scope.clientId
      ? refusal(req, "admin", { kind: "client", id: at.scope.clientId })
      : refusal(req, "adminAll", { kind: "all" });
  return refused ?? proofSessionLevelRefusal(req, at?.level.kind ?? "all", "models");
}

/** The level a write is noted at (AFK-1036): All clients, a client's or a product's. */
function noteScope(at: Level | null): "all" | `client:${string}` | `product:${string}` {
  if (at?.scope.productId) return `product:${at.scope.productId}`;
  if (at?.scope.clientId) return `client:${at.scope.clientId}`;
  return "all";
}

/**
 * The catalogue's models as the level's account runs them (AFK-12362): each
 * keeps its value, name and effort levels, and says what a pick runs there —
 * the ID the account maps it to, else that account's own catalogue entry as
 * a session on it last reported it, else nothing beside the alias. Never
 * All clients' account's words, such as the scripted CLI's. New objects:
 * the catalogue's are its memo's own. The level's catalogue is read from the
 * memo alone, since a fetch would wait on a CLI inside a look.
 */
function describedFor(account: Account, models: ModelInfo[]): ModelInfo[] {
  const own = memoOf(account.id)?.models ?? [];
  return models.map((m) => {
    const id = providerModelId(account, m.value);
    if (id && id !== m.value) return { ...m, description: `Runs as ${id} on ${account.name}` };
    const entry = own.find((o) => o.value === m.value);
    return { ...m, description: entry?.description ?? "" };
  });
}

/**
 * All clients' catalogue and the level's rungs, over one pool world (AFK-4109).
 * `kiro` says the catalogue is a Kiro seat's, for the card's words (AFK-8555).
 * At a level whose account isn't the catalogue's, the models are described
 * for the level's account (`describedFor`).
 */
async function state(world: PoolWorld | Promise<PoolWorld>, from: Account | Promise<Account>, catalogue: Promise<ModelInfo[]>, scope: ModelScope = {}) {
  const { base, jobs, account } = await modelRungs(scope, { world, catalogue });
  const all = await catalogue;
  const lead = await from;
  const models = account && account.id !== lead.id ? describedFor(account, all) : all;
  return {
    models,
    kiro: kiroCatalogueNote(lead),
    offered: account ? models.filter((m) => providerModelId(account, m.value) !== null).map((m) => m.value) : null,
    account: account ? { name: account.name, provider: account.provider } : null,
    base,
    jobs,
  };
}

export const GET = readRoute(async (req?: Request) => {
  const params = req ? new URL(req.url).searchParams : new URLSearchParams();
  const at = await levelOf(params.get("client"), params.get("product"));
  if (at && "error" in at) return NextResponse.json({ error: at.error }, { status: 404 });
  // The resolver validates against the catalogue fetched beside it, so a
  // retirement is visible on the same read that reports it.
  const world = readPools();
  const from = world.then(catalogueAccount);
  return NextResponse.json(await state(world, from, from.then(listModels), at?.scope));
});

/**
 * One dial on one rung per request — a pick is written the moment it is made,
 * and the full state comes back, so there is no Save button, no dirty state
 * and no optimistic reconciliation to get wrong.
 *
 * `model: null` / `effort: null` clears that dial on that rung, deleting its
 * row; presence is what says which dial is being written, so exactly one of
 * the two keys must appear. A non-null model is checked against the
 * catalogue, but only while there is one: an unreachable CLI must not make
 * the page unwritable in a way it never explains — the same exemption the
 * read path applies. Effort needs no such exemption, being checked against a
 * vocabulary rather than against the CLI.
 */
export async function PATCH(req: Request) {
  const body = await req.json().catch(() => ({}));
  if (body.job !== "base" && !isSessionJob(body.job)) {
    return NextResponse.json(
      { error: `job must be "base" or one of ${SESSION_JOBS.join(", ")}` },
      { status: 400 },
    );
  }
  const job: SessionJob | null = body.job === "base" ? null : body.job;
  const at = await levelOf(body.client, body.product);
  if (at && "error" in at) return NextResponse.json({ error: at.error }, { status: 404 });
  const refused = levelRefusal(req, at);
  if (refused) return refused;

  const writesModel = "model" in body;
  const writesEffort = "effort" in body;
  if (writesModel === writesEffort) {
    return NextResponse.json(
      { error: "exactly one of model or effort must be given" },
      { status: 400 },
    );
  }

  // One pool world for the catalogue's account, the level's members and the state answered.
  const world = await readPools();
  const from = await catalogueAccount(world);
  const models = await listModels(from);
  const catalogue = Promise.resolve(models);

  if (writesEffort) {
    const effort = body.effort;
    if (effort !== null && !isEffortLevel(effort)) {
      return NextResponse.json(
        { error: "effort must be an effort level or null" },
        { status: 400 },
      );
    }
    await setDial("effort", job, effort, at?.level);
    // Who changed it (AFK-1036).
    await noteSettingWrite(req, noteScope(at), "settings.models", { job: body.job, effort });
    return NextResponse.json(await state(world, from, catalogue, at?.scope));
  }

  const model = body.model;
  if (model !== null && typeof model !== "string") {
    return NextResponse.json({ error: "model must be a string or null" }, { status: 400 });
  }
  if (
    model !== null &&
    models.length > 0 &&
    !models.some((m) => m.value === model || m.resolvedModel === model)
  ) {
    return NextResponse.json({ error: `no such model: ${model}` }, { status: 400 });
  }

  // A narrower level holds only what some account in its pool can run
  // (AFK-2754): the pick passes over a member that doesn't map it.
  if (model !== null && at) {
    const level = at.scope.productId ? { kind: "product" as const, id: at.scope.productId } : { kind: "client" as const, id: at.scope.clientId! };
    const members = world.poolOf(level).members.map((m) => m.account);
    if (members.length > 0 && !members.some((account) => providerModelId(account, model) !== null)) {
      const names = members.map((a) => a.name);
      const named = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
      return NextResponse.json(
        { error: `${named} ${names.length === 1 ? "doesn't" : "don't"} map ${model}: map it in All clients › Model accounts first` },
        { status: 400 },
      );
    }
  }

  await setDial("model", job, model, at?.level);
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, noteScope(at), "settings.models", { job: body.job, model });
  return NextResponse.json(await state(world, from, catalogue, at?.scope));
}
