// @vitest-environment jsdom
//
// AFK-5336. afk's GitHub App's row under Apps and integrations answers from
// the server's kept reading of the App's installations, so it looks again
// while an answer says a fresh reading is in flight, for 30 s at most, and
// its tab coming back asks for a fresh reading with `?refresh=1`.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const answer = (refreshing: boolean) => ({ app: null, installUrl: null, owners: [], repos: [], error: null, refreshing });
const first = vi.hoisted(() => ({ value: null as unknown }));
/** The read a press starts after afk answers, which a test may hold. */
const reread = vi.hoisted(() => ({ fn: (() => undefined) as () => unknown }));

vi.mock("@/lib/client-data", () => ({
  useDetail: () => {
    const [data, setData] = useState(first.value);
    return { data, setData, refresh: () => reread.fn() };
  },
  mutate: vi.fn(),
  pressFailure: (what: string, failed: { line: string }) => `${what}: ${failed.line}`,
}));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null }));
const sent = vi.hoisted(() => [] as { url: string; body?: unknown }[]);
vi.mock("./useWrite", async (actual) => ({
  ...(await actual<typeof import("./useWrite")>()),
  useWrite: (_method: string, url: string) => async (opts: { body?: unknown } = {}) => {
    sent.push({ url, body: opts.body });
    if (give.hold) await give.hold;
    return give.refuse ? { ok: false, status: 409, data: { error: give.refuse }, line: give.refuse } : { ok: true, status: 200, data: { connection: "k1" } };
  },
}));
/** How Give answers: at once, refused, or held until released. */
const give = vi.hoisted(() => ({ refuse: null as string | null, hold: null as Promise<void> | null }));

const { GitHubAppRow, ReadingAge } = await import("./GitHubApps");
const { expectNewTab } = await import("./test-link-marks");
const { expectAccessible } = await import("./test-a11y");

let asked: string[];
let refreshing: boolean;
beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  refreshing = true;
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    return Response.json(answer(refreshing));
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Runs the card's timers this far, letting each look's answer land. */
async function pass(ms: number) {
  for (let t = 0; t < ms; t += 500) await act(async () => void (await vi.advanceTimersByTimeAsync(500)));
}

describe("afk's GitHub App row's looks", () => {
  it("looks again while its first answer says a reading is in flight, and stops once one says none is", async () => {
    first.value = answer(true);
    render(<GitHubAppRow />);
    await pass(1_500);
    expect(asked).toEqual(["/api/git-of-record"]);
    refreshing = false;
    await pass(1_500);
    expect(asked).toEqual(["/api/git-of-record", "/api/git-of-record"]);
    await pass(10_000);
    expect(asked).toHaveLength(2);
  });

  it("stops looking after about 30 s of answers that say a reading is in flight", async () => {
    first.value = answer(true);
    render(<GitHubAppRow />);
    await pass(60_000);
    expect(asked.length).toBeGreaterThanOrEqual(19);
    expect(asked.length).toBeLessThanOrEqual(21);
  });

  it("asks for a fresh reading as its tab comes back, then looks again until it lands", async () => {
    first.value = answer(false);
    render(<GitHubAppRow />);
    await pass(5_000);
    expect(asked).toEqual([]);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await pass(1_500);
    expect(asked).toEqual(["/api/git-of-record?refresh=1", "/api/git-of-record"]);
  });
});

describe("the reading's age on afk's GitHub App row", () => {
  it("says nothing while the reading is inside its five minutes", () => {
    const { container } = render(<ReadingAge readAt={new Date(Date.now() - 4 * 60_000).toISOString()} />);
    expect(container.textContent).toBe("");
  });

  it("says how old a reading past its hold is, moving with the minute", async () => {
    const { container } = render(<ReadingAge readAt={new Date(Date.now() - 40 * 60_000).toISOString()} />);
    expect(container.textContent).toBe("Read from GitHub 40 minutes ago");
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(container.textContent).toBe("Read from GitHub 41 minutes ago");
  });
});

// AFK-9812 (`reg-github.html`). Once the App exists and before any owner
// has it, the row offers its install page beside its name; once installed,
// ⋯ holds Install on GitHub, and each owner shows how many repos it reaches
// and the client that holds it, or Not claimed yet with Give to a client….
const APP = { name: "afk-fixture", slug: "afk-fixture", htmlUrl: "https://github.com/apps/afk-fixture" };
const INSTALL = "https://github.com/apps/afk-fixture/installations/new";
const withApp = (owners: unknown[], more: Record<string, unknown> = {}) => ({
  ...answer(false),
  app: APP,
  installUrl: INSTALL,
  checksInstalls: true,
  owners,
  readAt: new Date().toISOString(),
  clients: [
    { id: "c1", name: "Acme" },
    { id: "c2", name: "Globex" },
  ],
  ...more,
});

describe.each([1280, 375])("afk's GitHub App row at %ipx", (width) => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    window.dispatchEvent(new Event("resize"));
    sent.length = 0;
    Object.assign(give, { refuse: null, hold: null });
  });

  it("offers Create on GitHub while afk has no App, saying what it asks for", async () => {
    first.value = answer(false);
    render(<GitHubAppRow />);
    expect(screen.getByText("No GitHub App yet")).toBeTruthy();
    expect(screen.getByText("afk’s GitHub App")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create on GitHub" })).toBeTruthy();
    expect(screen.getByText("afk lands and imports on GitHub as an App you make here. It asks to write code and read metadata, and nothing else.")).toBeTruthy();
    await expectAccessible(document.body, `GitHubApps afk’s App none ${width}`);
  });

  it("offers Install on GitHub in a new tab beside its name while no owner has it, with no menu", async () => {
    first.value = withApp([{ owner: "unreached-owner", installed: false }]);
    render(<GitHubAppRow />);
    const link = screen.getByRole("link", { name: "Install on GitHub" });
    expect(link.getAttribute("href")).toBe(INSTALL);
    expectNewTab(link);
    expect(screen.queryByRole("button", { name: "More for afk-fixture" })).toBeNull();
    expect(
      screen.getByText(
        "Install it on an owner, with access to each repo a client will land or import, then give the installation to that client. A client’s Admin can also install it from the client’s Settings.",
      ),
    ).toBeTruthy();
    await expectAccessible(document.body, `GitHubApps afk’s App made ${width}`);
  });

  it("lists each owner it is installed on with its reach and the client that holds it, one not claimed yet, and the failed read in words", async () => {
    vi.useRealTimers();
    first.value = withApp(
      [
        { owner: "named-owner", installed: true, id: 1, selection: "selected", repos: 6, client: { id: "c1", name: "Acme" } },
        { owner: "all-owner", installed: true, id: 2, selection: "all", repos: 3, client: { id: "c2", name: "Globex" } },
        { owner: "chosen-owner", installed: true, id: 3, selection: "selected", repos: 2, names: ["chosen-owner/field-app", "chosen-owner/field-api"], client: null },
        { owner: "unreached-owner", installed: false },
      ],
      { error: "GitHub didn't answer when afk read the installations: 502 Bad Gateway." },
    );
    render(<GitHubAppRow />);
    expect(screen.getByText("Lands, imports and publishes. Installed on 3 owners:")).toBeTruthy();
    const row = (owner: string) => screen.getByText(owner).parentElement!;
    expect(within(row("named-owner")).getByText("6 repos")).toBeTruthy();
    expect(within(row("named-owner")).getByText("Acme")).toBeTruthy();
    expect(within(row("all-owner")).getByText("all repos")).toBeTruthy();
    expect(within(row("chosen-owner")).getByText("Not claimed yet")).toBeTruthy();
    expect(screen.queryByText("unreached-owner")).toBeNull();
    expect(screen.queryByRole("link", { name: "Install on GitHub" })).toBeNull();
    expect(screen.getByText("GitHub didn't answer when afk read the installations: 502 Bad Gateway.").className).toContain("text-destructive");
    expect(screen.getByRole("button", { name: "More for afk-fixture" })).toBeTruthy();
    await expectAccessible(document.body, `GitHubApps afk’s App installed ${width}`);
    fireEvent.click(within(row("chosen-owner")).getByRole("button", { name: "Give to a client…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Give chosen-owner to a client")).toBeTruthy();
    expect(within(dialog).getByText("chosen-owner/field-api")).toBeTruthy();
    await expectAccessible(document.body, `GitHubApps give ${width}`);
    expect(within(dialog).getByText(/The client you give it to is the only one afk lands, imports or publishes for under chosen-owner/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Give to Acme" }));
    await waitFor(() => expect(sent).toEqual([{ url: "/api/git-of-record/github/give", body: { installationId: 3, clientId: "c1" } }]));
  });

  it("reads 1 repo, and chosen repos where no product names the owner, and holds Install on GitHub under ⋯ in a new tab", async () => {
    vi.useRealTimers();
    first.value = withApp([
      { owner: "one-owner", installed: true, id: 5, selection: "selected", repos: 1, client: { id: "c1", name: "Acme" } },
      { owner: "unnamed-owner", installed: true, id: 6, selection: "selected", named: false, client: null },
    ]);
    render(<GitHubAppRow />);
    const row = (owner: string) => screen.getByText(owner).parentElement!;
    expect(within(row("one-owner")).getByText("1 repo")).toBeTruthy();
    expect(within(row("unnamed-owner")).getByText("chosen repos")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "More for afk-fixture" }));
    const item = await screen.findByRole("menuitem", { name: "Install on GitHub" });
    expect(item.getAttribute("href")).toBe(INSTALL);
    expectNewTab(item);
    await expectAccessible(document.body, `GitHubApps menu ${width}`);
  });

  it("says Giving… while Give waits, and the refusal's words in the dialog when afk refuses", async () => {
    vi.useRealTimers();
    first.value = withApp([{ owner: "chosen-owner", installed: true, id: 3, selection: "selected", repos: 2, client: null }]);
    let release!: () => void;
    give.hold = new Promise<void>((r) => (release = r));
    give.refuse = "That installation is a client's already, so nothing was changed.";
    render(<GitHubAppRow />);
    fireEvent.click(screen.getByRole("button", { name: "Give to a client…" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Give to Acme" }));
    expect(await within(dialog).findByRole("button", { name: "Giving…" })).toBeTruthy();
    await act(async () => release());
    expect(await within(dialog).findByText(give.refuse)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Give to Acme" })).toBeTruthy();
    await expectAccessible(document.body, `GitHubApps give refused ${width}`);
  });

  it("leaves out the client's own install where the App can't check who installs it (AFK-9778's answer)", () => {
    first.value = withApp([], { checksInstalls: false });
    render(<GitHubAppRow />);
    expect(screen.getByText("Install it on an owner, with access to each repo a client will land or import, then give the installation to that client.")).toBeTruthy();
  });
});

// AFK-10591. Each press that sends turns to the act's own word while its
// write is out, locked but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("GitHubAppRow, a press while its write is out (AFK-10591)", () => {
  let release = () => {};
  const hold = () => {
    give.hold = new Promise((resolve) => (release = resolve));
  };
  afterEach(() => Object.assign(give, { refuse: null, hold: null }));
  async function press(button: HTMLElement, word: string, name: string) {
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `${name} ${word}`);
    await act(async () => release());
  }

  it("reads Creating… on Create on GitHub", async () => {
    vi.useRealTimers();
    hold();
    // Refused, so nothing posts a form once it answers; the refusal reads beside Create, never the browser's alert (AFK-11246).
    give.refuse = "afk couldn't be reached.";
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    first.value = answer(false);
    render(<GitHubAppRow />);
    await press(screen.getByRole("button", { name: "Create on GitHub" }), "Creating…", "GitHubApps afk’s App");
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not prepare the App's manifest: afk couldn't be reached.");
    expect(line.previousElementSibling?.textContent).toContain("Create on GitHub");
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads Giving… until the row has read the installation back (AFK-11246)", async () => {
    vi.useRealTimers();
    let landed = () => {};
    reread.fn = () => new Promise<void>((r) => (landed = r));
    first.value = withApp([{ owner: "chosen-owner", installed: true, id: 3, selection: "selected", repos: 2, client: null }]);
    render(<GitHubAppRow />);
    fireEvent.click(screen.getByRole("button", { name: "Give to a client…" }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Give to Acme" })));
    expect(within(dialog).getByRole("button", { name: "Giving…" })).toBeTruthy();
    await act(async () => landed());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    reread.fn = () => undefined;
  });
});
