// First, so a module's own `promisify(execFile)` is of the counted one; then the home, before anything reads it.
import "../outside-count";
import "./home";
import { vi } from "vitest";
import { actionBudgets } from "./harness";
import { SESSION_ACTIONS } from "./sessions";

// The push service, the one thing past the process a push reaches: Turn on's
// test push, and any card's, are sent to this and go nowhere.
vi.mock("web-push", () => ({
  default: {
    generateVAPIDKeys: () => ({ publicKey: "budget-public", privateKey: "budget-private" }),
    setVapidDetails: () => {},
    sendNotification: async () => ({ statusCode: 201 }),
  },
}));

actionBudgets("sessions", SESSION_ACTIONS, async () => {
  // The terminal's websocket server, stood in: a port it would listen on and
  // the tickets it keeps, so a ticket is minted without anything listening.
  (globalThis as unknown as { __afkPtyServer: unknown }).__afkPtyServer = { http: null, port: 65_000, tickets: new Map() };
});
