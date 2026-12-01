import type { AccountUses } from "./domain/clients";

const possessive = (name: string) => (name.endsWith("s") ? `${name}'` : `${name}'s`);

function listed(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * What uses an account, as one phrase (AFK-8556): "All clients' pool, the
 * pin on AFK-12 and 2 sessions not yet ended". Null where nothing does, so
 * the account may be removed.
 */
export function accountUsesWords(uses: AccountUses | undefined): string | null {
  if (!uses) return null;
  const parts: string[] = [];
  for (const pool of uses.pools ?? []) parts.push(`${possessive(pool)} pool`);
  if (uses.todos?.length) parts.push(`the ${uses.todos.length === 1 ? "pin" : "pins"} on ${listed(uses.todos)}`);
  if (uses.shares?.length) parts.push(`${uses.shares.length === 1 ? "a share" : "shares"} with ${listed(uses.shares)}`);
  if (uses.sessions) parts.push(`${uses.sessions} ${uses.sessions === 1 ? "session" : "sessions"} not yet ended`);
  return parts.length > 0 ? listed(parts) : null;
}

/** The ⋯ menu's line in place of Remove, on an account something uses. */
export function cantRemoveLine(uses: AccountUses | undefined): string | null {
  const words = accountUsesWords(uses);
  return words ? `Can't be removed while it's used by ${words}.` : null;
}

/** The route's refusal of a removal, naming the account and what uses it. */
export function removalRefusal(name: string, uses: AccountUses | undefined): string | null {
  const words = accountUsesWords(uses);
  return words ? `${name} can't be removed while it's used by ${words}.` : null;
}
