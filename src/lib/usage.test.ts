import { describe, expect, it } from "vitest";
import { actionName, routePattern, scrubLabel } from "./usage";

describe("routePattern (AFK-660)", () => {
  it("names a page by its pattern, never its id or ref", () => {
    expect(routePattern("/products/0f7caff5-e3f1-4145-a964-3b039f3be4e8")).toBe("/products/[id]");
    expect(routePattern("/todos/AFK-12")).toBe("/todos/[ref]");
    expect(routePattern("/clients/personal")).toBe("/clients/[id]");
    expect(routePattern("/")).toBe("/");
    expect(routePattern("/spend")).toBe("/spend");
  });

  it("names a scope's slug as a pattern too, since it is a product's or a client's name (AFK-834)", () => {
    expect(routePattern("/p/acme-shop")).toBe("/p/[slug]");
    expect(routePattern("/c/pure-lounge/docs", "?doc=d1")).toBe("/c/[slug]/docs?doc=*");
    expect(routePattern("/p/afk/todos/AFK-12")).toBe("/p/[slug]/todos/[ref]");
  });

  it("keeps a view param's word and only the key of anything else", () => {
    expect(routePattern("/products/abc", "?tab=todos&todo=AFK-12")).toBe(
      "/products/[id]?tab=todos&todo=*",
    );
    expect(routePattern("/backlog", "q=secret+words&show=iced")).toBe("/backlog?q=*&show=iced");
  });

  it("does not keep a view param's value when it is not a word", () => {
    expect(routePattern("/metrics", "tab=Some%20title")).toBe("/metrics?tab=*");
  });

  it("treats a segment with a digit as an id where it does not know the path", () => {
    expect(routePattern("/explorations/123")).toBe("/explorations/[id]");
  });
});

describe("actionName (AFK-660)", () => {
  it("prefers the control's own name", () => {
    expect(actionName("menu", "Open the product", "Open afk")).toBe("menu: Open the product");
  });

  it("scrubs refs and numbers out of a label", () => {
    expect(scrubLabel("Ice  3")).toBe("Ice #");
    expect(actionName("button", null, "Drag AFK-80")).toBe("button: Drag <ref>");
  });

  it("records a label long enough to be content as the role alone", () => {
    expect(actionName("button", null, "Record which UI surfaces are used: a row per page view")).toBe(
      "button",
    );
    expect(actionName("tab", null, "")).toBe("tab");
  });
});

describe("controlRole (AFK-660)", () => {
  const el = (attrs: Record<string, string>) => ({
    tagName: "BUTTON",
    getAttribute: (n: string) => attrs[n] ?? null,
  });
  it("tells a select, a menu item and a plain button apart", async () => {
    const { controlRole } = await import("./usage");
    expect(controlRole(el({ "data-slot": "select-trigger" }))).toBe("select");
    expect(controlRole(el({ role: "menuitemradio" }))).toBe("menu");
    expect(controlRole(el({}))).toBe("button");
  });
});
