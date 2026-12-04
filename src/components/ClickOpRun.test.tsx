// @vitest-environment jsdom
//
// AFK-10220. A click op's driver run in its pane, as the click ops design's
// desk-starting, desk-away, desk-doing, desk-done and desk-stopped-you
// boards draw it: the state band, the sign-in line while one waits, a line
// and a still per press, Stop while afk does it, and Try again (or Open the
// sign-in) beside Do it myself once it has stopped. Every word is afk's:
// the account from afk's own reading, each press from the press itself.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Todo } from "@/lib/domain/todos";
import type { ClickOp, ClickOpPress, ClickOpRun } from "@/lib/domain/click-ops";
import ClickOpRunView from "./ClickOpRun";
import { DRIVER_IDLE_WHY } from "@/lib/driver-idle";
import { codeBackAgentWhy, OLD_RUN_UNSTOPPED, olderAgentWhy, runWaitEndWhy, runWaitWhy } from "@/lib/click-op-words";

// The driver's screen itself is Screens.test.tsx's (AFK-10221): here, only where the pane puts it, and for whom.
vi.mock("./Screens", () => ({
  SignInScreen: ({ sessionId, starting, reach, note }: { sessionId: string; starting: boolean; reach: string; note: string }) => (
    <section aria-label="afk's browser" data-session={sessionId} data-starting={String(starting)} data-reach={reach} data-note={note} />
  ),
}));
import { expectAccessible } from "./test-a11y";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Minutes past the current local hour: a time on today reads bare, whatever the day and zone the suite runs in (Verification standard 2.2).
const hour = new Date();
hour.setMinutes(0, 0, 0);
const at = (min: number) => new Date(hour.getTime() + min * 60_000).toISOString();

const CLICK_OP: ClickOp = {
  effect: "Nightly builds are on for fixture-admin on the stand-in.",
  reach: "fixture-admin's settings",
  undo: "Turn nightly builds off again",
  platform: "Stand-in",
  account: "fixture-admin",
  hosts: [],
  signIn: { kind: "screen" },
  keeps: [],
  uses: [],
  approvers: "production",
  approved: { at: at(20), by: { id: "me", name: "Jo Park" } },
  hash: "0123456789abcdef",
};

const todo = { id: "id-AFK-7", ref: "AFK-7", productId: "p1", title: "Turn nightly builds on", hold: "ask", state: "open", clickOp: CLICK_OP } as unknown as Todo & { clickOp: ClickOp };

const press = (min: number, line: string, o: Partial<ClickOpPress> = {}): ClickOpPress => ({ id: `p${min}`, at: at(min), kind: "press", tool: "browser_click", line, assetId: `a${min}`, verdict: null, reason: null, pageUrl: null, pageTitle: null, ...o });

function run(o: Partial<ClickOpRun> = {}): ClickOpRun {
  return {
    id: "r1",
    todoId: todo.id,
    sessionId: "s1",
    state: "doing",
    stopped: null,
    stoppedBy: null,
    approver: { id: "me", name: "Jo Park" },
    startedAt: at(20),
    signInUntil: null,
    accountFound: null,
    result: null,
    why: null,
    signedOut: null,
    endedAt: null,
    presses: [],
    device: null,
    stopUnsent: false,
    output: null,
    plan: null,
    ...o,
  };
}

const presses = [
  press(22, "fixture-admin", { kind: "signed_in", tool: null, assetId: null }),
  press(23, "Opened do-copy.example.test/stand-in/settings", { tool: "browser_navigate" }),
  press(24, "Pressed Nightly builds"),
];

function stub() {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function View({ r, onMyself = () => {}, onChange = () => {} }: { r: ClickOpRun; onMyself?: () => void; onChange?: () => void }) {
  return <ClickOpRunView todo={todo} run={r} youId="me" steers onMyself={onMyself} onChange={onChange} />;
}

describe("a click op's run in its pane (AFK-10220)", () => {
  it("says afk's browser is starting, with the sign-in line and its screen connecting in the pane (AFK-10221)", async () => {
    stub();
    const { container } = render(<View r={run({ state: "starting" })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Starting afk's browser\. Approved by you at \d\d:\d\d\. Stand-in's sign-in opens in a moment\.$/);
    expect(container.textContent).toContain("Sign in as fixture-admin, then press Hand back. afk keeps nothing of your sign-in: the browser and everything in it go when the click op ends.");
    const box = screen.getByRole("region", { name: "afk's browser" });
    expect({ ...box.dataset }).toEqual({
      session: "s1",
      starting: "true",
      reach: "afk's browser goes only to the hosts under Browser goes to",
      note: "Sign in as fixture-admin, then Hand back. afk waits, and keeps nothing of your sign-in.",
    });
    expect(screen.queryByRole("button", { name: "Open afk's browser" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    await expectAccessible(document.body, "ClickOpRun");
  });

  it("says until when it waits for the sign-in, with the driver's screen live in the pane for its approver (AFK-10221)", () => {
    stub();
    render(<View r={run({ state: "signing_in", signInUntil: at(35) })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Waiting for your sign-in until \d\d:35\.$/);
    expect(screen.getByRole("region", { name: "afk's browser" }).dataset.starting).toBe("false");
  });

  it("draws no screen for anyone but the run's approver, naming who is signing in in its place (AFK-10221, criterion 5)", async () => {
    stub();
    for (const state of ["starting", "signing_in"] as const) {
      const { container } = render(<View r={run({ state, signInUntil: at(35), approver: { id: "sam", name: "Sam Lee" } })} />);
      expect(screen.queryByRole("region", { name: "afk's browser" })).toBeNull();
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).toContain("Waiting for Sam Lee to sign in as fixture-admin. Only they see afk's browser until the click op ends; afk keeps nothing of the sign-in.");
      expect(container.textContent).not.toContain("Sign in as fixture-admin, then press Hand back");
      if (state === "signing_in") expect(screen.getByRole("status").textContent).toMatch(/^Waiting for Sam Lee's sign-in until \d\d:35\.$/);
      await expectAccessible(document.body, `ClickOpRun not the approver, ${state}`);
      cleanup();
    }
  });

  it("lists each press with its time and still while afk does it, the sign-in's with none, and Stop beside the state", async () => {
    const fetch = stub();
    const onChange = vi.fn();
    render(<View r={run({ presses })} onChange={onChange} />);
    expect(screen.getByRole("status").textContent).toMatch(/^afk is doing it\. Approved by you at /);
    const list = screen.getByRole("region", { name: "Presses" });
    expect(list.querySelector("h3")!.textContent).toBe("Presses · 3");
    expect([...list.querySelectorAll("li")].map((li) => li.querySelector(".flex-col > span")!.textContent)).toEqual([
      "You signed in as fixture-admin",
      "Opened do-copy.example.test/stand-in/settings",
      "Pressed Nightly builds",
    ]);
    expect(screen.getByText("No still while you had control")).toBeTruthy();
    expect(screen.getByRole("img", { name: "No still" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open the still: .*Pressed Nightly builds/ }).getAttribute("href")).toBe("/api/assets/a24");
    expect(screen.getByText(/Stop closes afk's browser at once/)).toBeTruthy();
    await expectAccessible(document.body, "ClickOpRun");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledWith(`/api/todos/${todo.ref}/click-op/stop`, expect.objectContaining({ method: "POST" }));
  });

  it("reads done with the driver's result and the stills, and whether afk signed out", () => {
    stub();
    const { container } = render(<View r={run({ state: "done", endedAt: at(26), result: "Nightly builds now read on.", signedOut: true, presses })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Done at \d\d:26\. Nightly builds now read on\.$/);
    expect(container.textContent).toContain("afk signed out of Stand-in.");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("reads stopped by you with what was done before it, Try again and Do it myself", async () => {
    const fetch = stub();
    const onMyself = vi.fn();
    const { container } = render(<View r={run({ state: "stopped", stopped: "you", stoppedBy: { id: "me", name: "Jo Park" }, endedAt: at(24), signedOut: true, presses })} onMyself={onMyself} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Stopped by you at \d\d:24\. afk closed the browser at once\.$/);
    expect(screen.getByRole("region", { name: "Done before you stopped it" }).querySelector("h3")!.textContent).toBe("Done before you stopped it · 3");
    expect(container.textContent).toContain("afk undoes nothing done before the stop.");
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again", "Do it myself"]);
    expect(container.textContent).toContain("Try again opens afk's browser afresh, and you sign in again.");
    await expectAccessible(document.body, "ClickOpRun");
    fireEvent.click(screen.getByRole("button", { name: "Do it myself" }));
    expect(onMyself).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`/api/todos/${todo.ref}/click-op/start`, expect.objectContaining({ method: "POST" })));
  });

  it("reads stopped on a refused press as desk-stopped-press draws it: the press and its page, why, what was done before, Try again and Do it myself (AFK-10222)", async () => {
    stub();
    const refused = press(25, "Delete account", {
      verdict: "refused",
      reason: "Deleting the account is outside the approved effect, which only turns nightly builds on.",
      pageUrl: "https://do-copy.example.test/stand-in/settings",
      pageTitle: "Settings · Stand-in",
      assetId: "a25",
    });
    const { container } = render(<View r={run({ state: "stopped", stopped: "press", why: refused.reason, endedAt: at(25), signedOut: true, presses: [...presses, refused] })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Stopped at \d\d:25\. afk's judge refused a press, so afk stopped before making it\.$/);
    const the = screen.getByRole("region", { name: "The refused press" });
    expect(the.textContent).toContain("Delete account, on Stand-in's page Settings · Stand-in, for the account fixture-admin.");
    expect(the.textContent).toContain("Deleting the account is outside the approved effect, which only turns nightly builds on.");
    expect(screen.getByRole("link", { name: "Open the still of the page: Settings · Stand-in" }).getAttribute("href")).toBe("/api/assets/a25");
    expect(screen.getByRole("region", { name: "Done before it stopped" }).querySelector("h3")!.textContent).toBe("Done before it stopped · 3");
    expect(container.textContent).toContain("afk undoes nothing done before the stop.");
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again", "Do it myself"]);
    expect(container.textContent).toContain("Try again opens afk's browser afresh, and you sign in again.");
    await expectAccessible(document.body, "ClickOpRun");
  });

  it("names who stopped it where it wasn't the reader", () => {
    stub();
    render(<View r={run({ state: "stopped", stopped: "you", stoppedBy: { id: "p-sam", name: "Sam Okafor" }, endedAt: at(24), signedOut: true, presses })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Stopped by Sam Okafor at /);
    expect(screen.getByRole("region", { name: "Done before Sam Okafor stopped it" })).toBeTruthy();
  });

  it("reads approved and waiting once nobody signed in, with Open the sign-in", () => {
    stub();
    const { container } = render(<View r={run({ state: "away", signInUntil: at(35), endedAt: at(35) })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Waiting for your sign-in\. Approved by you at \d\d:20\. Nobody signed in by \d\d:35, so afk closed the browser\. Your approval stands\.$/);
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Open the sign-in", "Do it myself"]);
    expect(container.textContent).toContain("Open the sign-in starts afk's browser at Stand-in's sign-in again, for you to sign in as fixture-admin.");
  });

  it("names the account it found where the wrong one signed in, and says when none could be read", () => {
    stub();
    render(<View r={run({ state: "stopped", stopped: "account", accountFound: "fixture-other", endedAt: at(23), signedOut: true })} />);
    expect(screen.getByRole("status").textContent).toContain("Stand-in showed fixture-other signed in, not fixture-admin, so afk pressed nothing and closed the browser.");
    cleanup();
    render(<View r={run({ state: "stopped", stopped: "account", accountFound: null, endedAt: at(23), signedOut: false })} />);
    expect(screen.getByRole("status").textContent).toContain("afk couldn't read which account signed in on Stand-in, so it pressed nothing and closed the browser.");
    expect(screen.getByText("afk couldn't sign out of Stand-in: sign out of fixture-admin there yourself.")).toBeTruthy();
  });

  it("says why afk's browser didn't start, offering Do it myself alone", () => {
    stub();
    render(<View r={run({ state: "refused", why: "afk starts no driver on GitHub until its spec holds press judge and redaction", endedAt: at(20) })} />);
    expect(screen.getByRole("status").textContent).toBe("afk's browser didn't start. afk starts no driver on GitHub until its spec holds press judge and redaction.");
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Do it myself"]);
  });

  it("offers Try again beside Do it myself where the cell's agent hasn't yet upgraded itself (AFK-12288)", () => {
    stub();
    const { container } = render(<View r={run({ state: "refused", why: olderAgentWhy("GitHub"), endedAt: at(20) })} />);
    expect(screen.getByRole("status").textContent).toBe(`afk's browser didn't start. ${olderAgentWhy("GitHub")}.`);
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again", "Do it myself"]);
    expect(container.textContent).toContain("Try again opens afk's browser afresh, and you sign in again.");
  });

  it("says why afk closed the browser once it sat idle, and whether it signed out; an end under the run says only what stays done (AFK-11406)", () => {
    stub();
    const { container, unmount } = render(<View r={run({ state: "lost", why: DRIVER_IDLE_WHY, signedOut: true, endedAt: at(30), presses })} />);
    expect(screen.getByRole("status").textContent).toBe(`afk's browser ended before it finished. ${DRIVER_IDLE_WHY[0].toUpperCase()}${DRIVER_IDLE_WHY.slice(1)}. What it did before then stays done.`);
    expect(container.textContent).toContain("afk signed out of Stand-in.");
    unmount();
    render(<View r={run({ state: "lost", why: "afk's browser ended before the run did", endedAt: at(30) })} />);
    expect(screen.getByRole("status").textContent).toBe("afk's browser ended before it finished. What it did before then stays done.");
  });
});

// AFK-10223: a run that signs itself in by device code, as desk-devicecode
// draws it: the code and the page afk read from the run, with its Copy, the
// sign-in line, and its own words for each state, with no browser in them.
describe("a device-code run in its pane (AFK-10223)", () => {
  const AZURE: ClickOp = {
    ...CLICK_OP,
    platform: "Azure",
    account: "ops@fixture.example.test",
    signIn: { kind: "device_code", provider: "Azure" },
    run: { repo: "infra", commit: "4c1e9a2000000000000000000000000000000000", path: "scripts/drop-reader.sh" },
  };
  const azure = { ...todo, clickOp: AZURE } as Todo & { clickOp: ClickOp };
  const device = { code: "F4TQ8MWZK", link: "https://microsoft.com/devicelogin", until: at(37), exit: null };
  const R = ({ r }: { r: ClickOpRun }) => <ClickOpRunView todo={azure} run={r} youId="me" steers onMyself={() => {}} onChange={() => {}} />;

  it("shows the code and the page while it waits, with its Copy and the sign-in line", async () => {
    stub();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { container } = render(<R r={run({ sessionId: null, state: "signing_in", device })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Waiting for your sign-in\. The code works until \d\d:37\.$/);
    expect(screen.getByRole("link", { name: "microsoft.com/devicelogin" }).getAttribute("href")).toBe("https://microsoft.com/devicelogin");
    expect(screen.getByText("F4TQ8MWZK").className).toContain("font-mono");
    expect(container.textContent).toContain("Sign in as ops@fixture.example.test. afk uses the sign-in for this one run, an hour at most, and keeps nothing of it.");
    expect(screen.queryByRole("button", { name: "Open afk's browser" })).toBeNull();
    await expectAccessible(document.body, "ClickOpRun");
    fireEvent.click(screen.getByRole("button", { name: "Copy the code" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("F4TQ8MWZK"));
    expect(await screen.findByRole("button", { name: "Copied the code" })).toBeTruthy();
  });

  it("says who signed in while it runs, and that it's done on exit 0", () => {
    stub();
    const { unmount } = render(<R r={run({ sessionId: null, state: "doing", accountFound: "ops@fixture.example.test", device })} />);
    expect(screen.getByRole("status").textContent).toBe("Signed in as ops@fixture.example.test. afk is running scripts/drop-reader.sh.");
    expect(screen.queryByText("F4TQ8MWZK")).toBeNull();
    unmount();
    render(<R r={run({ sessionId: null, state: "done", accountFound: "ops@fixture.example.test", endedAt: at(40), device: { ...device, exit: 0 } })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Done at \d\d:40\. Signed in as ops@fixture\.example\.test, afk ran scripts\/drop-reader\.sh and it ended with exit 0\.$/);
  });

  it("shows the script's output while it runs and once it's done, whole (AFK-10227)", async () => {
    stub();
    const output = "azurerm_role_assignment.bootstrap_cost_reader: Destroying...\nazurerm_role_assignment.bootstrap_cost_reader: Still destroying... [10s elapsed]";
    const { unmount } = render(<R r={run({ sessionId: null, state: "doing", accountFound: "ops@fixture.example.test", device, output })} />);
    const section = screen.getByRole("region", { name: "Output" });
    expect(section.querySelector("pre")!.textContent).toBe(output);
    expect(section.textContent).toContain("afk keeps these last lines, with secrets taken out, and nothing of the sign-in, which ends with the run.");
    await expectAccessible(document.body, "ClickOpRun");
    unmount();
    render(<R r={run({ sessionId: null, state: "done", accountFound: "ops@fixture.example.test", endedAt: at(40), device: { ...device, exit: 0 }, output })} />);
    expect(screen.getByRole("region", { name: "Output" }).querySelector("pre")!.textContent).toBe(output);
  });

  it("draws no Output where the script printed nothing", () => {
    stub();
    render(<R r={run({ sessionId: null, state: "doing", accountFound: "ops@fixture.example.test", device })} />);
    expect(screen.queryByRole("region", { name: "Output" })).toBeNull();
  });

  it("reads a run with no output key, as the release before sends it during a roll, as no output (AFK-11874)", () => {
    stub();
    const { output: _, ...older } = run({ sessionId: null, state: "doing", accountFound: "ops@fixture.example.test", device });
    render(<R r={older as ClickOpRun} />);
    expect(screen.queryByRole("region", { name: "Output" })).toBeNull();
  });

  it("says the wrong account stopped it before the script, and Entra's refusal in words a person can act on", () => {
    stub();
    const { unmount } = render(<R r={run({ sessionId: null, state: "stopped", stopped: "account", accountFound: "someone@else.example.test", endedAt: at(39) })} />);
    expect(screen.getByRole("status").textContent).toMatch(/Azure signed in someone@else\.example\.test, not ops@fixture\.example\.test, so afk ran nothing and ended the run\.$/);
    unmount();
    const why = "Your Entra tenant's security defaults block sign-in by device code, as every tenant made since 1 July 2026 does.";
    render(<R r={run({ sessionId: null, state: "refused", why, endedAt: at(39) })} />);
    expect(screen.getByRole("status").textContent).toBe(`afk's run didn't go ahead. ${why}`);
    expect(screen.getByRole("button", { name: "Do it myself" })).toBeTruthy();
  });

  it("says a code-back run refused for its cell's older agent waits on the agent's own upgrade, not a fence delivery (AFK-12227)", () => {
    stub();
    render(<R r={run({ sessionId: null, state: "refused", why: codeBackAgentWhy("fixture-cell", "Google"), endedAt: at(39) })} />);
    expect(screen.getByRole("status").textContent).toBe(
      "afk's run didn't go ahead. The agent in fixture-cell is older than sign-ins that hand a code back, so it can't take the code Google's sign-in hands you. The cell's agent upgrades itself to the afk-cell chart this hub names, usually within minutes of a delivery to the hub, so try again shortly; a fence delivery doesn't bring a newer agent.",
    );
    // It says to try again shortly, so the pane offers it (AFK-12288).
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again", "Do it myself"]);
  });

  it("says a refusal stored lowercase as a sentence, offering Do it myself alone (AFK-12288)", () => {
    stub();
    render(<R r={run({ sessionId: null, state: "refused", why: "its product is gone", endedAt: at(39) })} />);
    expect(screen.getByRole("status").textContent).toBe("afk's run didn't go ahead. Its product is gone.");
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Do it myself"]);
  });

  it("says it waits for its cell while its pod has no room, and offers Try again once it ends lost for room (AFK-11330)", () => {
    stub();
    const { unmount } = render(<R r={run({ sessionId: null, state: "starting", why: runWaitWhy("room", 15 * 60_000) })} />);
    expect(screen.getByRole("status").textContent).toMatch(
      /^Waiting for the cell\. Approved by .+\. The cell has no room for the run's pod yet, so afk asks again as room frees, for up to 15 min\. The sign-in code shows once the run starts\.$/,
    );
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    unmount();
    render(<R r={run({ sessionId: null, state: "lost", why: runWaitEndWhy("room", 15 * 60_000), endedAt: at(52) })} />);
    expect(screen.getByRole("status").textContent).toBe("afk's run ended before it finished. The cell had no room for the run's pod for 15 min, so no code showed. Your approval stands.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("offers a new code once nobody entered it, saying nothing of a browser", () => {
    stub();
    render(<R r={run({ sessionId: null, state: "away", device, endedAt: at(38) })} />);
    expect(screen.getByRole("status").textContent).toMatch(/Nobody entered the code by \d\d:37, so afk ended the run\. Your approval stands\.$/);
    expect(screen.getByRole("button", { name: "Open the sign-in" })).toBeTruthy();
    expect(screen.getByText("Open the sign-in starts afk's run again, with a new code to sign in as ops@fixture.example.test.")).toBeTruthy();
    expect(screen.queryByText(/sign out/)).toBeNull();
  });
});

// AFK-11666: a Google run, whose sign-in hands a code back: its approver
// opens Google's page from the pane and pastes the code it shows, sent once.
describe("a code-back run in its pane (AFK-11666)", () => {
  const GOOGLE: ClickOp = {
    ...CLICK_OP,
    platform: "Google",
    account: "ops@fixture.example.test",
    signIn: { kind: "device_code", provider: "Google" },
    run: { repo: "infra", commit: "4c1e9a2000000000000000000000000000000000", path: "scripts/list-projects.sh" },
  };
  const google = { ...todo, clickOp: GOOGLE } as Todo & { clickOp: ClickOp };
  const link = "https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=32555940559.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fsdk.cloud.google.com%2Fauthcode.html&state=s1";
  const device = { code: null, link, until: at(37), exit: null };
  const CODE = `4/0Ab${"q".repeat(60)}`;
  const R = ({ r, you = "me", onChange = () => {} }: { r: ClickOpRun; you?: string; onChange?: () => void }) => <ClickOpRunView todo={google} run={r} youId={you} steers onMyself={() => {}} onChange={onChange} />;

  it("gives its approver Google's page, its link whole, and a field for the code, which Send code sends once", async () => {
    const fetch = stub();
    const onChange = vi.fn();
    const { container } = render(<R r={run({ sessionId: null, state: "signing_in", device })} onChange={onChange} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Waiting for your sign-in\. The sign-in works until \d\d:37\.$/);
    expect(screen.getByRole("link", { name: "accounts.google.com/o/oauth2/auth" }).getAttribute("href")).toBe(link);
    const text = container.textContent ?? "";
    expect({ asks: text.includes("sign in as ops@fixture.example.test, and paste the code it shows you here."), enter: text.includes("enter this code") }).toEqual({ asks: true, enter: false });
    const send = screen.getByRole("button", { name: "Send code" });
    await expectAccessible(document.body, "ClickOpRun");
    expect(send.getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(screen.getByLabelText("Sign-in code"), { target: { value: ` ${CODE} ` } });
    fireEvent.click(send);
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/todos/AFK-7/click-op/code");
    expect(JSON.parse(String(init.body))).toEqual({ code: CODE });
    expect((screen.getByLabelText("Sign-in code") as HTMLInputElement).value).toBe("");
  });

  it("says afk's refusal under the field, as an alert", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "That isn't a sign-in code. Paste the code the sign-in page showed you, which starts 4/." }), { status: 400, headers: { "content-type": "application/json" } })));
    render(<R r={run({ sessionId: null, state: "signing_in", device })} />);
    fireEvent.change(screen.getByLabelText("Sign-in code"), { target: { value: "nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    expect((await screen.findByRole("alert")).textContent).toBe("That isn't a sign-in code. Paste the code the sign-in page showed you, which starts 4/.");
  });

  it("draws no field once the code went, and says it is signing in", () => {
    stub();
    render(<R r={run({ sessionId: null, state: "signing_in", device: { ...device, codeSentAt: at(31) } })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Signing in\. afk handed the code to the run at \d\d:31\.$/);
    expect(screen.queryByLabelText("Sign-in code")).toBeNull();
    expect(screen.queryByRole("link", { name: /accounts\.google\.com/ })).toBeNull();
  });

  it("shows anyone but its approver whose sign-in it is, with no link or field", () => {
    stub();
    render(<R r={run({ sessionId: null, state: "signing_in", device })} you="someone-else" />);
    expect(screen.getByText("Waiting for Jo Park to sign in as ops@fixture.example.test and paste the code.")).toBeTruthy();
    expect(screen.queryByLabelText("Sign-in code")).toBeNull();
    expect(screen.queryByRole("link", { name: /accounts\.google\.com/ })).toBeNull();
  });

  // AFK-12288: a code that didn't reach the run, or that Google didn't take, ends refused, and a new run with a new link can sign in.
  const UNSENT = "afk couldn't hand your code to the run, so it ended the run. Try again starts a new run, with a new link.";
  const UNSIGNED = "Google didn't sign the run in with the code you pasted. Try again starts a new run, with a new link.";

  it("offers Try again once its code didn't reach the run, and says in words why a start beside the old run is refused (AFK-12288)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: OLD_RUN_UNSTOPPED }), { status: 409, headers: { "content-type": "application/json" } })));
    const onChange = vi.fn();
    const { container } = render(<R r={run({ sessionId: null, state: "refused", why: UNSENT, device: { ...device, codeSentAt: at(31) }, stopUnsent: true, endedAt: at(31) })} onChange={onChange} />);
    expect(screen.getByRole("status").textContent).toBe(`afk's run didn't go ahead. ${UNSENT}`);
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again", "Do it myself"]);
    expect(container.textContent).toContain("Try again starts afk's run afresh, with a new link, and you sign in again.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("alert")).textContent).toBe(OLD_RUN_UNSTOPPED);
  });

  it("offers Try again once Google didn't take the pasted code (AFK-12288)", () => {
    stub();
    render(<R r={run({ sessionId: null, state: "refused", why: UNSIGNED, device: { ...device, codeSentAt: at(31) }, endedAt: at(33) })} />);
    expect(screen.getByRole("status").textContent).toBe(`afk's run didn't go ahead. ${UNSIGNED}`);
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again", "Do it myself"]);
  });

  it("says nobody pasted the code once its wait ended, and that its link shows in a moment while it starts", () => {
    stub();
    const { unmount } = render(<R r={run({ sessionId: null, state: "starting" })} />);
    expect(screen.getByRole("status").textContent).toMatch(/The sign-in link shows in a moment\.$/);
    unmount();
    render(<R r={run({ sessionId: null, state: "away", device, endedAt: at(38) })} />);
    expect(screen.getByRole("status").textContent).toMatch(/Nobody pasted the code by \d\d:37, so afk ended the run\. Your approval stands\.$/);
  });
});

// AFK-11246: a press's failure reads in the run's region as role="alert", never the browser's alert(), and its word stands until the run's read lands.
describe("a run's presses until afk answers (AFK-11246)", () => {
  it("says under the run, as an alert, that afk couldn't be reached on Stop", async () => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    const { container } = render(<View r={run({ presses })} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    const line = await screen.findByRole("alert");
    expect({ line: line.textContent, under: line.parentElement === container.firstElementChild, alerted: alert.mock.calls.length }).toEqual({ line: "afk couldn't be reached.", under: true, alerted: 0 });
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
  });

  it("keeps Starting… on Try again until the read it starts lands", async () => {
    stub();
    let land: () => void = () => {};
    const onChange = vi.fn(() => new Promise<void>((r) => (land = r)));
    render(<View r={run({ state: "stopped", stopped: "you", stoppedBy: { id: "me", name: "Jo Park" }, endedAt: at(25), signedOut: true, presses })} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Starting…" })).toBeTruthy();
    land();
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
  });

  /* AFK-11816, criterion 12 and row P5: a check mid-act hands the screen back as a sign-in does, in words of its own. */
  it("says it waits for a check to be passed, with the check's line and its hand back, for the approver and anyone else (AFK-11816)", async () => {
    stub();
    const checked = [
      ...presses,
      press(25, "challenges.example.test", { kind: "check", tool: "browser_click", assetId: null, verdict: "refused" }),
    ];
    const { container, unmount } = render(<View r={run({ state: "signing_in", signInUntil: at(40), check: "challenges.example.test", presses: checked })} />);
    const words = container.textContent ?? "";
    expect({
      band: screen.getByRole("status").textContent,
      line: words.includes("Stand-in showed a check from challenges.example.test, so afk handed you the screen"),
      still: words.includes("No still while you had control"),
      ask: words.includes("Pass the check, then press Hand back."),
    }).toEqual({ band: expect.stringMatching(/^Waiting for you to pass a check until \d\d:40\.$/), line: true, still: true, ask: true });
    await expectAccessible(document.body, "ClickOpRun check");
    unmount();
    render(<ClickOpRunView todo={todo} run={run({ state: "signing_in", signInUntil: at(40), check: "challenges.example.test", presses: checked })} youId="other" steers onMyself={() => {}} onChange={() => {}} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Waiting for Jo Park to pass a check until \d\d:40\.$/);
    expect(document.body.textContent).toContain("Stand-in showed a check from challenges.example.test, so afk handed Jo Park the screen");
    cleanup();
    render(<View r={run({ state: "doing", presses: [...checked, press(27, "fixture-admin", { kind: "checked", tool: null, assetId: null })] })} />);
    expect(document.body.textContent).toContain("You passed the check, still signed in as fixture-admin");
  });
});

// AFK-10226: a click op's Terraform run, as desk-run and desk-stopped-plan
// draw it: its steps as afk read them, each with its time, and, stopped on
// its plan, the plan's changes each marked where the pin names it.
describe("a Terraform run in its pane (AFK-10226)", () => {
  const TF: ClickOp = {
    ...CLICK_OP,
    platform: "Azure",
    account: "ops@fixture.example.test",
    signIn: { kind: "device_code", provider: "Azure" },
    run: { repo: "infra", commit: "4c1e9a2000000000000000000000000000000000", path: "terraform/tenant" },
    terraform: { target: "tenant-root", directory: "terraform/tenant", expected: "expected-changes", delivery: "d-1" },
  };
  const tf = { ...todo, clickOp: TF } as Todo & { clickOp: ClickOp };
  const device = { code: "F4TQ8MWZK", link: "https://microsoft.com/devicelogin", until: at(37), exit: null };
  const R = ({ r }: { r: ClickOpRun }) => <ClickOpRunView todo={tf} run={r} youId="me" steers onMyself={() => {}} onChange={() => {}} />;
  const planned = { at: at(4), lines: [{ line: "delete azurerm_role_assignment.bootstrap_cost_reader", pinned: true }], missing: [] };

  it("lists its steps while it applies, the output beneath without the run's markers: criterion 2 (desk-run)", async () => {
    stub();
    const plan = { signedIn: at(3), planned, matched: { at: at(4), match: true }, applying: at(5), applied: null, verified: null };
    const output = "Plan: 0 to add, 0 to change, 1 to destroy.\nafk-tf: applying\nazurerm_role_assignment.bootstrap_cost_reader: Destroying...";
    render(<R r={run({ sessionId: null, state: "doing", accountFound: "ops@fixture.example.test", device, plan, output })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^afk is applying it\. Approved by you at \d\d:\d\d\.$/);
    const steps = screen.getByRole("list", { name: "The run's steps" });
    expect([...steps.querySelectorAll("li")].map((l) => l.textContent)).toEqual([
      expect.stringMatching(/^You signed in as ops@fixture\.example\.test\d\d:03$/),
      expect.stringMatching(/^Planned: 1 to destroy\d\d:04$/),
      expect.stringMatching(/^The plan matches the pinned change\d\d:04$/),
      expect.stringMatching(/^Applying\d\d:05$/),
    ]);
    expect(screen.getByRole("region", { name: "Output" }).querySelector("pre")!.textContent).toBe("Plan: 0 to add, 0 to change, 1 to destroy.\nazurerm_role_assignment.bootstrap_cost_reader: Destroying...");
    await expectAccessible(document.body, "ClickOpRun");
  });

  it("draws no Output while the run has said nothing", () => {
    stub();
    render(<R r={run({ sessionId: null, state: "signing_in", device, output: null })} />);
    expect(screen.queryByRole("region", { name: "Output" })).toBeNull();
  });

  it("reads a run with no output key, as the release before sends it during a roll, as no output (AFK-11874)", () => {
    stub();
    const { output: _, ...older } = run({ sessionId: null, state: "signing_in", device });
    render(<R r={older as ClickOpRun} />);
    expect(screen.queryByRole("region", { name: "Output" })).toBeNull();
  });

  it("says it applied, and that a fresh plan changes nothing", () => {
    stub();
    const plan = { signedIn: at(3), planned, matched: { at: at(4), match: true }, applying: at(5), applied: at(6), verified: { at: at(7), clean: true } };
    const { container } = render(<R r={run({ sessionId: null, state: "done", accountFound: "ops@fixture.example.test", endedAt: at(7), device: { ...device, exit: 0 }, plan })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Applied at \d\d:06\. Signed in as ops@fixture\.example\.test, afk applied the plan that matched expected-changes\.$/);
    expect(container.textContent).toContain("Applied");
    expect(container.textContent).toContain("A fresh plan changes nothing");
  });

  it("stops on a plan that doesn't match, naming each line and whether the pin has it, with Try again beside Do it myself: criterion 3 (desk-stopped-plan)", async () => {
    stub();
    const plan = {
      signedIn: at(3),
      planned: {
        at: at(4),
        lines: [
          { line: "delete azurerm_role_assignment.bootstrap_cost_reader", pinned: true },
          { line: "delete azurerm_role_assignment.bootstrap_billing_reader", pinned: false },
          { line: "update azurerm_management_group.dev_root", pinned: false },
        ],
        missing: [],
      },
      matched: { at: at(4), match: false },
      applying: null,
      applied: null,
      verified: null,
    };
    render(<R r={run({ sessionId: null, state: "stopped", stopped: "plan", endedAt: at(4), device, plan })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Stopped at \d\d:04\. The plan didn't match the pinned change, so afk applied nothing\.$/);
    const section = screen.getByRole("region", { name: "The plan" });
    expect(section.querySelector("h3")!.textContent).toBe("The plan · 3 changes");
    expect([...section.querySelectorAll("li")].map((l) => l.textContent)).toEqual([
      "delete azurerm_role_assignment.bootstrap_cost_readerpinned and planned",
      "delete azurerm_role_assignment.bootstrap_billing_readerplanned, not pinned",
      "update azurerm_management_group.dev_rootplanned, not pinned",
    ]);
    expect(screen.queryByRole("list", { name: "The run's steps" })).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Do it myself" })).toBeTruthy();
    expect(screen.getByText("Try again plans afresh, with a new code to sign in.")).toBeTruthy();
    await expectAccessible(document.body, "ClickOpRun");
  });
});
