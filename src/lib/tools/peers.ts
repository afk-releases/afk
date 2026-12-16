import { z } from "zod";
import { defTool, type HarnessTool } from "../harness-tool";
import type { PeerChannel } from "../session-factories";

/**
 * Peer messaging on a session whose engine has none of its own (AFK-6743, the
 * Kiro plan's decision 19): kiro-cli has no SendMessage or ListAgents, so a
 * Kiro session is served these two in their place, on the relay the
 * `SendMessage` hook uses (`peer-messages.ts`). A Claude Code session isn't
 * served them: it has the CLI's own.
 */

export function peerTools(peers: PeerChannel): HarnessTool[] {
  return [
    defTool(
      "send_message",
      "Send a message to another live session of this client, by the name list_agents shows (a Do's is afk/do/<ref>), as Claude Code's SendMessage does. A parked Do has it saved for its revive, and an ended standing role's session is heard by its role. Where this product's reach edits another client's todos, as afk's own does, a Do parked on such a todo has it saved too, by `<product slug>/do/<ref>`, though list_agents lists no parked Do. What comes back says which, or that nobody of that name is reached; nothing comes back from the peer itself until it replies to you the same way, so don't resend. The first line of the message is its preview, so make it say what the message is about.",
      {
        to: z.string().trim().min(1).describe("The session's name, exactly as list_agents shows it, with its [ref] only where two share a name"),
        message: z.string().trim().min(1).describe("The message, in plain text"),
      },
      async ({ to, message }) => await peers.send(to, message),
    ),
    defTool(
      "list_agents",
      "List this client's other live sessions on the hub, each by the name send_message takes, and whether it is busy or idle now.",
      {},
      async () => await peers.list(),
    ),
  ];
}
