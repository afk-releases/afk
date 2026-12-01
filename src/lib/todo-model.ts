import type { Account } from "./domain/clients";
import type { KiroListed } from "./kiro-management";
import { mapModel } from "./account-token";
import { dialsFor } from "./model-dials";
import { readSeatListed } from "./kiro-catalogue";

/*
 * The Kiro model a todo pinned to a Kiro account names (AFK-8575): its Do
 * starts and resumes on that ID as the seat names it, Auto and models that
 * aren't Claude's included, past the dials and the account's model map
 * (`pinnedKiroModel`, `session-runner.ts`). It is a narrow way to measure a
 * model a replay hasn't judged; Settings, the pickers and the map still take
 * Claude's models only (decision 17 of plan 6d6ae3a7), and the pickers Auto
 * beside them (AFK-9120).
 */

/** What the Model menu offers: the seat's whole list, and the Kiro ID the dials give the todo's Do now, which "Same as Settings" names. */
export interface PinModelChoices {
  models: KiroListed[];
  settings: string | null;
}

/**
 * How long a person's press waits on the seat's list (AFK-8575): the vault,
 * the credential and every page of ListAvailableModels together, well inside
 * the door's 15 s cut (Verification standard 2.33). A route takes its
 * deadline as the request arrives.
 */
export const SEAT_READ_MS = 6_000;

/**
 * How far a timer may end before `Date.now()` reaches the deadline it was
 * armed for (AFK-10915): Node times it on libuv's millisecond loop clock, not
 * the wall clock, so the two can part by a millisecond. A timer that ends
 * within this of the deadline waits out the rest, and never past the armed
 * wait and this again, so a wall clock set back mid-press, or held still,
 * can't stretch the press.
 */
const CLOCK_GRAIN_MS = 5;

/** The deadline a request reading the seat takes as it arrives. */
export const seatDeadline = (now = Date.now()) => now + SEAT_READ_MS;

/** The line a press reads past its deadline. */
export const lateLine = (account: Pick<Account, "name">) => `Couldn't read ${account.name}'s models in time`;

/**
 * The pinned seat's list as it reads now, or the line saying it can't be
 * read: by `deadline`, or not in time. The read itself may run on past the
 * deadline; nothing waits for it.
 */
export async function pinModelChoices(
  account: Account,
  productId: string,
  deadline: number,
  reads: { listed: (account: Account) => Promise<KiroListed[]> } = { listed: readSeatListed },
): Promise<PinModelChoices | { error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    const wait = Math.max(0, deadline - Date.now());
    const bound = performance.now() + wait + CLOCK_GRAIN_MS;
    const fire = () => {
      const left = deadline - Date.now();
      if (left > 0 && left <= CLOCK_GRAIN_MS && performance.now() < bound) timer = setTimeout(fire, left);
      else resolve("late");
    };
    timer = setTimeout(fire, wait);
  });
  let models: KiroListed[] | "late";
  try {
    models = await Promise.race([reads.listed(account), late]);
  } catch (e) {
    return { error: `Couldn't read ${account.name}'s models: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    clearTimeout(timer);
  }
  if (models === "late") return { error: lateLine(account) };
  return { models, settings: await settingsModel(account, productId) };
}

/** The Kiro ID a Do on this product runs on this account with no model named: its dials, through the account's map. */
async function settingsModel(account: Account, productId: string): Promise<string | null> {
  try {
    const { model } = await dialsFor("do", { productId });
    return mapModel(account, model) ?? null;
  } catch {
    return null;
  }
}
