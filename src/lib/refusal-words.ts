/**
 * What a gate's refusal says where nobody else is in its group (AFK-3935):
 * that nobody is one yet, or that the only one asked for it, then who can
 * make somebody one and where. The reader, where they are Admin at the
 * scope; otherwise the scope's Admins by name, and the chart's who haven't
 * signed in yet as `adminsToAsk` labels them. Pure, so a still draws the
 * same words a press is refused with.
 */
export function emptyGroupRefusal(args: {
  /** The group's label, one of it: "Policy approver". */
  label: string;
  /** The gate's scope, by name. */
  where: string;
  readerIsAdmin: boolean;
  admins: readonly string[];
  /** Who asked, where they are the group's only member: "you" where the reader asked, else their name. */
  asker?: string | null;
}): string {
  const { label, where, readerIsAdmin, admins, asker } = args;
  const head = !asker
    ? `Nobody is a ${label} at ${where} yet, so nobody can answer it.`
    : asker === "you"
      ? `You're the only ${label} at ${where}, so it needs a second.`
      : `${asker} is the only ${label} at ${where}, and asked for it, so it needs a second.`;
  const people = `on People, in the Settings of ${where}`;
  if (readerIsAdmin) return `${head} You're an Admin there, so you can make ${asker === "you" ? "someone else" : "yourself or someone else"} a ${label} ${people}.`;
  if (!admins.length) return `${head} An Admin of ${where} can make someone one ${people}.`;
  const who = admins.length === 1 ? `${admins[0]}, an Admin of ${where},` : `${namesList(admins)}, Admins of ${where},`;
  return `${head} ${who} can make someone one ${people}.`;
}

/** "Sam Okafor", "Sam Okafor and Jo Bell", "Sam, Jo and Avery". */
export function namesList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
