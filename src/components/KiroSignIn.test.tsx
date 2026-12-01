// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_BUDGETS, type AccountWithClients } from "@/lib/domain/clients";
import { SIGN_IN_ENDED, SIGN_IN_HOLDER_LINE, type SignInEnding, type SignInView } from "@/lib/kiro-signin-words";
import { expectAccessible } from "./test-a11y";

/*
 * Add account › Kiro › Sign in, and Sign in again (AFK-8027): every state the
 * plan's *Screens* table words for the dialog, from Starting to Profiles, and
 * each way one ends, at a desk's width and a 375px phone's. The routes are a
 * flow this test owns: the start answers `starting`, and each read back
 * answers the next state.
 */

const PROFILE = { arn: "arn:aws:codewhisperer:eu-central-1:000000000000:profile/STANDINSIGNIN", name: "Stand-in seat", region: "eu-central-1" };
const CODE: SignInView = { id: "f1", state: "code", userCode: "WDHK-QPTR", link: "https://fixture.awsapps.com/start/#/device?user_code=WDHK-QPTR", expiresAt: "2026-11-18T10:10:00.000Z" };

const flow = { reads: [] as SignInView[], gone: false };

vi.mock("@/lib/client-data", async (original) => ({
  ...(await original<typeof import("@/lib/client-data")>()),
  mutate: vi.fn(async (url: string) =>
    url === "/api/accounts/sign-in"
      ? { ok: true, status: 202, data: { signIn: { id: "f1", state: "starting" } } }
      : { ok: true, status: 201, data: { accounts: [] } },
  ),
  usePollCadence: vi.fn(() => 20),
}));
vi.mock("@/lib/live-client", () => ({ useLive: () => false }));

const { default: AccountDialog } = await import("./AccountDialog");
const { SignInAgainDialog, SignInSteps } = await import("./KiroSignIn");

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const GONE = "afk no longer holds this sign-in. Start again.";
const UNREACHED = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." } as const;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  flow.reads = [];
  flow.gone = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (flow.gone && url.startsWith("/api/accounts/sign-in/")) return reply({ error: GONE }, 404);
      if (url.startsWith("/api/accounts/sign-in/")) {
        return reply({ signIn: flow.reads.length > 1 ? flow.reads.shift() : flow.reads[0] });
      }
      return reply({ models: [{ model: "claude-opus-4-5", usedBy: ["do"] }] });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** At a desk's width, and at a 375px phone's. */
const WIDTHS = [1280, 375] as const;
function at(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

const ENDINGS = Object.keys(SIGN_IN_ENDED) as SignInEnding[];

describe.each(WIDTHS)("a Kiro sign-in's states at %ipx (AFK-8027)", (width) => {
  beforeEach(() => at(width));

  it("words Starting, Code and link, Waiting, and one profile or several", async () => {
    // The picker opens on real timers.
    vi.useRealTimers();
    const { rerender } = render(<SignInSteps view={{ id: "f1", state: "starting" }} profileArn={null} onProfile={() => {}} />);
    expect(screen.getByText("Asking Identity Center for a code…")).toBeTruthy();

    rerender(<SignInSteps view={CODE} profileArn={null} onProfile={() => {}} />);
    expect(screen.getByText("Open this link, sign in as yourself, and enter this code.")).toBeTruthy();
    expect(screen.getByText("WDHK-QPTR")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
    const link = screen.getByRole("link", { name: `${CODE.link} ↗` }) as HTMLAnchorElement;
    expect(link.href).toBe(CODE.link);
    expect(link.target).toBe("_blank");
    expect(screen.getByText(/^Works until \d\d:\d\d\.$/)).toBeTruthy();
    expect(screen.getByText("Waiting for you to approve it in Identity Center…")).toBeTruthy();
    await expectAccessible(document.body, "KiroSignIn code");

    rerender(<SignInSteps view={{ id: "f1", state: "profiles", profiles: [PROFILE] }} profileArn={null} onProfile={() => {}} />);
    expect(screen.getByText("Kiro profile: Stand-in seat (eu-central-1)")).toBeTruthy();

    const second = { arn: "arn:aws:codewhisperer:us-east-1:000000000000:profile/OTHER", name: "Other seat", region: "us-east-1" };
    rerender(<SignInSteps view={{ id: "f1", state: "profiles", profiles: [PROFILE, second] }} profileArn={null} onProfile={() => {}} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Kiro profile" }));
    });
    expect(await screen.findByRole("option", { name: "Other seat · us-east-1" })).toBeTruthy();
    await expectAccessible(document.body, `KiroSignIn profiles ${width}`);
  });

  it.each(ENDINGS)("words its ending %s in the error line", (ending) => {
    render(<SignInSteps view={{ id: "f1", state: "ended", ending }} profileArn={null} onProfile={() => {}} />);
    expect(screen.getByText(SIGN_IN_ENDED[ending]).className).toContain("text-destructive");
  });

  it("runs Add account › Kiro › Sign in from Credential to Add, with no Holder picker, Region or key", async () => {
    const { mutate } = await import("@/lib/client-data");
    const saved = vi.fn();
    flow.reads = [CODE, CODE, { id: "f1", state: "profiles", profiles: [PROFILE] }];
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={saved} />);
    fireEvent.click(screen.getByRole("radio", { name: "Kiro" }));
    fireEvent.click(screen.getByRole("radio", { name: "Sign in" }));
    expect(screen.getByRole("textbox", { name: "Start URL" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Identity Center region" })).toBeTruthy();
    expect(screen.getByText(SIGN_IN_HOLDER_LINE)).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Region" })).toBeNull();
    expect(screen.queryByPlaceholderText("API key")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Holder" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Check" })).toBeNull();
    await expectAccessible(document.body, `AccountDialog kiro sign-in ${width}`);

    fireEvent.change(screen.getByPlaceholderText("Name, e.g. Acme"), { target: { value: "Dev Squad seat" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Start URL" }), { target: { value: "https://fixture.awsapps.com/start" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Identity Center region" }), { target: { value: "eu-west-2" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    });
    expect(vi.mocked(mutate).mock.calls.at(-1)).toEqual(["/api/accounts/sign-in", expect.objectContaining({ body: { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2" } })]);
    expect(screen.getByText("Asking Identity Center for a code…")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(screen.getByText("WDHK-QPTR")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_300);
    });
    expect(screen.getByText("Kiro profile: Stand-in seat (eu-central-1)")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
    });
    expect(vi.mocked(mutate).mock.calls.at(-1)).toEqual([
      "/api/accounts/sign-in/f1",
      expect.objectContaining({ body: expect.objectContaining({ profileArn: PROFILE.arn, name: "Dev Squad seat", providerSettings: { creditPrice: "0.04" } }) }),
    ]);
    expect(saved).toHaveBeenCalled();
  });

  it("offers Start again once a sign-in ended", async () => {
    flow.reads = [{ id: "f1", state: "ended", ending: "denied" }];
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Kiro" }));
    fireEvent.click(screen.getByRole("radio", { name: "Sign in" }));
    fireEvent.change(screen.getByPlaceholderText("Name, e.g. Acme"), { target: { value: "Seat" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Start URL" }), { target: { value: "https://denied.awsapps.com/start" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Identity Center region" }), { target: { value: "eu-west-2" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(screen.getByText(SIGN_IN_ENDED.denied)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start again" })).toBeTruthy();
    await expectAccessible(document.body, `AccountDialog kiro sign-in ended ${width}`);
  });

  it("signs in again to an account under its own title, and saves on the profile", async () => {
    const { mutate } = await import("@/lib/client-data");
    flow.reads = [{ id: "f1", state: "profiles", profiles: [PROFILE] }];
    const saved = vi.fn();
    render(<SignInAgainDialog account={signInAccount()} onClose={() => {}} onSaved={saved} />);
    expect(screen.getByRole("dialog", { name: "Sign in again to Dev Squad seat" })).toBeTruthy();
    // The start answers first, then the flow is read back.
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(vi.mocked(mutate).mock.calls.some(([url, init]) => url === "/api/accounts/sign-in" && (init as { body: unknown }).body && JSON.stringify((init as { body: unknown }).body) === '{"accountId":"acc-k"}')).toBe(true);
    expect(screen.getByText("Kiro profile: Stand-in seat (eu-central-1)")).toBeTruthy();
    await expectAccessible(document.body, `SignInAgainDialog ${width}`);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(vi.mocked(mutate).mock.calls.at(-1)).toEqual(["/api/accounts/sign-in/f1", expect.objectContaining({ body: { profileArn: PROFILE.arn } })]);
    expect(saved).toHaveBeenCalled();
  });
});

/*
 * A press's failure and the read-back's read apart (AFK-11246): Start or Save
 * refused reads inside the dialog as role="alert", never the browser's
 * alert(); a flow afk no longer holds, which only the read-back finds, reads
 * muted as role="status", since nothing the person pressed failed.
 */
describe("a sign-in's failure lines (AFK-11246)", () => {
  /** Add account › Kiro › Sign in, filled and pressed. */
  async function signInOnAdd() {
    render(<AccountDialog mode={{ kind: "add" }} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole("radio", { name: "Kiro" }));
    fireEvent.click(screen.getByRole("radio", { name: "Sign in" }));
    fireEvent.change(screen.getByPlaceholderText("Name, e.g. Acme"), { target: { value: "Seat" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Start URL" }), { target: { value: "https://fixture.awsapps.com/start" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Identity Center region" }), { target: { value: "eu-west-2" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    });
  }

  it("reads Sign in again's refused start inside its dialog as an alert, with Start again", async () => {
    const { mutate } = await import("@/lib/client-data");
    vi.mocked(mutate).mockResolvedValueOnce(UNREACHED);
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<SignInAgainDialog account={signInAccount()} onClose={() => {}} onSaved={() => {}} />);
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      inDialog: screen.getByRole("dialog").contains(line),
      status: screen.queryByRole("status"),
      again: !!screen.queryByRole("button", { name: "Start again" }),
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "afk couldn't be reached.", inDialog: true, status: null, again: true, alerted: 0 });
    alerted.mockRestore();
  });

  it("reads Add account's refused Sign in inside the dialog as an alert", async () => {
    const { mutate } = await import("@/lib/client-data");
    vi.mocked(mutate).mockResolvedValueOnce(UNREACHED);
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    await signInOnAdd();
    const line = await screen.findByRole("alert");
    expect({ words: line.textContent, inDialog: screen.getByRole("dialog").contains(line), alerted: alerted.mock.calls.length }).toEqual({
      words: "afk couldn't be reached.",
      inDialog: true,
      alerted: 0,
    });
    alerted.mockRestore();
  });

  it("reads a flow afk no longer holds, found by the read-back, as a muted status, never an alert", async () => {
    flow.gone = true;
    render(<SignInAgainDialog account={signInAccount()} onClose={() => {}} onSaved={() => {}} />);
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    const line = await screen.findByRole("status");
    expect({
      words: line.textContent,
      muted: line.className.includes("text-muted-foreground"),
      inDialog: screen.getByRole("dialog").contains(line),
      alert: screen.queryByRole("alert"),
      again: !!screen.queryByRole("button", { name: "Start again" }),
    }).toEqual({ words: GONE, muted: true, inDialog: true, alert: null, again: true });
  });

  it("reads it on Add account › Kiro › Sign in the same way", async () => {
    flow.gone = true;
    await signInOnAdd();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    const line = await screen.findByText(GONE);
    expect({ role: line.getAttribute("role"), alert: screen.queryByRole("alert") }).toEqual({ role: "status", alert: null });
  });
});

function signInAccount(over: Partial<AccountWithClients> = {}): AccountWithClients {
  return {
    id: "acc-k",
    name: "Dev Squad seat",
    provider: "kiro",
    tokenPath: "/tmp/fixture-token",
    providerSettings: { region: "eu-central-1", signIn: { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by: "person-1", at: "2026-11-18T00:00:00.000Z" } },
    modelMap: {},
    isDefault: false,
    tokenRefusedAt: null,
    holder: { id: "person-1", name: "Example Admin" },
    budgets: NO_BUDGETS,
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: "2026-11-18T00:00:00.000Z",
    clients: [],
    products: [],
    inheriting: [],
    ...over,
  } as AccountWithClients;
}
