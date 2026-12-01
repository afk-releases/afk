import { nobodyToAnswer } from "./inbox-address";
import { tellRole } from "./role-words";
import { wireSessionFactories } from "./session-factories";
import { wirePodHello, wireRunnerSilence } from "./runner-link";
import { offerPodSockets } from "./simulators";
import { notePodPages } from "./screens";
import { onCellReport, onClientMoved } from "./cells/coordinator";
import { endIdleOnReports } from "./cells/room-ends";
import { runnerSilenceExcused } from "./cells/agent-gap";
import { followClientMove } from "./session-revives";
import { log } from "./log";
// Loaded for what it wires (AFK-5226): the session manager sets the seams
// the session's concerns call above them as it loads, and since SM9 nothing
// on the boot's path imports it for anything else.
import "./session-manager";

/**
 * The session wiring that needs no harness tool (AFK-11079): who can answer
 * a stored card, the words told to a role, a pod's runner's hello and
 * silence, a client's move and a cell's reports, and the session manager
 * itself. `session-wire.ts` loads it and wires the tool factories above it,
 * so the boot wires both; the session manager's tests load this alone, since
 * the tool catalogue is most of what `session-wire.ts` brings, and a file
 * that reaches a tool factory imports `session-wire.ts` itself, or meets the
 * factory's own throw. It imports only the line's logic, so it sits in layer
 * 3, as `inbox-wire.ts` does.
 */
wireSessionFactories({ nobodyToAnswer, tellRole });
wirePodHello({ offerSockets: offerPodSockets, notePages: notePodPages });
// A pod's runner unheard while its cell's agent is away is held, not lost (AFK-7770).
wireRunnerSilence(runnerSilenceExcused);
// A client's sessions follow it to its new cell (AFK-639), joined here since
// the coordinator is below the revives (AFK-6048). The boot loads this before
// any clock joins the hook, so they follow before its environments redeploy.
onClientMoved("sessions", (move) =>
  followClientMove(move).catch((e) => log.warn("cells", `a client's sessions did not follow its move: ${(e as Error).message}`)),
);
// Where a Do or a Verify waits for room on a cell whose pool can't add a
// node, its idle role sessions end, one at each report (AFK-11533).
endIdleOnReports(onCellReport);
