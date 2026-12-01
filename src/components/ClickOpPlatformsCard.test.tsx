// @vitest-environment jsdom
//
// AFK-11817: the Click-op platforms card on a product's and a client's
// Settings, as rows C1 to C9 of AFK-11782's plan word it.

import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClickOpPlatformsView, PlatformRowView } from "@/lib/domain/click-op-platforms";
import { momentDayWords } from "@/lib/moment-words";
import { expectAccessible } from "./test-a11y";

const boxOffice: PlatformRowView = {
  name: "Fixture box office",
  why: "Publishing a night on the fixture box office, which only its own pages do",
  hosts: [
    { host: "box.fixture.test", kind: "own" },
    { host: "login.fixture-id.test", kind: "sign_in" },
    { host: "challenges.cloudflare.com", kind: "challenge" },
    { host: "www.google.com", kind: "challenge", inspect: { methods: ["GET", "POST"], paths: ["/recaptcha/"] } },
    { host: "fonts.fixture-cdn.test", kind: "asset" },
  ],
  account: "https://box.fixture.test/account",
  signOut: "https://box.fixture.test/sign-out",
  proposedBy: "FIX-1",
  approverId: "p-acme",
  approvedBy: "Acme",
  approvedAt: "2026-11-29T12:00:00.000Z",
};

const builtIns = [
  "GitHub: github.com · github.githubassets.com · avatars.githubusercontent.com",
  "Vercel: vercel.com · assets.vercel.com",
  "AWS: the hosts of your access portal and its region, which each click op names · not offered in afk's browser until afk reads its account",
  "Azure: portal.azure.com · login.microsoftonline.com · not offered in afk's browser until afk reads its account",
];

const answers: Record<string, ClickOpPlatformsView | null> = {};
// Why a read failed, by url, as useDetail reports it.
const failures: Record<string, string> = {};
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => ({ data: answers[url] ?? null, failure: failures[url] ?? null, missing: false, refresh: () => {}, setData: () => {} }),
}));
vi.mock("./RefPrefixProvider", () => ({ useRefPrefixes: () => ["FIX"] }));
vi.mock("./RefPreview", () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

const { ProductClickOpPlatformsCard, ClientClickOpPlatformsCard } = await import("./ClickOpPlatformsCard");

const PRODUCT = "/api/click-ops/products/p1/platforms";
const CLIENT = "/api/click-ops/clients/c1/platforms";

afterEach(() => {
  cleanup();
  for (const k of Object.keys(answers)) delete answers[k];
  for (const k of Object.keys(failures)) delete failures[k];
});

const product = () =>
  render(<ProductClickOpPlatformsCard product={{ id: "p1", name: "Acme" }} clientName="Fixture" clientHref="/c/fixture/settings#click-op-platforms" />);
const client = () => render(<ClientClickOpPlatformsCard client={{ id: "c1", name: "Fixture" }} />);

describe("the Click-op platforms card on a product's Settings", () => {
  it("keeps its head while the read is out, and says so where it failed (C3)", () => {
    failures[PRODUCT] = "afk didn't answer";
    product();
    const section = document.getElementById("click-op-platforms")!;
    expect(within(section).getByRole("heading").textContent).toBe("Click-op platforms");
    expect(within(section).getByRole("status").textContent).toMatch(/^Click-op platforms couldn.t be read/);
  });

  it("reads None declared, its client's fold with the link up, and afk's own folded (C1, C2, C4, C6, C7)", async () => {
    answers[PRODUCT] = { own: [], client: { name: "Fixture", platforms: [boxOffice] }, builtIns, off: null };
    const { container } = product();
    const section = document.getElementById("click-op-platforms")!;
    expect(section.dataset.section).toBe("Click-op platforms");
    expect(within(section).getByRole("heading").textContent).toBe("Click-op platforms");
    expect(section.textContent).toContain(
      "Where a click op may act for Acme: afk’s own platforms, Fixture’s and Acme’s. A session proposes a platform with the hosts its pages need and the page afk reads the signed-in account from, and the Security lead judges it against the Security standard. Nobody adds one here.",
    );
    expect(within(section).getByText("None declared.")).toBeTruthy();
    const link = within(section).getByRole("link", { name: "Fixture’s Settings" });
    expect(link.getAttribute("href")).toBe("/c/fixture/settings#click-op-platforms");
    // The client's fold is closed by default, and opens to its rows.
    const fold = within(section).getByRole("button", { name: "From Fixture · 1" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(within(section).queryByText("Fixture box office")).toBeNull();
    fireEvent.click(fold);
    expect(within(section).getByText("Fixture box office")).toBeTruthy();
    // afk's own fold, closed, with a line each.
    const details = section.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("afk’s own · 4 platforms");
    expect([...details.querySelectorAll("p")].map((p) => p.textContent)).toEqual(builtIns);
    await expectAccessible(container, "ClickOpPlatformsCard product");
  });

  it("counts only its own declarations, and draws each as row C5", async () => {
    answers[PRODUCT] = { own: [boxOffice], client: { name: "Fixture", platforms: [] }, builtIns, off: null };
    const { container } = product();
    const section = document.getElementById("click-op-platforms")!;
    expect(within(section).getByRole("heading").textContent).toBe("Click-op platforms · 1");
    expect(within(section).queryByText("None declared.")).toBeNull();
    // With none from the client, its count and no fold.
    expect(within(section).getByText("From Fixture · 0")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: /From Fixture/ })).toBeNull();
    const terms = [...section.querySelectorAll("dt")].map((d) => [d.textContent, d.nextElementSibling?.textContent]);
    expect(terms).toEqual([
      ["Own sites", "box.fixture.test"],
      ["Signs in through", "login.fixture-id.test"],
      ["Bot checks", "challenges.cloudflare.com, www.google.com (only /recaptcha/)"],
      ["Fonts and assets", "fonts.fixture-cdn.test"],
      ["Account from", "https://box.fixture.test/account"],
      ["Signs out at", "https://box.fixture.test/sign-out"],
    ]);
    expect(section.textContent).toContain(boxOffice.why);
    // The day in afk's day form, in the reader's zone.
    expect(section.textContent).toContain(`Proposed by FIX-1 · approved by Acme’s Security lead on ${momentDayWords(boxOffice.approvedAt)}`);
    await expectAccessible(container, "ClickOpPlatformsCard row");
  });

  it("leaves out the approver and the proposing session of a row the read cut (AFK-12454)", () => {
    answers[PRODUCT] = { own: [], client: { name: "Fixture", platforms: [{ ...boxOffice, proposedBy: null, approverId: null, approvedBy: null }] }, builtIns, off: null };
    product();
    const section = document.getElementById("click-op-platforms")!;
    fireEvent.click(within(section).getByRole("button", { name: "From Fixture · 1" }));
    expect(section.textContent).toContain(`Approved by the Security lead of a product you can’t see on ${momentDayWords(boxOffice.approvedAt)}`);
    expect(section.textContent).not.toContain("Proposed by");
    expect(within(section).getByText("Own sites").nextElementSibling!.textContent).toBe("box.fixture.test");
  });

  it("says why a click op acts nowhere while Click ops or declared platforms are off (C8)", () => {
    const off = "Declared platforms are off on this AFK, so a click op acts only on afk's own: an Admin at All clients turns them on in Settings.";
    answers[PRODUCT] = { own: [], client: { name: "Fixture", platforms: [] }, builtIns, off };
    product();
    const paras = [...document.getElementById("click-op-platforms")!.querySelectorAll(":scope > div > p")].map((p) => p.textContent);
    // Under the lede, above the rows.
    expect(paras[1]).toBe(off);
    expect(paras[2]).toBe("None declared.");
  });
});

describe("the Click-op platforms card on a client's Settings", () => {
  it("reads as rows C1 to C9 for a client: its own rows, no fold of a client, afk's own", async () => {
    answers[CLIENT] = { own: [boxOffice], client: null, builtIns: [...builtIns, "Stand-in: this copy's own pages under /stand-in/, on a copy alone"], off: null };
    const { container } = client();
    const section = document.getElementById("click-op-platforms")!;
    expect(within(section).getByRole("heading").textContent).toBe("Click-op platforms · 1");
    expect(section.textContent).toContain(
      "Where a click op may act for every product of Fixture, beside afk’s own platforms. A session on any of Fixture’s products proposes one, that product’s Security lead judges it against its Security standard, and the other products’ Security leads are told. Nobody adds one here.",
    );
    expect(within(section).getByText("Fixture box office")).toBeTruthy();
    expect(within(section).queryByRole("link", { name: /Settings/ })).toBeNull();
    expect(section.querySelector("summary")!.textContent).toBe("afk’s own · 5 platforms");
    await expectAccessible(container, "ClickOpPlatformsCard client");
  });
});
