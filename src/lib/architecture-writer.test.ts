// AFK-14988. The one writer of a view's source: the parts outside the
// product in two hidden groups, those that call it above and those it calls
// beneath, the title and style lines kept, and no layout written.

import { describe, expect, it } from "vitest";
import { readArchitecture, readDiagram } from "./architecture";
import { changedParts, compareViews, groupedView, ownAliases, ownPart, pickedView, touchedCount, writeView } from "./architecture-views";

const CONTAINERS = [
  "C4Container",
  "  title Shop: what it runs",
  '  Person(staff, "Staff", "Take orders")',
  '  System_Ext(stripe, "Stripe", "Card payments")',
  '  System_Ext(courier, "Courier", "Carries orders")',
  '  System_Boundary(shop, "Shop") {',
  '    Container(web, "Web app", "Next.js", "The till")',
  '    ContainerDb(db, "Orders store", "Postgres 18", "Orders")',
  "  }",
  '  Rel(staff, web, "Takes orders on")',
  '  Rel(web, db, "Reads and writes")',
  '  Rel(web, stripe, "Charges cards through")',
  '  Rel(courier, web, "Reports drop-offs to")',
  '  Rel(web, courier, "Hands deliveries to")',
  "  UpdateElementStyle(stripe, $fontColor=\"red\")",
  "  UpdateRelStyle(web, stripe, $lineColor=\"red\")",
].join("\n");

const CONTEXT = [
  "C4Context",
  "  title Shop: who uses it",
  '  Person(staff, "Staff", "Take orders")',
  '  System(shop, "Shop", "The till")',
  '  System_Ext(stripe, "Stripe", "Card payments")',
  '  Rel(staff, shop, "Takes orders on")',
  '  Rel(shop, stripe, "Charges cards through")',
].join("\n");

describe("the writer's groups", () => {
  it("draws the callers in a hidden boundary before the product's own and what it calls in one after it, keeping the title, lines and style lines", () => {
    const { source, own } = groupedView(readDiagram("containers", CONTAINERS), "shop");
    expect(own).toEqual({ alias: "shop", label: "Shop", boundary: true });
    // A courier with a line each way calls it as much as it is called, so it sits above.
    expect(source).toBe(
      [
        "C4Container",
        "  title Shop: what it runs",
        '  Boundary(callers, "", "") {',
        '    Person(staff, "Staff", "Take orders")',
        '    System_Ext(courier, "Courier", "Carries orders")',
        "  }",
        '  UpdateElementStyle(callers, $borderColor="transparent")',
        '  System_Boundary(shop, "Shop") {',
        '    Container(web, "Web app", "Next.js", "The till")',
        '    ContainerDb(db, "Orders store", "Postgres 18", "Orders")',
        "  }",
        '  Boundary(called, "", "") {',
        '    System_Ext(stripe, "Stripe", "Card payments")',
        "  }",
        '  UpdateElementStyle(called, $borderColor="transparent")',
        '  Rel(staff, web, "Takes orders on")',
        '  Rel(web, db, "Reads and writes")',
        '  Rel(web, stripe, "Charges cards through")',
        '  Rel(courier, web, "Reports drop-offs to")',
        '  Rel(web, courier, "Hands deliveries to")',
        "  UpdateElementStyle(stripe, $fontColor=\"red\")",
        "  UpdateRelStyle(web, stripe, $lineColor=\"red\")",
      ].join("\n"),
    );
    expect(source).not.toContain("UpdateLayoutConfig");
  });

  it("puts a part with no line to the product above, and one only called beneath", () => {
    const loose = CONTAINERS.replace('  Rel(courier, web, "Reports drop-offs to")\n', "").replace(
      '  System_Ext(courier, "Courier", "Carries orders")',
      '  System_Ext(courier, "Courier", "Carries orders")\n  System_Ext(maps, "Maps", "Map tiles")',
    );
    const source = writeView(readDiagram("containers", loose), { alias: "shop", label: "Shop", boundary: true });
    const callers = source.slice(source.indexOf("Boundary(callers"), source.indexOf("System_Boundary"));
    const called = source.slice(source.indexOf("Boundary(called"));
    expect(callers).toContain("maps");
    expect(callers).not.toContain("courier");
    expect(called).toContain("System_Ext(courier");
  });

  it("draws Context's product as one part in a hidden boundary of its own between the groups", () => {
    const { source, own } = groupedView(readDiagram("context", CONTEXT), "Shop");
    expect(own).toEqual({ alias: "shop", label: "Shop", boundary: false });
    expect(source.split("\n").filter((l) => /Boundary|System|Person/.test(l))).toEqual([
      '  Boundary(callers, "", "") {',
      '    Person(staff, "Staff", "Take orders")',
      '  Boundary(product, "", "") {',
      '    System(shop, "Shop", "The till")',
      '  Boundary(called, "", "") {',
      '    System_Ext(stripe, "Stripe", "Card payments")',
    ]);
    expect(source).toContain('UpdateElementStyle(product, $borderColor="transparent")');
  });

  it("draws no group where no part falls in it", () => {
    const alone = CONTEXT.replace('  Person(staff, "Staff", "Take orders")\n', "").replace('  Rel(staff, shop, "Takes orders on")\n', "");
    const { source } = groupedView(readDiagram("context", alone), "Shop");
    expect(source).not.toContain("callers");
    expect(source.split("\n").filter((l) => l.includes("Boundary("))).toEqual(['  Boundary(product, "", "") {', '  Boundary(called, "", "") {']);
  });

  it("takes the product's boundary over a part of the same name", () => {
    const both = CONTAINERS.replace('  Person(staff, "Staff", "Take orders")', '  System(old, "Shop", "The old till")\n  Person(staff, "Staff", "Take orders")');
    expect(ownPart(readDiagram("containers", both), "Shop")).toEqual({ alias: "shop", label: "Shop", boundary: true });
  });

  it("names each group with an alias no part of the drawing has", () => {
    const taken = CONTEXT.replace('  Person(staff, "Staff", "Take orders")', '  Person(callers, "Staff", "Take orders")').replace("Rel(staff,", "Rel(callers,");
    const { source } = groupedView(readDiagram("context", taken), "Shop");
    expect(source).toContain('  Boundary(callers_, "", "") {\n    Person(callers, "Staff", "Take orders")\n  }\n  UpdateElementStyle(callers_, $borderColor="transparent")');
  });

  it("moves an outside boundary whole, with everything inside it", () => {
    const other = CONTAINERS.replace(
      '  System_Ext(courier, "Courier", "Carries orders")',
      '  System_Boundary(bank, "Bank") {\n    Container(ledger, "Ledger", "Go", "Accounts")\n  }\n  System_Ext(courier, "Courier", "Carries orders")',
    ).replace('  Rel(web, db, "Reads and writes")', '  Rel(web, db, "Reads and writes")\n  Rel(web, ledger, "Posts to")');
    const source = writeView(readDiagram("containers", other), { alias: "shop", label: "Shop", boundary: true });
    expect(source.slice(source.indexOf("Boundary(called"))).toContain('    System_Boundary(bank, "Bank") {\n      Container(ledger, "Ledger", "Go", "Accounts")\n    }');
  });
});

/** Containers with a second boundary beside the shop's, so neither is the only one. */
const TWO_BOUNDARIES = CONTAINERS.replace(
  '  System_Ext(courier, "Courier", "Carries orders")',
  '  System_Boundary(bank, "Bank") {\n    Container(ledger, "Ledger", "Go", "Accounts")\n  }\n  System_Ext(courier, "Courier", "Carries orders")',
);

describe("the product's own part where the system is labelled differently from the product (AFK-15034)", () => {
  it("takes Containers' only top-level System_Boundary, grouping the view around it and opening on it", () => {
    const diagram = readDiagram("containers", CONTAINERS);
    expect(ownPart(diagram, "Till")).toEqual({ alias: "shop", label: "Shop", boundary: true });
    expect(groupedView(diagram, "Till")).toEqual(groupedView(diagram, "Shop"));
    // A boundary is never outlined as a System is, on main or here.
    expect(ownAliases(diagram, "Till")).toEqual([]);
  });

  it("takes Context's only top-level System, however many System_Ext beside it, and outlines it", () => {
    const more = CONTEXT.replace('  System_Ext(stripe, "Stripe", "Card payments")', '  System_Ext(stripe, "Stripe", "Card payments")\n  System_Ext(courier, "Courier", "Carries orders")');
    const diagram = readDiagram("context", more);
    expect(ownPart(diagram, "Till")).toEqual({ alias: "shop", label: "Shop", boundary: false });
    expect(ownAliases(diagram, "Till")).toEqual(["shop"]);
    expect(groupedView(diagram, "Till")).toEqual(groupedView(diagram, "Shop"));
  });

  it("takes none where two boundaries or two systems are named for something else", () => {
    const twoSystems = CONTEXT.replace('  System(shop, "Shop", "The till")', '  System(shop, "Shop", "The till")\n  System(bank, "Bank", "Accounts")');
    for (const [view, source] of [
      ["containers", TWO_BOUNDARIES],
      ["context", twoSystems],
    ] as const) {
      const diagram = readDiagram(view, source);
      expect(ownPart(diagram, "Till")).toBeNull();
      expect(ownAliases(diagram, "Till")).toEqual([]);
      expect(groupedView(diagram, "Till")).toEqual({ source, own: null });
    }
  });

  it("counts only the top level, so a System inside another boundary leaves the top one the only one", () => {
    const inner = CONTEXT.replace('  System(shop, "Shop", "The till")', '  System(shop, "Shop", "The till")\n  Enterprise_Boundary(co, "Co") {\n    System(bank, "Bank", "Accounts")\n  }');
    expect(ownPart(readDiagram("context", inner), "Till")).toEqual({ alias: "shop", label: "Shop", boundary: false });
  });

  it("takes none where a part deeper down is named for the product, as on main", () => {
    // Main finds no own part here, since the named System isn't at the top level, but outlines it.
    const nested = CONTEXT.replace('  System(shop, "Shop", "The till")', '  Enterprise_Boundary(co, "Co") {\n    System(shop, "Shop", "The till")\n  }\n  System(bank, "Bank", "Accounts")');
    const diagram = readDiagram("context", nested);
    expect(ownPart(diagram, "Shop")).toBeNull();
    expect(groupedView(diagram, "Shop")).toEqual({ source: nested, own: null });
    expect(ownAliases(diagram, "Shop")).toEqual(["shop"]);
  });

  it("draws a pick inside the boundary it takes", () => {
    const { source, own } = pickedView(readDiagram("containers", CONTAINERS), "Till", new Set(["web", "stripe"]));
    expect(own).toEqual({ alias: "shop", label: "Shop", boundary: true });
    expect(source).toContain('  System_Boundary(shop, "Shop") {\n    Container(web, "Web app", "Next.js", "The till")\n  }');
    expect(source).toContain('Boundary(called, "", "")');
  });
});

describe("what the writer leaves as it is", () => {
  it("groups no view that sets its own layout, has no part named for the product, or is a Deployment", () => {
    const layout = `${CONTAINERS}\n  UpdateLayoutConfig($c4ShapeInRow="2")`;
    // A Deployment groups nothing, even where it draws the product as a part, since a place groups itself.
    const deployment = 'C4Deployment\n  System(shop, "Shop")\n  Deployment_Node(cloud, "Shop", "Kubernetes") {\n    Container(web_d, "Web app")\n  }';
    for (const [view, source, name] of [
      ["containers", layout, "Shop"],
      ["containers", TWO_BOUNDARIES, "Another"],
      ["containers", CONTAINERS, undefined],
      ["deployment", deployment, "Shop"],
    ] as const) {
      const diagram = readDiagram(view, source);
      expect(ownPart(diagram, name)).toBeNull();
      expect(groupedView(diagram, name)).toEqual({ source, own: null });
    }
  });

  it("finds only a product at the drawing's top level", () => {
    const nested = CONTEXT.replace('  System(shop, "Shop", "The till")', '  Enterprise_Boundary(co, "Co") {\n    System(shop, "Shop", "The till")\n  }');
    expect(ownPart(readDiagram("context", nested), "Shop")).toBeNull();
  });
});

describe("what the writer draws of a pick", () => {
  it("leaves out a part, its lines and its style lines, and a boundary left holding nothing, keeping the title", () => {
    const diagram = readDiagram("containers", CONTAINERS);
    const source = writeView(diagram, null, { parts: new Set(["web", "staff"]) });
    expect(source).toBe(
      [
        "C4Container",
        "  title Shop: what it runs",
        '  Person(staff, "Staff", "Take orders")',
        '  System_Boundary(shop, "Shop") {',
        '    Container(web, "Web app", "Next.js", "The till")',
        "  }",
        '  Rel(staff, web, "Takes orders on")',
      ].join("\n"),
    );
    const none = writeView(diagram, null, { parts: new Set(["staff", "stripe"]) });
    expect(none.split("\n").filter((l) => /Boundary|Container\(|ContainerDb|\}/.test(l))).toEqual([]);
    expect(none).toContain("UpdateElementStyle(stripe");
  });

  it("draws only the picked lines, and groups what it keeps", () => {
    const diagram = readDiagram("containers", CONTAINERS);
    const source = writeView(diagram, { alias: "shop", label: "Shop", boundary: true }, { rels: new Set(["web->stripe"]) });
    expect(source.match(/Rel\(/g)).toHaveLength(1);
    expect(source).toContain("UpdateRelStyle(web, stripe");
    // Staff and the courier have no line drawn now, so they sit above with the callers; Stripe stays beneath.
    expect(source.slice(source.indexOf("Boundary(called"))).toContain("stripe");
    expect(source.slice(0, source.indexOf("System_Boundary"))).toContain("courier");
  });
});

describe("what a change touches (AFK-14992)", () => {
  const doc = (source: string) => readArchitecture(["## Containers", "```mermaid", source, "```"].join("\n"));
  const ADDED = CONTAINERS.replace('  Rel(web, stripe, "Charges cards through")', '  Rel(web, stripe, "Charges cards through")\n  Container(stock, "Stock service", "Node", "Stock")\n  Rel(web, stock, "Asks for stock")');

  it("is what it adds, changes and removes, and both ends of each line it adds, changes or removes", () => {
    const after = ADDED.replace('"Reads and writes"', '"Writes"').replace('  Rel(courier, web, "Reports drop-offs to")\n', "");
    const [change] = compareViews(doc(CONTAINERS), doc(after));
    expect([...changedParts(change)].sort()).toEqual(["courier", "db", "stock", "web"]);
    // Every one is a part; the shop's boundary, which holds two of them, isn't counted.
    expect(touchedCount(change, changedParts(change))).toBe(4);
    expect(touchedCount(change, new Set(["shop", "web"]))).toBe(1);
  });

  it("draws the picked parts and every line between them, grouped around the product it keeps", () => {
    const diagram = readDiagram("containers", ADDED);
    const { source, own, kept } = pickedView(diagram, "Shop", new Set(["web", "stock", "stripe"]));
    expect(own).toEqual({ alias: "shop", label: "Shop", boundary: true });
    expect([...kept].sort()).toEqual(["shop", "stock", "stripe", "web"]);
    // The unchanged line from the web app to Stripe is between two picked parts, so it draws too.
    expect(source.match(/Rel\(\w+, \w+/g)).toEqual(["Rel(web, stripe", "Rel(web, stock"]);
    expect(source).toContain('Boundary(called, "", "")');
    expect(source).not.toMatch(/staff|courier|\bdb\b/);
  });

  it("draws a pick that leaves out the product's own part ungrouped", () => {
    const { source, own } = pickedView(readDiagram("context", CONTEXT), "Shop", new Set(["stripe"]));
    expect(own).toBeNull();
    expect(source).toBe(["C4Context", "  title Shop: who uses it", '  System_Ext(stripe, "Stripe", "Card payments")'].join("\n"));
  });
});
