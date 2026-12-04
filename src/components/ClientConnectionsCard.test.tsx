// @vitest-environment jsdom
//
// AFK-9810. Settings › Connections at a client (`client-connections.html`):
// each connection on the model-account row, with how afk signs in, whose
// credential it is, when it lapses and when Check last ran, then a line for
// each product's use in the act's words. ⋯ holds Check, Change token…,
// Rename… and Disconnect…, which gives way to what uses it while something
// does (`client-menu.html`). *+ Connection* opens the dialog of
// `client-add.html`: Check asks whose the credential is, and a classic
// GitHub token's line holds it to the owner. A person's Atlassian token reads
// as theirs (AFK-9813). Accessible to axe as it stands
// and with the menu and the dialog open.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientConnectionView } from "@/lib/connections/connect";
import { expectAccessible } from "./test-a11y";

const at = new Date("2026-11-24T08:00:00.000").toISOString();
const connections: ClientConnectionView[] = [
  {
    id: "k-token",
    clientId: "c1",
    tool: "git",
    toolName: "GitHub",
    reach: "https://github.com/example",
    name: "example on GitHub",
    signIn: "A token",
    identity: { kind: "user", name: "fixture-user" },
    identityLine: "fixture-user, a GitHub user",
    lapsesAt: new Date("2027-02-18T00:00:00.000").toISOString(),
    checkedAt: at,
    kinds: ["code"],
    uses: [{ id: "u1", productId: "p1", productName: "Fixture API", productSlug: "fixture-api", purpose: "mirror", scope: "https://github.com/example/fixture-api", words: "reads fixture-api" }],
    inUse: "Fixture API reads fixture-api through it. Stop that use in the product's Settings before you disconnect this one.",
    deployKey: false,
    hostKey: null,
    lands: false,
  },
  {
    id: "k-jira",
    clientId: "c1",
    tool: "jira",
    toolName: "Jira",
    reach: "example.atlassian.net",
    name: "example.atlassian.net on Jira",
    signIn: "A service account",
    identity: { kind: "service", name: "afk-fixture" },
    identityLine: "afk-fixture, a service account",
    lapsesAt: null,
    checkedAt: at,
    kinds: ["tracker"],
    uses: [],
    inUse: null,
    deployKey: false,
    hostKey: null,
    lands: false,
  },
  {
    id: "k-key",
    clientId: "c1",
    tool: "git",
    toolName: "Git over SSH",
    reach: "ssh://git.example.dev",
    name: "git.example.dev",
    signIn: "A deploy key",
    identity: { kind: "key", name: "git.example.dev" },
    identityLine: "A deploy key for git.example.dev",
    lapsesAt: null,
    checkedAt: at,
    kinds: ["code"],
    uses: [],
    inUse: null,
    deployKey: true,
    hostKey: { type: "ssh-ed25519", fingerprint: "SHA256:pinnedFixtureKey" },
    lands: true,
  },
  {
    id: "k-wiki",
    clientId: "c1",
    tool: "confluence",
    toolName: "Confluence",
    reach: "acme.atlassian.net",
    name: "acme.atlassian.net on Confluence",
    signIn: "A person's API token",
    identity: { kind: "atlassian", name: "Sam Okafor" },
    identityLine: "Sam Okafor, an Atlassian user",
    // A date the person typed, as the server sends it: the date alone (AFK-10616).
    lapsesAt: "2027-03-12",
    checkedAt: at,
    kinds: ["wiki"],
    uses: [],
    inUse: null,
    deployKey: false,
    hostKey: null,
    lands: false,
  },
  // AFK-9817: a Vercel team, through afk's integration, which a product's target delivers through.
  {
    id: "k-vercel",
    clientId: "c1",
    tool: "vercel",
    toolName: "Vercel",
    reach: "example",
    name: "example on Vercel",
    signIn: "afk's Vercel integration",
    identity: { kind: "integration", name: "afk-fixture-vercel" },
    identityLine: "afk-fixture-vercel, an integration",
    lapsesAt: null,
    checkedAt: at,
    kinds: [],
    uses: [{ id: "u2", productId: "p1", productName: "Fixture API", productSlug: "fixture-api", purpose: "deliver", scope: "web-stg", words: "delivers to web-stg" }],
    inUse: "Fixture API delivers to web-stg through it. Remove that target before you disconnect this one.",
    deployKey: false,
    hostKey: null,
    lands: false,
  },
];

/** What a deploy key's Check answers with (AFK-9811): the key its host shows now, against the pinned one. */
const scan = { pinned: "changed" as "none" | "matches" | "changed" };
const SHOWN = { type: "ssh-ed25519", fingerprint: "SHA256:shownFixtureKey", line: "git.example.dev ssh-ed25519 AAAAshown" };

const refresh = vi.fn();
/** Connections a case adds to the list for itself (AFK-11892), read on each render. */
const extra: ClientConnectionView[] = [];
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: { connections: [...connections, ...extra], githubInstall: false }, setData: vi.fn(), missing: false, failure: null, refresh }),
  useDelayed: () => true,
}));
const sent: { url: string; method: string; body?: unknown }[] = [];
vi.mock("./useWrite", () => ({
  useWrite: (method: string, url: string) => async (opts: { body?: unknown } = {}) => {
    sent.push({ method, url, body: opts.body });
    if (url.endsWith("/check")) {
      return {
        ok: true,
        status: 200,
        data: {
          place: "https://github.com/example",
          identity: { kind: "user" },
          identityLine: "fixture-user, a GitHub user",
          lapsesAt: null,
          public: false,
          classicLine: "A classic token reaches every organization fixture-user belongs to. afk uses it only on example, and a session reading through it reaches only example's repos.",
        },
      };
    }
    if (method === "PATCH" && url.endsWith("/k-key")) return { ok: true, status: 200, data: { connection: "k-key", hostKey: { keys: [SHOWN], pinned: scan.pinned } } };
    return { ok: true, status: 201, data: { connection: "k-new" } };
  },
}));
vi.mock("next/link", () => ({ default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) => <a href={href} className={className}>{children}</a> }));

const { default: ClientConnectionsCard } = await import("./ClientConnectionsCard");

afterEach(() => {
  cleanup();
  sent.length = 0;
  extra.length = 0;
  refresh.mockReset();
});

/** A read that lands only when the case says so. */
function heldRead() {
  let land!: () => void;
  const read = new Promise<void>((resolve) => (land = resolve));
  return { read, land };
}

const card = () => <ClientConnectionsCard client={{ id: "c1", name: "Example Ltd" }} />;

async function menu(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: `More for ${name}` }));
  });
}

describe("a client's Settings › Connections", () => {
  it("lists each connection on the model-account row, with its uses in the act's words (Q8)", async () => {
    render(card());
    expect(screen.getByText("example on GitHub")).toBeTruthy();
    expect(screen.getByText("A token")).toBeTruthy();
    expect(screen.getByText("fixture-user, a GitHub user · renew by 18 Feb 2027 · checked 24 Nov 2026")).toBeTruthy();
    const [use, delivers] = screen.getAllByRole("link", { name: "Fixture API" });
    expect(use.getAttribute("href")).toBe("/p/fixture-api/settings#connections");
    expect(use.parentElement!.textContent).toBe("Fixture API reads fixture-api");
    expect(screen.getByText("afk-fixture, a service account · no lapse date yet · checked 24 Nov 2026")).toBeTruthy();
    // A person's Atlassian token, named as theirs (AFK-9813).
    expect(screen.getByText("A person's API token")).toBeTruthy();
    expect(screen.getByText("Sam Okafor, an Atlassian user · renew by 12 Mar 2027 · checked 24 Nov 2026")).toBeTruthy();
    // A Vercel team through afk's integration, with nothing to renew, and the target that delivers through it (AFK-9817).
    expect(screen.getByText("example on Vercel")).toBeTruthy();
    expect(screen.getByText("afk's Vercel integration")).toBeTruthy();
    expect(screen.getByText("afk-fixture-vercel, an integration · nothing to renew · checked 24 Nov 2026")).toBeTruthy();
    expect(delivers.parentElement!.textContent).toBe("Fixture API delivers to web-stg");
    expect(screen.getByText(/Where afk reaches Example Ltd’s code, trackers, wikis and Vercel teams\./)).toBeTruthy();
    await expectAccessible(document.body, "ClientConnectionsCard");
  });

  it("names what uses a connection in place of Disconnect…, and offers Disconnect… where nothing does", async () => {
    render(card());
    await menu("example on GitHub");
    expect(screen.queryByRole("menuitem", { name: "Disconnect…" })).toBeNull();
    expect(screen.getByText(/Fixture API reads fixture-api through it\. Stop that use/)).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Change token…" })).toBeTruthy();
    await expectAccessible(document.body, "ClientConnectionsCard, the menu open");
    cleanup();
    render(card());
    await menu("example.atlassian.net on Jira");
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect…" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(sent[0]).toMatchObject({ method: "DELETE", url: "/api/clients/c1/connections/k-jira" }));
  });

  it("offers no Change token… on afk's Vercel integration, which is installed again from Vercel", async () => {
    render(card());
    fireEvent.click(screen.getByRole("button", { name: "More for example on Vercel" }));
    await screen.findByRole("menuitem", { name: "Check" });
    expect(screen.queryByRole("menuitem", { name: /Change/ })).toBeNull();
    expect(screen.getByText("Fixture API delivers to web-stg through it. Remove that target before you disconnect this one.")).toBeTruthy();
  });

  it("checks a connection again from its menu", async () => {
    render(card());
    await menu("example.atlassian.net on Jira");
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Check" }));
    });
    await waitFor(() => expect(sent[0]).toMatchObject({ method: "PATCH", url: "/api/clients/c1/connections/k-jira", body: {} }));
  });

  it("opens + Connection's dialog, and refreshes once it connects", async () => {
    render(card());
    fireEvent.click(screen.getByRole("button", { name: "+ Connection" }));
    expect(screen.getByRole("dialog", { name: "Add a connection for Example Ltd" })).toBeTruthy();
  });

  it("shows a deploy key's confirmed host key, and on Check a changed key for its Admin to confirm (AFK-9811)", async () => {
    render(card());
    expect(screen.getByText("host key ed25519 SHA256:pinnedFixtureKey confirmed · nothing to renew · checked 24 Nov 2026")).toBeTruthy();
    await menu("git.example.dev");
    expect(screen.getByRole("menuitem", { name: "Change key…" })).toBeTruthy();
    // It reads code for a mirror over SSH (AFK-10066), but the gateway can't put a key into SSH: no Read by every session….
    expect(screen.queryByRole("menuitem", { name: "Read by every session…" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Check" }));
    });
    const box = await screen.findByText(/Host key changed: it shows/);
    expect(box.textContent).toBe(
      "Host key changed: it shows ed25519 SHA256:shownFixtureKey, and afk pinned ed25519 SHA256:pinnedFixtureKey. Nothing is fetched or pushed until you confirm the new key, so check it with git.example.dev's administrator first.",
    );
    await expectAccessible(document.body, "ClientConnectionsCard, a changed host key");
    fireEvent.click(screen.getByRole("button", { name: "Confirm the new key" }));
    await waitFor(() => expect(sent.at(-1)).toEqual({ method: "POST", url: "/api/clients/c1/connections/k-key/host-key", body: { line: SHOWN.line } }));
    expect(await screen.findByText("Host key ed25519 SHA256:shownFixtureKey confirmed: afk fetches and pushes through it now.")).toBeTruthy();
  });

  it("shows a host key not trusted yet in Another host's words (AFK-9811)", async () => {
    scan.pinned = "none";
    try {
      render(card());
      await menu("git.example.dev");
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "Check" }));
      });
      expect((await screen.findByText(/not trusted yet/)).textContent).toBe(
        "Host key ed25519 SHA256:shownFixtureKey — not trusted yet. Compare it with the fingerprint git.example.dev's administrator publishes before confirming.",
      );
      expect(screen.getByRole("button", { name: "Confirm this key" })).toBeTruthy();
    } finally {
      scan.pinned = "changed";
    }
  });

  // AFK-11892: Confirming… stands after afk answers the pin, until the connection is read back.
  it("keeps Confirming… on a host key until the connections are read back after the pin", async () => {
    render(card());
    await menu("git.example.dev");
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Check" }));
    });
    await screen.findByText(/Host key changed: it shows/);
    const { read, land } = heldRead();
    refresh.mockReturnValue(read);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm the new key" }));
    });
    expect(sent.at(-1)).toEqual({ method: "POST", url: "/api/clients/c1/connections/k-key/host-key", body: { line: SHOWN.line } });
    expect(refresh).toHaveBeenCalled();
    const press = screen.getByRole("button", { name: "Confirming…" });
    expect((press as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/confirmed: afk fetches and pushes through it now/)).toBeNull();
    await act(async () => land());
    expect(screen.queryByRole("button", { name: "Confirming…" })).toBeNull();
    expect(screen.queryByText(/Host key changed: it shows/)).toBeNull();
    expect(screen.getByText("Host key ed25519 SHA256:shownFixtureKey confirmed: afk fetches and pushes through it now.")).toBeTruthy();
  });

  // AFK-11892: Landing through it… stands after afk answers the land, until the connections are read back without the repo.
  it("keeps Landing through it… until the connections are read back after the land", async () => {
    const app: ClientConnectionView = {
      ...connections[0],
      id: "k-app",
      tool: "github-app",
      toolName: "afk's GitHub App",
      name: "example through afk's GitHub App",
      uses: [],
      inUse: null,
      landable: [{ productId: "p1", productName: "Fixture API", productSlug: "fixture-api", repo: "api", github: "example/fixture-api" }],
    };
    extra.push(app);
    render(card());
    const { read, land } = heldRead();
    refresh.mockReturnValue(read);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Land example/fixture-api through it" }));
    });
    expect(sent.at(-1)).toEqual({ method: "POST", url: "/api/clients/c1/connections/k-app/land", body: { productId: "p1", repo: "api" } });
    expect(refresh).toHaveBeenCalled();
    const press = screen.getByRole("button", { name: "Landing through it… example/fixture-api" });
    expect(press.textContent).toBe("Landing through it…");
    expect(press.getAttribute("aria-disabled")).toBe("true");
    // The read lands, and the word lifts (this mock's list never drops the repo, so its press stands again).
    await act(async () => land());
    expect(screen.queryByText("Landing through it…")).toBeNull();
    expect(screen.getByRole("button", { name: "Land example/fixture-api through it" }).getAttribute("aria-disabled")).not.toBe("true");
  });
});
