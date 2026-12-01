// @vitest-environment jsdom
//
// AFK-6416. A person's terminal is a terminal: each line the drawer and the
// phone sheet say about one, in AFK-6394's words table, never says cloud
// shell or shell.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Banner, DIDNT_START_IN_TIME, didntStart, Opening, OPEN_LIMIT_MS, openDeadline, WAITING_FOR_ROOM, type ShellPod } from "./TerminalDrawer";
import type { Shell } from "./terminal-types";

const shell: Shell = {
  id: "shell-1",
  label: "fixture-repo",
  note: null,
  cwd: "/home/fixture/fixture-repo",
  createdAt: "2026-10-20T08:00:00.000Z",
  exited: null,
  viewers: 1,
  requestId: null,
  placed: null,
  placing: false,
};
const pod: ShellPod = { state: "ready", idleClosedAt: null };

afterEach(cleanup);

function banner(over: Partial<Shell>, cloud: ShellPod | null, connection: "connected" | "reconnecting" = "connected") {
  render(<Banner shell={{ ...shell, ...over }} hub={cloud !== null} connection={connection} problem={null} onNew={() => {}} />);
  return document.body.textContent ?? "";
}

describe("what the drawer and the sheet say of a terminal (AFK-6416)", () => {
  it.each([
    [{ ended: "idle" as const }, pod, "Your terminals closed after an hour idle, and their sign-ins went with them."],
    [{ ended: "restart" as const }, pod, "afk lost the connection to this terminal."],
    [{ ended: "restart" as const }, null, "afk restarted, which ended every terminal."],
    [{ ended: "elsewhere" as const }, pod, "Another browser closed this terminal."],
    [{ exited: { code: 0, signal: 0, at: "t" } }, pod, "This terminal exited. The scrollback stays until you close the tab."],
  ])("ended %o: says %s, with New terminal", (over, cloud, line) => {
    const text = banner(over, cloud);
    expect(screen.getByText(line)).toBeTruthy();
    expect(screen.getByRole("button", { name: "New terminal" })).toBeTruthy();
    expect(text).not.toMatch(/\bshell\b/i);
  });

  it.each([pod, null])("reconnecting says the terminal is still running", (cloud) => {
    const text = banner({}, cloud, "reconnecting");
    expect(text).toBe("This terminal is still running. What it printed meanwhile comes back when it reconnects.");
  });

  it.each([
    [{ kind: "pod" as const }, "Starting your terminal: setting it up."],
    [{ kind: "repo" as const, repo: "afk" }, "Starting your terminal: bringing afk up to main."],
    [{ kind: "shell" as const }, "Starting your terminal: opening it."],
    [{ kind: "room" as const }, "Waiting for room: every terminal the hub's node has room for is open. Yours starts when another person's ends."],
  ])("an open at step %o says %s", (step, line) => {
    render(<Opening shell={{ ...shell, opening: { refused: null, session: false, step } }} cloud={pod} />);
    expect(screen.getByText(line)).toBeTruthy();
  });

  it("an open before its first step, and one into a session's pod", () => {
    render(<Opening shell={{ ...shell, opening: { refused: null, session: false, step: null } }} cloud={{ state: "starting", idleClosedAt: null }} />);
    expect(screen.getByText("Starting your terminal. The first one can take a minute.")).toBeTruthy();
    cleanup();
    render(<Opening shell={{ ...shell, opening: { refused: null, session: true } }} cloud={pod} />);
    expect(screen.getByText("Opening a terminal.")).toBeTruthy();
  });

  /* AFK-8997: a wait for room lasts until another person's terminal ends, so the page's four minutes count from its end. */
  it("gives an open four minutes from the press, or from the last time it waited for room", () => {
    expect(openDeadline(1_000, null)).toBe(1_000 + OPEN_LIMIT_MS);
    expect(openDeadline(1_000, 3_600_000)).toBe(3_600_000 + OPEN_LIMIT_MS);
    expect(WAITING_FOR_ROOM).not.toMatch(/\bshell\b/i);
  });

  it("a failed open reads after Your terminal didn't start:", () => {
    expect(didntStart("it didn't start within three minutes.")).toBe("Your terminal didn't start: it didn't start within three minutes.");
    expect(DIDNT_START_IN_TIME).toBe("Your terminal didn't start within four minutes.");
  });
});
