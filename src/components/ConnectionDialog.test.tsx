// @vitest-environment jsdom
//
// AFK-9810. + Connection's dialog (`client-add.html`, `client-kinds.html`):
// the system, then how afk signs in, then where and the credential. Check
// asks whose the credential is, a classic GitHub token's line holds it to
// its owner, and Connect is pressable once Check has passed on the fields
// as they stand. A Change keeps the system and the place. Jira and
// Confluence take a person's API token with its email (AFK-9813).
// Accessible to axe.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { vercelIntegrationUrl } from "@/lib/connections/vercel-integration";
import ConnectionDialog from "./ConnectionDialog";
import { expectAccessible } from "./test-a11y";

const sent: { url: string; body?: unknown }[] = [];
const sender = (url: string) => async (opts: { body?: unknown } = {}) => {
  sent.push({ url, body: opts.body });
  if (url === "check" && (opts.body as { reach?: string } | undefined)?.reach?.startsWith("git@")) {
    return {
      ok: true,
      status: 200,
      data: {
        place: "ssh://git.example.dev",
        identity: { kind: "key" },
        identityLine: "A deploy key for git.example.dev",
        lapsesAt: null,
        public: false,
        hostKeys: [{ type: "ssh-ed25519", fingerprint: "SHA256:shownFixtureKey", line: "git.example.dev ssh-ed25519 AAAAshown" }],
      },
    };
  }
  // The date the person typed comes back as Check's view sends it, the date alone (`shownLapse`, AFK-10616).
  if (url === "check" && (opts.body as { tool?: string }).tool === "confluence") {
    return {
      ok: true,
      status: 200,
      data: { place: "acme.atlassian.net", identity: { kind: "atlassian" }, identityLine: "Sam Okafor, an Atlassian user", lapsesAt: "2027-03-12", public: false },
    };
  }
  if (url === "check") {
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
  return { ok: true, status: 201, data: { connection: "k-new" } };
};
const onDone = vi.fn();
/** A deploy key's shape with nothing in it, put together here so no scanner reads a key in the file. */
const FAKE_KEY = ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----\nfixture\n-----END", "OPENSSH", "PRIVATE", "KEY-----"].join(" ");

afterEach(() => {
  cleanup();
  sent.length = 0;
  onDone.mockClear();
});

function dialog(changing?: Parameters<typeof ConnectionDialog>[0]["changing"]) {
  render(
    <ConnectionDialog
      clientName="Example Ltd"
      check={sender("check") as never}
      connect={sender("connect") as never}
      install={null}
      changing={changing}
      onClose={() => {}}
      onDone={onDone}
    />,
  );
}

describe("+ Connection's dialog", () => {
  it("adds a GitHub token: Check names whose it is with the classic line, then Connect (Q8)", async () => {
    dialog();
    expect(screen.getByRole("dialog", { name: "Add a connection for Example Ltd" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /^A token/ }));
    fireEvent.change(screen.getByLabelText("Owner"), { target: { value: "example" } });
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "ghp_fixture" } });
    await expectAccessible(document.body, "ConnectionDialog");
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByText("Signed in as fixture-user, a GitHub user · no lapse date yet");
    expect(screen.getByText(/A classic token reaches every organization fixture-user belongs to\. afk uses it only on example/)).toBeTruthy();
    expect(sent[0]).toEqual({ url: "check", body: { tool: "git", reach: "example", credential: JSON.stringify({ user: "", token: "ghp_fixture" }), lapsesAt: null } });
    await expectAccessible(document.body, "ConnectionDialog checked");
    // A change to a field asks for Check again.
    fireEvent.change(screen.getByLabelText("Owner"), { target: { value: "example2" } });
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Owner"), { target: { value: "example" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    await waitFor(() => expect(sent.at(-1)).toMatchObject({ url: "connect", body: { tool: "git", reach: "example" } }));
    expect(onDone).toHaveBeenCalledWith("k-new");
  });

  it("takes a host, a user name and a token for another git host, and a site and a key for Jira", () => {
    dialog();
    fireEvent.click(screen.getByRole("radio", { name: "Another git host" }));
    expect(screen.getByLabelText("Host")).toBeTruthy();
    expect(screen.getByLabelText("User name")).toBeTruthy();
    expect((screen.getByLabelText("Token") as HTMLInputElement).type).toBe("password");
    expect(screen.getByLabelText("Token lapses on")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Jira" }));
    expect(screen.getByLabelText("Site")).toBeTruthy();
    // A service account's scoped API token is masked as it is pasted, as a person's is (AFK-10448).
    expect((screen.getByLabelText("Key") as HTMLInputElement).type).toBe("password");
    expect(screen.getByRole("radio", { name: /^A service account/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /^A person's API token/ })).toBeTruthy();
  });

  it("takes a person's email and API token for Confluence, and Check names them as an Atlassian user (AFK-9813)", async () => {
    dialog();
    fireEvent.click(screen.getByRole("radio", { name: "Confluence" }));
    fireEvent.click(screen.getByRole("radio", { name: /^A person's API token/ }));
    expect(screen.getByText("An API token someone makes on their own Atlassian account, with their email.")).toBeTruthy();
    expect(screen.queryByLabelText("Key")).toBeNull();
    fireEvent.change(screen.getByLabelText("Site"), { target: { value: "acme.atlassian.net" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "ATATT-fixture" } });
    expect((screen.getByLabelText("API token") as HTMLInputElement).type).toBe("password");
    // A person's token goes with the email it was made under.
    expect(screen.getByRole("button", { name: "Check" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "sam@acme.example" } });
    fireEvent.change(screen.getByLabelText("Token lapses on"), { target: { value: "2027-03-12" } });
    await expectAccessible(document.body, "ConnectionDialog person");
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByText("Signed in as Sam Okafor, an Atlassian user · renew by 12 Mar 2027");
    expect(sent[0]).toEqual({
      url: "check",
      body: { tool: "confluence", reach: "acme.atlassian.net", credential: JSON.stringify({ email: "sam@acme.example", token: "ATATT-fixture" }), lapsesAt: "2027-03-12" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    await waitFor(() => expect(sent.at(-1)).toMatchObject({ url: "connect", body: { tool: "confluence", reach: "acme.atlassian.net" } }));
  });

  it("changes a person's Atlassian token as one, with its email", async () => {
    dialog({ id: "k2", tool: "confluence", reach: "acme.atlassian.net", name: "acme.atlassian.net on Confluence", identityKind: "atlassian" });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "sam@acme.example" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "renewed" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent[1]).toEqual({ url: "connect", body: { credential: JSON.stringify({ email: "sam@acme.example", token: "renewed" }) } }));
  });

  it("changes a service account's Atlassian key in a masked field (AFK-10448)", () => {
    dialog({ id: "k3", tool: "jira", reach: "acme.atlassian.net", name: "acme.atlassian.net on Jira", identityKind: "service" });
    const key = screen.getByLabelText("Key") as HTMLInputElement;
    expect(key.type).toBe("password");
    expect(key.placeholder).toBe("Leave empty to keep the key afk holds");
    expect(screen.queryByLabelText("API token")).toBeNull();
  });

  it("changes a token, keeping the system and the place, and sends only the new credential", async () => {
    dialog({ id: "k1", tool: "git", reach: "https://gitlab.example.dev", name: "gitlab.example.dev" });
    expect(screen.getByRole("dialog", { name: "Change gitlab.example.dev" })).toBeTruthy();
    expect(screen.queryByLabelText("Host")).toBeNull();
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "renewed" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(sent[0]).toMatchObject({ url: "check", body: { tool: "git", reach: "https://gitlab.example.dev" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent[1]).toEqual({ url: "connect", body: { credential: JSON.stringify({ user: "", token: "renewed" }) } }));
  });

  // AFK-9817, `client-kinds.html`: Vercel through afk's integration, or a person's token, which asks for the team only where it reaches several.
  it("connects Vercel with a token, asking for the team only once Check says it reaches several (Q8)", async () => {
    let asked = 0;
    const check = async (opts: { body?: unknown } = {}) => {
      sent.push({ url: "check", body: opts.body });
      if (asked++ === 0) {
        return { ok: false, status: 409, line: "This token reaches 2 Vercel teams: acme and labs. Name the team afk delivers to.", data: { error: "x", teams: ["acme", "labs"] } };
      }
      // Vercel's lapse is an instant, read where its reader is: local noon reads as 1 Jun in every zone (AFK-8862).
      return { ok: true, status: 200, data: { place: "acme", identity: { kind: "user" }, identityLine: "sam, a Vercel user · team acme", lapsesAt: new Date(2027, 5, 1, 12).toISOString(), public: false } };
    };
    render(<ConnectionDialog clientName="Example Ltd" check={check as never} connect={sender("connect") as never} install={null} onClose={() => {}} onDone={onDone} />);
    fireEvent.click(screen.getByRole("radio", { name: "Vercel" }));
    expect(screen.getByRole("radio", { name: /^afk's Vercel integration/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /^A token/ }));
    expect(screen.queryByLabelText("Team")).toBeNull();
    expect(screen.queryByLabelText(/lapses on/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "vercel-fixture" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByText("This token reaches 2 Vercel teams: acme and labs. Name the team afk delivers to.");
    expect(sent[0]).toEqual({ url: "check", body: { tool: "vercel", reach: "", credential: "vercel-fixture", lapsesAt: null } });
    fireEvent.change(screen.getByLabelText("Team"), { target: { value: "acme" } });
    screen.getByText("This token reaches acme, labs. afk uses it on the team you name, and on no other.");
    await expectAccessible(document.body, "ConnectionDialog Vercel team");
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByText("Signed in as sam, a Vercel user · team acme · renew by 1 Jun 2027");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(sent.at(-1)).toEqual({ url: "connect", body: { tool: "vercel", reach: "acme", credential: "vercel-fixture", lapsesAt: null } }));
  });

  it("installs afk's Vercel integration from Vercel, in another tab, with no Check (Q8)", async () => {
    const INSTALL = `${vercelIntegrationUrl("afk-test")}/new?state=s1`;
    const opened = { location: { href: "" }, opener: {} as unknown, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(opened as unknown as Window);
    try {
      const install = async () => ({ ok: true, status: 200, data: { installUrl: INSTALL } });
      render(<ConnectionDialog clientName="Example Ltd" check={sender("check") as never} connect={sender("connect") as never} install={null} vercelInstall={install as never} onClose={() => {}} onDone={onDone} />);
      fireEvent.click(screen.getByRole("radio", { name: "Vercel" }));
      expect(screen.queryByRole("button", { name: "Check" })).toBeNull();
      await expectAccessible(document.body, "ConnectionDialog Vercel integration");
      fireEvent.click(screen.getByRole("button", { name: /Install afk’s Vercel integration/ }));
      await screen.findByText("Vercel is open in another tab. Once it sends you back, the team shows in this client’s Connections.");
      expect(opened.location.href).toBe(INSTALL);
    } finally {
      open.mockRestore();
    }
  });

  // AFK-9850. An install press reads Opening GitHub… or Opening Vercel… until afk has issued its state, locked with focus kept.
  describe("an install press while afk issues its state (AFK-9850)", () => {
    const opened = { location: { href: "" }, opener: {} as unknown, close: vi.fn() };
    let answer: (v: unknown) => void = () => {};
    const held = () => new Promise((resolve) => (answer = resolve));
    async function press(name: RegExp, word: string, label: string) {
      const button = screen.getByRole("button", { name });
      // The dialog puts focus in itself as it opens; the press takes it from there.
      await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
      // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
      button.focus();
      await act(async () => {
        fireEvent.keyDown(button, { key: "Enter" });
        fireEvent.click(button);
        fireEvent.keyUp(button, { key: "Enter" });
      });
      // The space before the glyph that says it opens another tab.
      expect(button.textContent?.trim()).toBe(word);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(button);
      await expectAccessible(document.body, label);
      return button;
    }

    it.each([
      [/^Install afk’s reader App/, "installUrl"],
      [/^It’s installed: confirm on GitHub/, "authorizeUrl"],
    ] as const)("reads Opening GitHub… on %s, and locks the other", async (name, page) => {
      const open = vi.spyOn(window, "open").mockReturnValue(opened as unknown as Window);
      try {
        render(<ConnectionDialog clientName="Example Ltd" check={sender("check") as never} connect={sender("connect") as never} install={held as never} onClose={() => {}} onDone={onDone} />);
        fireEvent.change(screen.getByLabelText("Owner"), { target: { value: "example" } });
        await press(name, "Opening GitHub…", `ConnectionDialog opening GitHub (${page})`);
        const other = screen.getAllByRole("button").find((b) => /reader App|confirm on GitHub/.test(b.textContent ?? ""))!;
        expect(other.getAttribute("aria-disabled")).toBe("true");
        await act(async () => answer({ ok: true, status: 200, data: { state: "s1", installUrl: "https://app.localhost/github/install", authorizeUrl: "https://app.localhost/github/authorize" } }));
        expect(opened.location.href).toBe(page === "installUrl" ? "https://app.localhost/github/install" : "https://app.localhost/github/authorize");
      } finally {
        open.mockRestore();
      }
    });

    it("reads Opening Vercel… on Install afk’s Vercel integration", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(opened as unknown as Window);
      try {
        render(<ConnectionDialog clientName="Example Ltd" check={sender("check") as never} connect={sender("connect") as never} install={null} vercelInstall={held as never} onClose={() => {}} onDone={onDone} />);
        fireEvent.click(screen.getByRole("radio", { name: "Vercel" }));
        await press(/Install afk’s Vercel integration/, "Opening Vercel…", "ConnectionDialog opening Vercel");
        await act(async () => answer({ ok: true, status: 200, data: { installUrl: "https://app.localhost/vercel/install" } }));
        await screen.findByText(/Vercel is open in another tab/);
      } finally {
        open.mockRestore();
      }
    });

    // AFK-11892: Opening Vercel… gives way, in the render afk's answer lands in, to the line saying Vercel is open.
    it("swaps Opening Vercel… for the Vercel-is-open line in one render, from afk's installUrl (AFK-11892)", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(opened as unknown as Window);
      try {
        render(<ConnectionDialog clientName="Example Ltd" check={sender("check") as never} connect={sender("connect") as never} install={null} vercelInstall={held as never} onClose={() => {}} onDone={onDone} />);
        fireEvent.click(screen.getByRole("radio", { name: "Vercel" }));
        const button = await press(/Install afk’s Vercel integration/, "Opening Vercel…", "ConnectionDialog opening Vercel, held");
        expect(screen.queryByText(/Vercel is open in another tab/)).toBeNull();
        await act(async () => answer({ ok: true, status: 200, data: { installUrl: "https://app.localhost/vercel/install" } }));
        expect(screen.getByText(/Vercel is open in another tab/)).toBeTruthy();
        expect(button.textContent?.trim()).toBe("Install afk’s Vercel integration");
        expect(opened.location.href).toBe("https://app.localhost/vercel/install");
      } finally {
        open.mockRestore();
      }
    });
  });

  it("adds a deploy key on another git host: Check shows the host's key not trusted yet, and Connect pins the one confirmed (AFK-9811)", async () => {
    dialog();
    fireEvent.click(screen.getByRole("radio", { name: "Another git host" }));
    fireEvent.click(screen.getByRole("radio", { name: /^A deploy key/ }));
    expect(screen.queryByLabelText("User name")).toBeNull();
    expect(screen.queryByLabelText("Token lapses on")).toBeNull();
    fireEvent.change(screen.getByLabelText("Host"), { target: { value: "git@git.example.dev" } });
    fireEvent.change(screen.getByLabelText("Deploy key (private key, no passphrase)"), { target: { value: FAKE_KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect((await screen.findByText(/not trusted yet/)).textContent).toBe(
      "Host key ed25519 SHA256:shownFixtureKey — not trusted yet. Compare it with the fingerprint git.example.dev's administrator publishes before confirming.",
    );
    expect(screen.getByText("A deploy key for git.example.dev · nothing to renew")).toBeTruthy();
    await expectAccessible(document.body, "ConnectionDialog, a deploy key's host key");
    fireEvent.click(screen.getByRole("button", { name: "Confirm this key" }));
    expect(screen.getByText("Host key ed25519 SHA256:shownFixtureKey confirmed: afk pins it when you connect.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("k-new"));
    expect(sent.at(-1)).toEqual({
      url: "connect",
      body: {
        tool: "git",
        reach: "git@git.example.dev",
        credential: JSON.stringify({ privateKey: FAKE_KEY }),
        lapsesAt: null,
        hostKey: "git.example.dev ssh-ed25519 AAAAshown",
      },
    });
  });
});
