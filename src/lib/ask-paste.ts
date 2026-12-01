import path from "node:path";
import { parse as parseYaml } from "yaml";
import { getClient } from "./store/bound/clients";
import {
  claimCredentialChange,
  createChangingCredential,
  endCredentialChange,
  listClientCredentials,
  listCredentials,
  markCredentialWritten,
  moveCredentialReach,
  removeCredential,
} from "./store/bound/credentials";
import { recordSettingWrite } from "./store/bound/people";
import { getProduct, getTodo } from "./store/bound/products";
import { addCredential, readPastedCredential, ReachMoved, replaceCredentialContent } from "./credential-files";
import { pasteStep } from "./holds";
import { CREDENTIALS_DIR } from "./repo-path";
import { closeDone, type AskCloseResult, type AskCloseWorld } from "./ask-close";
import { CREDENTIAL_JOB_LABEL, type Credential, type ReachMove } from "./domain/credentials";
import { type Actor } from "./domain/jobs";
import type { Product } from "./domain/products";
import type { AskKeyPaste } from "./domain/credentials";

/**
 * The paste step (AFK-684, the plan's Decided 18): an ask that ends in a
 * key takes the key itself. The value comes from the user's browser to this
 * route's caller and is written through the Credentials card's own write
 * path — a new row and file, or, where a row of the variable already reaches
 * exactly the slot's jobs and todos, its file replaced in place as the
 * card's *Replace file* does, keeping the row (`rowForSlot`). It never passes through a session, so no transcript
 * holds it, and nothing sends it back. Saving then closes the ask done
 * through its credential check, which passes.
 *
 * A plain slot (AFK-1173) took a value that is no key here, and closed the
 * ask on Save. Since AFK-10867 it reads as a text field on its step
 * (`fieldsOf`), saved on the step's tick and closed on Done
 * (`ask-answers.ts`), so a paste into one is refused.
 */
/**
 * The row a key slot replaces, or null where it adds one (AFK-4005). A
 * variable can be on a card more than once, each row for jobs no other row
 * of it reaches, so the slot's jobs decide, never the variable alone: no row
 * reaching any of them is a new row; one reaching exactly them (and exactly
 * the slot's todos) is replaced in place. Anything else would take the key
 * from, or give it to, sessions the slot doesn't name, so it is refused,
 * naming the row to change on the card. Narrowing a row is the card's act
 * (*Change reach*), never a paste's.
 *
 * A retired row (AFK-11139) reaches nothing, so it touches no slot: one
 * reaching exactly the slot's jobs and todos is replaced and revived
 * (`storeKey`), since reviving grants nothing a new row for the slot
 * wouldn't, and any other is left as a new row would leave it (AFK-11740).
 */
export function rowForSlot(onCard: Credential[], slot: AskKeyPaste, todoIds: string[]): Credential | null {
  const touching = onCard.filter((c) => touchesSlot(c, slot));
  if (touching.length === 0) return retiredForSlot(onCard, slot, todoIds);
  const [row] = touching;
  if (touching.length === 1 && sameSet(row.jobs, slot.jobs) && sameSet(row.todos, todoIds)) return row;
  const card = slot.scope === "client" ? "the client's Credentials card" : "this product's Credentials card";
  const reach = touching.map(sayReach).join(" and ");
  throw new PasteRefused(
    `${slot.name} on ${card} already reaches ${reach}, and this key is for ${sayReach({ jobs: slot.jobs, todos: todoIds })}. ` +
      `Change ${touching.length === 1 ? "that row's" : "those rows'"} reach on the card, or remove ${touching.length === 1 ? "it" : "them"}, then save the key again.`,
    409,
  );
}

/** A live row of the slot's variable reaching any of its jobs. */
function touchesSlot(c: Credential, slot: AskKeyPaste): boolean {
  return !c.retiredAt && c.envVar === slot.name && c.jobs.some((job) => slot.jobs.includes(job));
}

/** The retired row of the slot's variable reaching exactly its jobs and todos, which the key revives (AFK-11740). */
function retiredForSlot(onCard: Credential[], slot: AskKeyPaste, todoIds: string[]): Credential | null {
  const exact = (c: Credential) => sameSet(c.jobs, slot.jobs) && sameSet(c.todos, todoIds);
  return onCard.find((c) => c.retiredAt !== null && c.envVar === slot.name && exact(c)) ?? null;
}

function sameSet<T>(a: T[], b: T[]): boolean {
  const [x, y] = [new Set(a), new Set(b)];
  return x.size === y.size && [...x].every((v) => y.has(v));
}

function sayReach(c: Pick<Credential, "jobs" | "todos">): string {
  const jobs = c.jobs.map((job) => CREDENTIAL_JOB_LABEL[job]).join(", ");
  return c.todos.length > 0 ? `${jobs} on ${c.todos.length === 1 ? "one todo" : `${c.todos.length} todos`}` : jobs;
}

/** A slot's todos as ids, as a row holds them; a todo gone since is refused, writing nothing. */
export async function slotTodoIds(refs: string[], productId: string): Promise<string[]> {
  const ids: string[] = [];
  for (const ref of refs) {
    const todo = await getTodo(ref);
    if (!todo || todo.productId !== productId) throw new PasteRefused(`No todo ${ref} on this product.`, 409);
    if (!ids.includes(todo.id)) ids.push(todo.id);
  }
  return ids;
}

export async function pasteKey(
  idOrRef: string,
  value: unknown,
  opts: { world?: AskCloseWorld; dir?: string; person?: Actor | null } = {},
): Promise<AskCloseResult> {
  const dir = opts.dir ?? CREDENTIALS_DIR;
  const ask = await getTodo(idOrRef);
  if (!ask) throw new PasteRefused(`no todo ${idOrRef}`, 404);
  if (ask.hold !== "ask" || ask.state !== "open") throw new PasteRefused(`${ask.ref} is not an open ask`, 409);
  const slot = pasteStep(ask);
  if (!slot) throw new PasteRefused(`${ask.ref} takes no key in place`, 409);
  // A plain slot reads as a text field since AFK-10867 (decision 16): saved on its step's tick, closed on Done.
  if (slot.plain) throw new PasteRefused(`${ask.ref}'s ${slot.name} is an answer on its step: type it there and tick the step, then press Done.`, 409);
  const pasted = readPastedCredential(value);
  if ("error" in pasted) throw new PasteRefused(pasted.error.replace("the file's contents", "the key"), 400);
  refuseFlattened(slot, pasted.content);
  const product = await getProduct(ask.productId);
  if (!product) throw new PasteRefused(`${ask.ref}'s product is gone`, 404);
  await storeKey(product, slot, pasted.content, { dir, by: { person: opts.person } });
  return await closeDone(ask.id, { world: opts.world, via: "paste", by: "user", person: opts.person ?? null });
}

/** A paste refused where it reads as a file that lost its line breaks (`lostLineBreaks`), naming the card that keeps them. */
function refuseFlattened(slot: AskKeyPaste, content: string): void {
  if (!lostLineBreaks(content)) return;
  const card = slot.scope === "client" ? "the client's Credentials card" : "this product's Credentials card";
  throw new PasteRefused(
    `${slot.name} came in as one line, and reads as a file that lost its line breaks: this field keeps only one line. ` +
      `Save the file on ${card} instead, with Replace file on its ${slot.name} row or + Credential, where Or choose a file… keeps it whole.`,
    400,
  );
}

/**
 * A pasted key that is a file flattened onto one line (AFK-12132): a browser
 * drops the line breaks of what is pasted into the one-line field. A PEM
 * block left that way, or a YAML document such as a kubeconfig, which then
 * holds three or more `key: ` mappings and no longer parses. A one-line
 * secret, however its characters run, holds neither, so it passes.
 */
export function lostLineBreaks(content: string): boolean {
  const key = content.trim();
  if (key.includes("\n")) return false;
  if (key.includes("-----BEGIN ")) return true;
  if ((key.match(/(?:^|\s)[A-Za-z][\w.-]*:\s/g) ?? []).length < 3) return false;
  try {
    parseYaml(key);
    return false;
  } catch {
    return true;
  }
}

/**
 * A key written into a slot through the Credentials card's own write path
 * (AFK-684): a new row and file, or the row that reaches exactly the slot's
 * jobs and todos with its file replaced in place (`rowForSlot`). A paste
 * writes through it, and so does a click op's driver keeping a key from a
 * page (`keep_from_page`, AFK-10225), so the card lists either under the
 * slot's name, jobs and todos. A retired row it replaces is revived, its
 * key written while it still reaches nothing, then its reach set again as
 * *Change reach* sets it, and recorded naming `by` (AFK-11740).
 */
export async function storeKey(product: Product, slot: AskKeyPaste, content: string, opts: { dir?: string; by?: KeyWriter } = {}): Promise<void> {
  const { dir = CREDENTIALS_DIR, by = {} } = opts;
  const onCard = slot.scope === "client" ? await listClientCredentials(product.clientId) : await listCredentials(product.id);
  const todoIds = await slotTodoIds(slot.todos ?? [], product.id);
  const existing = rowForSlot(onCard, slot, todoIds);
  if (existing) await replaceRow(existing, content, product, by);
  else await addRow(product, slot, content, dir);
}

/** The slot's row with its key replaced in place, a retired one revived after (AFK-11740). */
async function replaceRow(existing: Credential, content: string, product: Product, by: KeyWriter): Promise<void> {
  try {
    await replaceCredentialContent(existing, content, { claim: (change) => claimCredentialChange(existing.id, change), end: endCredentialChange });
  } catch (err) {
    if (!(err instanceof ReachMoved)) throw err;
    throw new PasteRefused(err.message, 409);
  }
  await markCredentialWritten(existing.id);
  if (existing.retiredAt) await revive(existing, product, by);
}

/** A new row and file for the slot, as the card's *+ Credential* adds one. */
async function addRow(product: Product, slot: AskKeyPaste, content: string, dir: string): Promise<void> {
  const owner = slot.scope === "client" ? { clientId: product.clientId } : { productId: product.id };
  try {
    await addCredential({
      owner,
      ownerName: slot.scope === "client" ? ((await getClient(product.clientId))?.name ?? product.clientId) : product.slug,
      envVar: slot.name,
      jobs: slot.jobs,
      content,
      dir: slot.scope === "client" ? path.join(/*turbopackIgnore: true*/ dir, "clients") : dir,
      create: (filePath, change) => createChangingCredential({ owner, envVar: slot.name, jobs: slot.jobs, filePath, todos: slot.todos ?? [] }, change),
      remove: removeCredential,
      end: endCredentialChange,
    });
  } catch (err) {
    throw new PasteRefused((err as Error).message, 409);
  }
}

/** Who wrote a key into a slot: the person who pasted it, or the session driving a click op's `keep_from_page`. */
export type KeyWriter = { person?: Actor | null; session?: string };

/**
 * A retired row a slot matched, live again with its own reach, or the paste
 * refused naming it: revived only while it is still retired at the reach
 * the slot matched (AFK-12112), so a Change reach made as the key was saved
 * stands.
 */
async function revive(row: Credential, product: Product, by: KeyWriter): Promise<void> {
  let moved: ReachMove;
  try {
    moved = await moveCredentialReach(row.id, row, { jobs: row.jobs, todos: row.todos, retiredAt: null });
  } catch (err) {
    throw new PasteRefused(`${row.envVar} has a retired row on this product's Credentials card that couldn't be revived: ${(err as Error).message}`, 409);
  }
  if (!("moved" in moved)) {
    const now = moved.held;
    if (!now) throw new PasteRefused(`${row.envVar}'s retired row went from this product's Credentials card as the key was saved: save it again.`, 409);
    throw new PasteRefused(
      `${row.envVar}'s retired row on this product's Credentials card changed as the key was saved: it ${now.retiredAt ? "is retired at" : "now reaches"} ${sayReach(now)}. Save the key again.`,
      409,
    );
  }
  await recordSettingWrite({
    person: by.person ?? null,
    scope: `product:${product.id}`,
    what: "product.credential.update",
    value: {
      id: row.id,
      envVar: row.envVar,
      action: by.session ? "revived by keep_from_page" : "revived by paste",
      ...(by.session ? { by: { session: by.session } } : {}),
    },
  });
}

/** A paste the route refuses, with the status it answers. */
export class PasteRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
