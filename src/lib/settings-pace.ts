import type { Product } from "./domain/products";
import type { SettingsWords, SettingsWrite } from "./domain/click-ops";
import { askableProducts } from "./reach";
import { getClient } from "./store/bound/clients";
import { getProduct, listProducts } from "./store/bound/products";
import { recordAfkRead } from "./store/bound/reach";
import { cents, dollars, HELD_AT_ZERO } from "./pace-words";

/*
 * A product's pace as a Settings click op (AFK-11306): the write Plan's pace
 * popover makes, filed by an ops manager for a pace a person decided, so the
 * approver's one Approve sends Plan's own PUT. The product it paces is the
 * ops manager's own unless it names another within `askableProducts`, the
 * reach afk gives putting something to a product's people: a sibling of its
 * client unless the client keeps its products apart, and from afk's own
 * product any product, each such naming logged for that product's client.
 */

type PaceWrite = Extract<SettingsWrite, { write: "product_pace" }>;

/** What `file_ask` hands for a pace: the dollars a day, or null for unpaced, and the product by name or id. */
export interface PaceInput {
  pace?: number | null;
  product?: string;
}

/** The product a pace names, or the filer's own; one outside its reach reads as one that isn't there, so a name confirms nothing. */
async function pacedProduct(wanted: string | undefined, productId: string): Promise<Product> {
  const name = wanted?.trim();
  if (!name) {
    const own = await getProduct(productId);
    if (!own) throw new Error("no such product");
    return own;
  }
  const askable = await askableProducts(productId);
  const within = (p: Product | null | undefined) => (p && (!askable || askable.has(p.id)) ? p : undefined);
  const product = within(await getProduct(name)) ?? (await listProducts()).find((p) => within(p) && p.name.toLowerCase() === name.toLowerCase());
  if (!product) throw new Error(`no product ${JSON.stringify(name)} — list_products gives each product's id and name`);
  return product;
}

/** Dollars a day the pace route takes: a finite number, at least 0. */
const isPace = (n: number) => Number.isFinite(n) && n >= 0;

/** Resolve a pace `file_ask` was handed, or refuse it. */
export async function readPaceWrite(input: PaceInput, productId: string): Promise<PaceWrite> {
  const pace = input.pace;
  if (pace === undefined) throw new Error("product_pace gives the pace in dollars a day, as pace, or null to run the product unpaced");
  if (pace !== null && !isPace(pace)) throw new Error("product_pace's pace is a number of dollars a day, at least 0, or null");
  const product = await pacedProduct(input.product, productId);
  return { write: "product_pace", productId: product.id, usdPerDay: pace === null ? null : cents(pace) };
}

/** A pace filed for another client's product, which only afk's own product reaches, goes in that client's log. */
export async function notePaceAcross(w: PaceWrite, productId: string, sessionId: string): Promise<void> {
  const [own, paced] = [await getProduct(productId), await getProduct(w.productId)];
  if (!own || !paced) return;
  if (own.clientId === paced.clientId) return;
  await recordAfkRead({ sessionId, clientId: paced.clientId, kind: "read", what: `Filed a click op setting ${paced.name}'s pace to ${figure(w.usdPerDay)}` });
}

/** "$150 a day", "$0.50 a day", "$0 a day", or "No pace", as the popover says it. */
function figure(usd: number | null): string {
  return usd === null ? "No pace" : `${dollars(usd)} a day`;
}

function effectOf(name: string, was: number | null, to: number | null): string {
  if (was === to) return `Nothing changes: ${name} already runs ${to === null ? "unpaced" : `at ${figure(to)}`}.`;
  const not = was === null ? "unpaced" : `at ${figure(was)}`;
  if (to === null) return `${name} runs unpaced from now on, not ${not}: afk holds none of its new Dos to a pace.`;
  if (to === 0) return `${name}'s pace is $0 a day from now on, not ${was === null ? "unpaced" : figure(was)}. ${HELD_AT_ZERO}`;
  return `afk holds ${name}'s new Dos to ${figure(to)} from now on, not ${not}; Dos already running carry on.`;
}

/** What the pane says a pace does, from the write and the product as it stands now; its client named where it isn't the filer's. */
export async function paceWords(w: PaceWrite, from: string | undefined, step: string): Promise<SettingsWords | null> {
  const product = await getProduct(w.productId);
  if (!product) return null;
  const filer = from ? await getProduct(from) : null;
  const client = filer && filer.clientId !== product.clientId ? await getClient(product.clientId) : null;
  const was = product.paceUsdPerDay;
  return {
    effect: effectOf(product.name, was, w.usdPerDay),
    diffLabel: `${product.name}'s pace${client ? `, on ${client.name}` : ""}`,
    rows: rowsOf(was, w.usdPerDay),
    changes: `afk's ${client ? `${client.name} › ` : ""}${product.name} › Plan › Pace`,
    undo: undoOf(product.name, was, w.usdPerDay),
    step,
  };
}

function rowsOf(was: number | null, to: number | null): SettingsWords["rows"] {
  if (was === to) return [{ text: figure(was), change: "kept" }];
  return [{ text: figure(was), change: "removed" }, { text: figure(to), change: "added" }];
}

function undoOf(name: string, was: number | null, to: number | null): string {
  if (was === to) return "Nothing to undo";
  return was === null ? `Set ${name} to run unpaced again on its Plan` : `Set ${name}'s pace back to ${figure(was)} on its Plan`;
}

/** Whether the product holds the pace the write sets. */
export async function paceMade(w: PaceWrite): Promise<boolean> {
  const product = await getProduct(w.productId);
  return product != null && product.paceUsdPerDay === w.usdPerDay;
}
