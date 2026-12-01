import { BROWSER_PLATFORMS, CLICK_OP_PLATFORMS, servesStandIn, STAND_IN_PATH, STAND_IN_PLATFORM, type ClickOpPlatform } from "./click-op-platforms";

/** A built-in's hosts: its own, or where they depend on the client, words for them. */
function builtInHosts(p: ClickOpPlatform): string {
  if (p.hosts.length) return p.hosts.join(" · ");
  return "the hosts of your access portal and its region, which each click op names";
}

/**
 * afk's own platforms on the Click-op platforms card, a line each (AFK-11817,
 * row C6): its hosts, and where afk reads no account on it (AFK-11783), that
 * afk's browser doesn't offer it. On a copy that serves the stand-in, the
 * stand-in too.
 */
export function builtInLines(env: Record<string, string | undefined> = process.env): string[] {
  const offered = new Set(BROWSER_PLATFORMS.map((p) => p.name));
  const lines = CLICK_OP_PLATFORMS.map(
    (p) => `${p.name}: ${builtInHosts(p)}${offered.has(p.name) ? "" : " · not offered in afk's browser until afk reads its account"}`,
  );
  return servesStandIn(env) ? [...lines, `${STAND_IN_PLATFORM}: this copy's own pages under ${STAND_IN_PATH}, on a copy alone`] : lines;
}
