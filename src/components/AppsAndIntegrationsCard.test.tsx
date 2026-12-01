// @vitest-environment jsdom
//
// AFK-6275, Q8; AFK-9817. All clients' Apps and integrations card's Vercel row, which
// holds afk's Vercel integration, reads as accessible to axe in each state
// `reg-vercel.html` draws: no integration yet, the dialog, registered with
// no team, installed, and can't read Vercel; and, since AFK-7830, the looks
// it takes while a read runs behind an answer, and the reading's age.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERCEL_SCOPES } from "@/lib/connections/vercel-scopes";
import { VERCEL_CONSOLE_URL, vercelIntegrationUrl } from "@/lib/connections/vercel-integration";
import { expectAccessible } from "./test-a11y";

const register = { slug: "afk-acme", redirectUrl: "https://afk.example/api/vercel/callback", scopes: [...VERCEL_SCOPES], console: VERCEL_CONSOLE_URL };
const integration = { slug: "afk-acme", url: vercelIntegrationUrl("afk-acme") };
let view: unknown;

vi.mock("@/lib/client-data", async () => {
  const { useState } = await import("react");
  return {
    // A refused save's line in afk's own words (AFK-11246).
    pressFailure: (what: string, failed: { line: string }) => `${what}: ${failed.line}`,
    // The GitHub Apps above the integration (AFK-9812) read none made here: `GitHubApps.test` and its neighbours draw them.
    useDetail: (url: string) => {
      const [data, setData] = useState(
        url === "/api/git-of-record" ? { app: null, installUrl: null, owners: [], error: null } : url === "/api/git-of-record/github-reader" ? { app: null } : url.startsWith("/api/git-of-record/github-fixture-writer") ? { leases: false } : view,
      );
      return { data, setData, refresh: () => {} };
    },
    mutate: vi.fn(),
  };
});

const { mutate } = await import("@/lib/client-data");
const { default: VercelCard } = await import("./AppsAndIntegrationsCard");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the Apps and integrations card", () => {
  it("offers Add on Vercel with no integration yet, and its dialog gives the values to copy (Q8)", async () => {
    view = { integration: null, register, teams: [], error: null };
    render(<VercelCard />);
    screen.getByRole("heading", { name: "Apps and integrations" });
    screen.getByText("No Vercel integration yet");
    screen.getByText("afk delivers to Vercel as an integration you register here. Each client’s team then installs it from the client’s Settings.");
    await expectAccessible(document.body, "AppsAndIntegrationsCard empty");
    fireEvent.click(screen.getByRole("button", { name: "Add on Vercel" }));
    await screen.findByRole("dialog", { name: "Add afk's Vercel integration" });
    screen.getByText(register.redirectUrl);
    // Every scope the callback and a delivery need, each at a level Vercel offers (AFK-6996).
    for (const scope of ["Deployments: Read/Write", "Projects: Read/Write", "Project Environment Variables: Read/Write", "Team: Read"]) screen.getByText(scope);
    expect((screen.getByRole("textbox", { name: "URL slug" }) as HTMLInputElement).value).toBe("afk-acme");
    expect(screen.getByLabelText("Client secret").getAttribute("type")).toBe("password");
    await expectAccessible(document.body, "AppsAndIntegrationsCard dialog");
    // A pressed Copy is named by the Copied it shows (AFK-4990).
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Copy Redirect URL" }));
    await screen.findByRole("button", { name: "Copied Redirect URL" });
  });

  it("says no team has installed it yet once registered (Q8)", async () => {
    view = { integration, register, teams: [], error: null };
    render(<VercelCard />);
    expect(screen.getByRole("link", { name: /afk-acme/ }).getAttribute("href")).toBe(integration.url);
    screen.getByText("No Vercel team has installed it yet. A client's Settings connects one.");
    screen.getByText("afk’s Vercel integration");
    // The lead names the integration alone until AFK-9812 adds afk's GitHub Apps.
    screen.getByText("The Apps and the integration afk signs in to GitHub and Vercel with. Each installation belongs to one client, which uses it from its own Settings.");
    fireEvent.click(screen.getByRole("button", { name: "More for afk-acme" }));
    await screen.findByRole("menuitem", { name: "Change…" });
    await expectAccessible(document.body, "AppsAndIntegrationsCard registered");
  });

  it("lists each team with its client and projects, and the error where Vercel can't be read (Q8)", async () => {
    view = { integration, register, teams: [{ slug: "acme", clientId: "c1", client: "Acme", projects: 1 }, { slug: "acme-labs", clientId: "c1", client: "Acme", projects: 3 }], error: "Vercel said 403 to reading the team's projects" };
    render(<VercelCard />);
    screen.getByText("Delivers to Vercel. Installed by 2 teams:");
    screen.getByText("1 project");
    screen.getByText("3 projects");
    expect(screen.getAllByText("Acme")).toHaveLength(2);
    screen.getByText("Vercel said 403 to reading the team's projects");
    await expectAccessible(document.body, "AppsAndIntegrationsCard installed");
  });

  it("looks again plainly while a read runs behind the answer, until one shows none (AFK-7830)", async () => {
    vi.useFakeTimers();
    const team = { slug: "acme", clientId: "c1", client: "Acme", projects: 1 };
    view = { integration, register, teams: [team], error: null, reading: true, readAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), staleAt: new Date(Date.now() - 2 * 3_600_000 + 5 * 60_000).toISOString() };
    const asked: string[] = [];
    let answers = [{ ...(view as object), reading: true }, { ...(view as object), teams: [{ ...team, projects: 4 }], reading: false, readAt: new Date().toISOString(), staleAt: new Date(Date.now() + 5 * 60_000).toISOString() }];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      const [next, ...rest] = answers;
      answers = rest.length ? rest : [next];
      return new Response(JSON.stringify(next), { status: 200 });
    });
    render(<VercelCard />);
    screen.getByText("1 project");
    screen.getByText("Read from Vercel 2 hours ago");
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    screen.getByText("4 projects");
    // Read now, so no age; and no more looks once an answer shows no read behind it.
    expect(screen.queryByText(/Read from Vercel/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(asked).toEqual(["/api/vercel/integration", "/api/vercel/integration"]);
  });

  it("says the reading's age once it is past its five minutes, moving with the minute (AFK-7830)", async () => {
    vi.useFakeTimers();
    view = { integration, register, teams: [{ slug: "acme", clientId: "c1", client: "Acme", projects: 1 }], error: null, reading: false, readAt: new Date(Date.now() - 4.5 * 60_000).toISOString(), staleAt: new Date(Date.now() + 30_000).toISOString() };
    render(<VercelCard />);
    expect(screen.queryByText(/Read from Vercel/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    screen.getByText("Read from Vercel 6 minutes ago");
    await expectAccessible(document.body, "AppsAndIntegrationsCard reading age");
  });
});

// AFK-11246: a save afk never got reads in the dialog, as role="alert", and the dialog stays.
describe("the Vercel integration's dialog whose save failed (AFK-11246)", () => {
  it("reads the failure in the dialog, led by what it couldn't do, never in the browser's alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    vi.mocked(mutate).mockResolvedValueOnce({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." } as never);
    view = { integration: null, register, teams: [], error: null };
    render(<VercelCard />);
    fireEvent.click(screen.getByRole("button", { name: "Add on Vercel" }));
    const dialog = await screen.findByRole("dialog", { name: "Add afk's Vercel integration" });
    fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "oac_fixture" } });
    fireEvent.change(screen.getByLabelText("Client secret"), { target: { value: "fixture-secret" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Couldn't save the integration: afk couldn't be reached.");
    expect(dialog.contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(alert).not.toHaveBeenCalled();
  });
});
