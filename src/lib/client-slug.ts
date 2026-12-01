import { repoDirName } from "./repo-path";

/**
 * A client's slug (AFK-829): what `/c/<slug>/…` names it by. From its name,
 * as a product's is, and frozen at creation the same way, so a link to a
 * client survives a rename. Unique among clients; a collision takes the
 * first free `-2`, `-3`, as a product's does.
 */
export function clientSlug(name: string, taken: Iterable<string>): string {
  const base = repoDirName(name);
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}
