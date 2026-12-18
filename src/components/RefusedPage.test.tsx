// @vitest-environment jsdom
//
// AFK-5740: a page the person's role doesn't reach, drawn inside afk.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

vi.mock("./PageHeader", () => ({
  default: ({ title, parent }: { title: string; parent?: { href: string; label: string } }) => (
    <header>
      {parent && <a href={parent.href}>‹ {parent.label}</a>}
      <h1>{title}</h1>
    </header>
  ),
}));

const { default: RefusedPage, GuestRefusedPage } = await import("./RefusedPage");

afterEach(cleanup);

describe("the refused page (AFK-5740)", () => {
  it("draws the header, the line and the pages the person reaches, each a link", async () => {
    render(
      <RefusedPage
        title="Settings"
        line="Settings is for a Member or an Admin of Fixture, and you're a Viewer there."
        lead="At Fixture you can open:"
        links={[
          { href: "/p/fixture", label: "Overview" },
          { href: "/p/fixture/inbox", label: "Inbox" },
        ]}
      />,
    );
    expect(screen.getByRole("heading", { name: "Settings" })).toBeTruthy();
    screen.getByText("Settings is for a Member or an Admin of Fixture, and you're a Viewer there.");
    const list = screen.getByRole("list");
    expect(within(list).getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Overview", "/p/fixture"],
      ["Inbox", "/p/fixture/inbox"],
    ]);
    await expectAccessible(document.body, "RefusedPage");
  });

  it("lists nothing for someone with no role where the page is", async () => {
    render(<RefusedPage title="Session" line="You hold no role where this page is." lead={null} links={[]} />);
    screen.getByText("You hold no role where this page is.");
    expect(screen.queryByRole("list")).toBeNull();
    await expectAccessible(document.body, "RefusedPage");
  });
});

// AFK-14304: a Guest's form, titled from the address, leading back to their Inbox and naming no person.
describe("a Guest's refused page (AFK-14304)", () => {
  it("says the page is outside their seat, leads to their Inbox, and names an Admin of the client by no name", async () => {
    render(
      <GuestRefusedPage
        title="ACME-145"
        line="ACME-145 is outside what your Guest seat reaches."
        seat="At Acme Ltd you see what is addressed to you: the teams you hold, the asks assigned to you and the questions that name you. Your Inbox holds them."
        more="To reach more of Acme Ltd, ask an Admin of Acme Ltd."
        inbox="/c/acme-ltd/inbox"
      />,
    );
    expect(screen.getByRole("heading", { name: "ACME-145" })).toBeTruthy();
    screen.getByText("ACME-145 is outside what your Guest seat reaches.");
    expect(screen.getByText("Go to your Inbox").closest("a")?.getAttribute("href")).toBe("/c/acme-ltd/inbox");
    screen.getByText("To reach more of Acme Ltd, ask an Admin of Acme Ltd.");
    await expectAccessible(document.body, "RefusedPage guest");
  });
});
