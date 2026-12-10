import { NextResponse } from "next/server";
import { listAccountShares } from "@/lib/store/bound/accounts";
import { getProduct, getTodo, setTodoAccount, setTodoAccountModel } from "@/lib/store/bound/products";
import { byPersonIf } from "@/lib/domain/todos";
import { actorFrom } from "@/lib/actor";
import { sightFrom } from "@/lib/access";
import { may, type Sight } from "@/lib/sight";
import { noteSettingWrite } from "@/lib/people";
import { notAPersonRefusal } from "@/lib/person-only";
import { pressedByFrom } from "@/lib/proof-session";
import { readPools } from "@/lib/pool-read";
import { grantRefusal, pinnableAccounts } from "@/lib/todo-account";
import { holderAsk } from "@/lib/session-pick";
import { lateLine, pinModelChoices, seatDeadline } from "@/lib/todo-model";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** Whether the reader chooses what a todo is pinned to: an Admin at All clients, or Proof session on a product it is Admin of, as its PATCH is held (AFK-13307). */
function choosesPin(req: Request, sight: Sight, productId: string): boolean {
  return may(sight, "adminAll", { kind: "all" }) || (!!pressedByFrom(req) && may(sight, "admin", { kind: "product", id: productId }));
}

/**
 * The account a todo's Do runs on, outside every pool (AFK-7264): the todo
 * page's Runs on row, and the Kiro model named beside a Kiro pin (AFK-8575).
 *
 * GET answers the pinned account by its display name, or null for the
 * product's pool, with the product's name for "Same as <product>", whether
 * the account is a Kiro seat, and the Kiro model named on the pin or null.
 * For an Admin at All clients it also lists `options`, the accounts the
 * todo's client may run on (`pinnableAccounts`) and whose holder lets them
 * serve this todo (AFK-10261); nobody else is shown them, but Proof session
 * on a product it is Admin of (AFK-13307), which may pin there.
 * `?models=1`, an Admin at All clients' alone, or Proof session's, reads the pinned seat's own
 * list instead (`pinModelChoices`): what the Model menu offers. A read of the
 * seat waits at most `SEAT_READ_MS` from the request's arrival, and past it
 * answers 504 in words, well inside the door's cut.
 *
 * PATCH `{ accountId }` pins it, and `{ accountId: null }` gives it back to
 * its product's pool; either clears the model. `{ model }` names a model the
 * pinned Kiro seat lists, and `{ model: null }` clears it. Only a person's
 * press: the route manifest asks for an Admin at All clients, and the route
 * refuses every session, driver and machine token. Proof session, a proof's
 * steps on staging's fixture board, presses it too, on a todo of a product
 * it is Admin of, which the manifest's `fixture` rule holds (AFK-13307). It refuses an account the
 * client may not run on, one the holder rule keeps from this todo's work
 * (`account-holder.ts`, asked as each start asks it), and a model where the pin isn't a Kiro seat or the seat doesn't list it, and
 * writes the model only while the todo is still pinned to the seat it was
 * checked against, and only within its deadline. Each
 * write is in `setting_writes` with the person and the time. A live Do keeps
 * the account and model it was spawned on until its next spawn, which takes
 * the pin.
 */
export async function GET(req: Request, { params }: Params) {
  const deadline = seatDeadline();
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  const product = await getProduct(todo.productId);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  const pools = await readPools();
  const pinned = todo.accountId ? pools.accounts.get(todo.accountId) : undefined;
  const admin = choosesPin(req, sightFrom(req), product.id);
  if (new URL(req.url).searchParams.get("models") === "1") {
    if (!admin) return NextResponse.json({ error: "only an Admin at All clients chooses a todo's model" }, { status: 403 });
    if (pinned?.provider !== "kiro") return NextResponse.json({ error: "this todo isn't pinned to a Kiro account" }, { status: 409 });
    const choices = await pinModelChoices(pinned, product.id, deadline);
    if ("error" in choices) return NextResponse.json(choices, { status: choices.error === lateLine(pinned) ? 504 : 502 });
    return NextResponse.json(choices);
  }
  const account = todo.accountId ? { id: todo.accountId, name: pinned?.name ?? "An account that is gone", kiro: pinned?.provider === "kiro" } : null;
  const model = account?.kiro ? (todo.accountModel ?? null) : null;
  if (!admin) return NextResponse.json({ account, model, product: { name: product.name } });
  const pinnable = pinnableAccounts(product, pools, await listAccountShares());
  const held = await holderAsk(todo.owner, { kind: "product", id: product.id }, pinnable);
  const options = pinnable.filter((a) => held(a) === null).map((a) => ({ id: a.id, name: a.name }));
  return NextResponse.json({ account, model, product: { name: product.name }, options });
}

export async function PATCH(req: Request, { params }: Params) {
  const deadline = seatDeadline();
  const refused = notAPersonRefusal(req, "Pinning a todo to an account");
  if (refused) return refused;
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = (await req.json().catch(() => null)) as { accountId?: unknown; model?: unknown } | null;
  if (body && "model" in body) return await patchModel(req, todo, body.model, deadline);
  const accountId = body?.accountId;
  if (accountId !== null && typeof accountId !== "string") {
    return NextResponse.json({ error: "send { accountId }: an account's id, or null for the product's pool; or { model }" }, { status: 400 });
  }
  const product = await getProduct(todo.productId);
  if (!product) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (accountId !== null) {
    const pools = await readPools();
    const account = pools.accounts.get(accountId);
    if (!account) return NextResponse.json({ error: `no account ${accountId}` }, { status: 400 });
    const why = grantRefusal(account, product, pools, await listAccountShares()) ?? (await holderAsk(todo.owner, { kind: "product", id: product.id }, [account]))(account);
    if (why) return NextResponse.json({ error: why }, { status: 403 });
  }
  const now = await setTodoAccount(byPersonIf(await actorFrom(req)), todo.id, accountId);
  await noteSettingWrite(req, `product:${todo.productId}`, "todo.account", { todo: todo.ref, account: accountId });
  return NextResponse.json({ accountId: now?.accountId ?? accountId });
}

/** `{ model }`: the Kiro model a pinned todo's Do runs on, checked against the seat's own list as it reads now (AFK-8575). */
async function patchModel(req: Request, todo: { id: string; ref: string; productId: string; accountId: string | null }, model: unknown, deadline: number) {
  if (model !== null && (typeof model !== "string" || !model.trim())) {
    return NextResponse.json({ error: "send { model }: a model the pinned Kiro seat lists, or null for the one Settings gives" }, { status: 400 });
  }
  const pinned = todo.accountId ? (await readPools()).accounts.get(todo.accountId) : undefined;
  if (pinned?.provider !== "kiro") return NextResponse.json({ error: "only a todo pinned to a Kiro account names a model" }, { status: 409 });
  if (model !== null) {
    const choices = await pinModelChoices(pinned, todo.productId, deadline);
    if ("error" in choices) return NextResponse.json(choices, { status: choices.error === lateLine(pinned) ? 504 : 502 });
    if (!choices.models.some((m) => m.id === model)) return NextResponse.json({ error: `${pinned.name} doesn't list ${model}` }, { status: 400 });
    // Answered past the press's deadline, the door may already have told the person it failed: write nothing.
    if (Date.now() > deadline) return NextResponse.json({ error: lateLine(pinned) }, { status: 504 });
  }
  // Only onto the pin it was checked against: one moved meanwhile leaves the model unwritten (Verification standard 2.6).
  const wrote = await setTodoAccountModel(byPersonIf(await actorFrom(req)), todo.id, pinned.id, model);
  if (!wrote) return NextResponse.json({ error: "This todo's account changed; choose the model again" }, { status: 409 });
  await noteSettingWrite(req, `product:${todo.productId}`, "todo.account_model", { todo: todo.ref, account: pinned.id, model });
  return NextResponse.json({ model });
}
