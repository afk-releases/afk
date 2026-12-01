import { afterEach, describe, expect, it } from "vitest";
import type { LiveSessionFace } from "../live-session-face";
import { liveSessions } from "../live-sessions";
import { peerMessages } from "../peer-messages";
import type { RelayPeer } from "../peer-relay";
import { peerTools } from "./peers";

/**
 * A Kiro session's `send_message` and `list_agents` (AFK-6743), wired as
 * `session-runner.ts` wires them, through the relay the SendMessage hook uses.
 */

const added: string[] = [];
afterEach(() => {
  for (const id of added.splice(0)) liveSessions.live.delete(id);
});

/** A live session as the relay reads one; `heard` collects what reaches it. */
function live(peer: RelayPeer, heard: [string, string][] = []): LiveSessionFace {
  const face = {
    id: peer.id,
    asRelayPeer: async () => peer,
    holdsWordsForTurnEnd: () => false,
    receivePeerMessage: async (from: string, text: string) => void heard.push([from, text]),
  } as unknown as LiveSessionFace;
  liveSessions.live.set(peer.id, face);
  added.push(peer.id);
  return face;
}

function toolsFor(sender: LiveSessionFace, name: string) {
  const [send, list] = peerTools({
    send: async (to, message) => (await peerMessages.send(sender, name, to, message)) ?? "not delivered",
    list: async () => (await peerMessages.relayRosterFor(sender, true)) ?? "nobody",
  });
  return { send: (args: { to: string; message: string }) => send.run(args as never), list: () => list.run({} as never) };
}

describe("send_message and list_agents on a Kiro session", () => {
  it("delivers a message to a live peer through afk's relay, and lists the peers it reaches", async () => {
    const heard: [string, string][] = [];
    const sender = live({ id: "s-kiro", name: "kiro-relay-test/do/A-1", clientId: "c1", pull: true, busy: true });
    live({ id: "s-peer", name: "kiro-relay-test/explore/A-2", clientId: "c1", pull: true, busy: false }, heard);
    live({ id: "s-other", name: "kiro-relay-test/explore/A-3", clientId: "c2", pull: true, busy: false });
    const tools = toolsFor(sender, "kiro-relay-test/do/A-1");

    const roster = String(await tools.list());
    expect(roster).toContain("- kiro-relay-test/explore/A-2 — idle");
    expect(roster).toContain("send_message reaches each by the name shown");
    expect(roster).not.toContain("A-3");
    expect(roster).not.toContain("the list above");

    expect(String(await tools.send({ to: "kiro-relay-test/explore/A-2", message: "Plan for A-1: touching x.ts." }))).toMatch(/^Delivered — not an error\./);
    expect(heard).toEqual([["kiro-relay-test/do/A-1", "Plan for A-1: touching x.ts."]]);
  });

  it("says a name the relay doesn't reach wasn't delivered", async () => {
    const sender = live({ id: "s-kiro2", name: "kiro-relay-test/do/A-4", clientId: "c1", pull: true, busy: true });
    expect(String(await toolsFor(sender, "kiro-relay-test/do/A-4").send({ to: "kiro-relay-test/explore/nobody", message: "hi" }))).toMatch(/^Not delivered\./);
  });
});
