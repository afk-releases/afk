/**
 * Whether this afk is a hub (AFK-810): afk's server in the `afk-hub` chart,
 * behind its front door on a cluster, rather than on a Mac. Set by the chart
 * as `AFK_HUB=1`.
 *
 * A hub runs no session itself: each runs as a Sandbox in the cell that
 * serves its client (AFK-639, `cells/sessions.ts`). Nor does it
 * run what shells out to the Mac's own tools: the pod listener, the simulator, resource, images and VM disk sweeps, and the
 * release checker. Its lander's checks run as pods in cells (AFK-812). Everything else boots as on a Mac,
 * the Mac coordinator included, since Mac agents dial into the hub. Its side
 * port serves machines' channels through the door's `/ws` on the machines
 * hostname (AFK-965): a Mac's streams and tunnels, and a pod's simulator
 * pipes; and people's through `/ws` on the board's (AFK-1124): the nudges,
 * and the terminal, whose shells are each person's own shell pod
 * (`shell-pods/`), never a process in the hub's container.
 */
export function onHub(): boolean {
  return process.env.AFK_HUB === "1";
}
