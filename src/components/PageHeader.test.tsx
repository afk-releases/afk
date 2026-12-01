// @vitest-environment jsdom
//
// Q8. Every page's top bar reads as accessible to axe with each of its slots
// filled: the sidebar toggle, the back up to a parent, a lead, the title,
// meta, actions, controls and the terminal.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import PageHeader from "./PageHeader";
import { expectAccessible } from "./test-a11y";

vi.mock("next/navigation", () => ({ usePathname: () => "/p/fixture/activity", useSearchParams: () => new URLSearchParams() }));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "all" } }) }));
// The gauge has a test of its own.
vi.mock("./LimitGauge", () => ({ default: () => null }));

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PageHeader", () => {
  it("reads as accessible to axe with every slot filled (Q8)", async () => {
    render(
      <SidebarProvider>
        <PageHeader
          parent={{ href: "/p/fixture", label: "Fixture" }}
          lead={<span className="font-mono text-xs">FIX-12</span>}
          title="Canonical links on paged lists"
          meta={<span className="text-xs text-muted-foreground">3 open</span>}
          actions={<Button size="sm">Run</Button>}
          controls={<Button size="sm" variant="outline">New todo…</Button>}
          tab="FIX-12"
        />
      </SidebarProvider>,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Canonical links on paged lists" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Fixture" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Terminal" })).toBeTruthy();
    await expectAccessible(document.body, "PageHeader");
  });

  async function cssOf(classes: string[]): Promise<string> {
    const { compile } = await import("tailwindcss");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const theme = fs.readFileSync(path.join(process.cwd(), "node_modules/tailwindcss/index.css"), "utf8");
    return (await compile(theme.replace(/@import[^;]*;/g, ""), {})).build(classes);
  }

  // jsdom draws no layout, so this holds the classes the order rests on; the
  // widths were measured in a browser (AFK-9279's closing body).
  it("puts a lead in a clipped box with the title below `lg`, the title placed first, and drops the box at `lg` (AFK-9279)", async () => {
    render(
      <SidebarProvider>
        <PageHeader parent={{ href: "/sessions", label: "Sessions" }} lead={<span>AFK-10000</span>} title="A session" />
      </SidebarProvider>,
    );
    const heading = screen.getByRole("heading", { level: 1, name: "A session" });
    const box = heading.parentElement!;
    // The reading order stays back, lead, title.
    expect(box.firstElementChild!.textContent).toBe("AFK-10000");
    expect(box.lastElementChild).toBe(heading);
    for (const c of ["flex-row-reverse", "flex-wrap", "justify-end", "overflow-hidden", "has-[:focus-visible]:overflow-visible", "h-12", "py-2.5", "-my-2.5", "gap-y-10", "max-lg:min-w-22", "lg:contents"]) expect(box.classList).toContain(c);
    for (const c of ["max-lg:order-first", "max-lg:grow", "max-lg:basis-20", "max-lg:min-w-20", "max-lg:max-w-[60cqw]"]) expect(heading.classList).toContain(c);
    // The cap is of the header, which is the container `cqw` reads.
    expect(heading.closest("header")!.classList).toContain("@container/header");
    const css = await cssOf([...box.classList, ...heading.classList, "@container/header"]);
    expect(css).toMatch(/@media \(width >= 64rem\) \{[\s\S]*display: contents;/);
    expect(css).toMatch(/@media \(width < 64rem\) \{[\s\S]*order: -9999;/);
    expect(css).toMatch(/max-width: 60cqw;/);
    expect(css).toMatch(/container-type: inline-size;[\s\S]*container-name: header;|container: header \/ inline-size;/);
  });

  it("draws the title alone, with no box, where there is no lead", () => {
    render(
      <SidebarProvider>
        <PageHeader title="Fixture" />
      </SidebarProvider>,
    );
    const heading = screen.getByRole("heading", { level: 1, name: "Fixture" });
    expect(heading.parentElement!.tagName).toBe("HEADER");
    expect(heading.classList).not.toContain("max-lg:order-first");
  });

  it("names the sidebar's toggle for what a press does, in afk's voice (AFK-1991)", () => {
    render(
      <SidebarProvider>
        <PageHeader title="Fixture" />
      </SidebarProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Hide the sidebar" }));
    expect(screen.getByRole("button", { name: "Show the sidebar" })).toBeTruthy();
  });
});
