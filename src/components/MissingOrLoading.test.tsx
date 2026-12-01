// @vitest-environment jsdom
//
// The not-found page's promises (AFK-1236): a page header titled as the page
// names itself, whose back goes up to Overview when arrived at cold, over
// "No such <noun>." — and no centred "Back to …" link of its own.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import MissingOrLoading, { NotFoundPage } from "./MissingOrLoading";
import { expectAccessible } from "./test-a11y";

// The header's own parts (the gauge, the terminal, the sidebar toggle) want
// the app's providers; what is under test is what it is handed.
vi.mock("@/lib/client-data", () => ({ useDelayed: () => true }));
vi.mock("./PageHeader", () => ({
  default: ({ title, parent }: { title: string; parent?: { href: string; label: string } }) => (
    <header>
      {parent && <a href={parent.href}>‹ {parent.label}</a>}
      <h1>{title}</h1>
    </header>
  ),
}));

afterEach(cleanup);

describe("MissingOrLoading", () => {
  it("not found, is a page header with its back up to Overview over the line", () => {
    render(<MissingOrLoading missing noun="product" title="Product manager" />);
    expect(screen.getByRole("heading", { name: "Product manager" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "‹ Overview" }).getAttribute("href")).toBe("/");
    expect(screen.getByText("No such product.")).toBeTruthy();
    expect(screen.queryByText(/Back to/)).toBeNull();
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("loading, has no header", () => {
    render(<MissingOrLoading missing={false} noun="client" title="Overview" />);
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByText("No such client.")).toBeNull();
  });

  it("is the 404 page's shape too", () => {
    render(<NotFoundPage title="Not found">This page could not be found.</NotFoundPage>);
    expect(screen.getByRole("heading", { name: "Not found" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "‹ Overview" })).toBeTruthy();
    expect(screen.getByText("This page could not be found.")).toBeTruthy();
  });

  it("reads as accessible to axe, not found and loading (Q8)", async () => {
    render(<MissingOrLoading missing noun="product" title="Product manager" />);
    expect(screen.getByText("No such product.")).toBeTruthy();
    await expectAccessible(document.body, "MissingOrLoading not found");
    cleanup();
    render(<MissingOrLoading missing={false} noun="client" title="Overview" />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    await expectAccessible(document.body, "MissingOrLoading loading");
  });
});
