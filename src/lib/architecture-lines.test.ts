// AFK-14991. One part's lines drawn alone: the part, every part one of its
// lines meets, each inside what holds it, and those lines only, grouped
// around the product where the drawing keeps it, and otherwise around the
// top-level element holding the part.

import { describe, expect, it } from "vitest";
import { readArchitecture, readDiagram } from "./architecture";
import { linesView } from "./architecture-views";
import { largeArchitecture } from "./hub-seed-large-architecture";

const estate = readArchitecture(largeArchitecture());

/** The aliases a source draws, in its order. */
const order = (source: string) => [...source.matchAll(/^\s*(\w+)\((\w+)/gm)].filter((m) => !m[1].startsWith("Update") && m[1] !== "Rel").map((m) => m[2]);
const lines = (source: string) => [...source.matchAll(/^\s*Rel\((\w+), (\w+)/gm)].map((m) => `${m[1]}->${m[2]}`);

/** A shop: a guest and a bank outside it, a web app and its store inside, and a mail service only the bank calls. */
const SHOP = readDiagram(
  "containers",
  [
    "C4Container",
    "  title Shop: what it runs",
    '  Person(guest, "Guest")',
    '  System_Ext(bank, "Bank", "takes payments")',
    '  System_Ext(mail, "Mail", "sends receipts")',
    '  System_Boundary(shop, "Shop") {',
    '    Container(web, "Web app", "Next.js")',
    '    ContainerDb(db, "Orders store", "Postgres")',
    '    Container(admin, "Admin", "Next.js")',
    "  }",
    '  Rel(guest, web, "Orders with")',
    '  Rel(web, db, "Reads and writes")',
    '  Rel(web, bank, "Charges cards through")',
    '  Rel(admin, db, "Reads")',
    '  Rel(bank, mail, "Sends receipts through")',
    '  UpdateElementStyle(admin, $fontColor="red")',
  ].join("\n"),
);

describe("one part's lines", () => {
  it("draw Fixture estate's Order service, the eight parts its lines meet and those lines, grouped around the product", () => {
    const drawn = linesView(estate.diagrams.containers!, "Fixture estate", "orders")!;
    expect(drawn.own).toEqual({ alias: "estate", label: "Fixture estate platform", boundary: true });
    expect(order(drawn.source)).toEqual(["estate", "gateway", "orders", "menus", "pricing", "payouts", "ordersdb", "bus", "called", "couriers", "loyalty"]);
    expect(lines(drawn.source)).toEqual([
      "gateway->orders",
      "orders->ordersdb",
      "orders->pricing",
      "orders->menus",
      "orders->bus",
      "orders->payouts",
      "orders->couriers",
      "orders->loyalty",
    ]);
    expect(drawn.kept).toEqual(new Set(["orders", "estate", "gateway", "ordersdb", "pricing", "menus", "bus", "payouts", "couriers", "loyalty"]));
  });

  it("draw a part's lines both ways, callers above the product and what it calls beneath, and a style line naming a part left out goes", () => {
    const drawn = linesView(SHOP, "Shop", "web")!;
    expect(order(drawn.source)).toEqual(["callers", "guest", "shop", "web", "db", "called", "bank"]);
    expect(lines(drawn.source)).toEqual(["guest->web", "web->db", "web->bank"]);
    expect(drawn.source).toContain("title Shop: what it runs");
    expect(drawn.source).not.toContain("admin");
  });

  it("draw only the part's own lines, never a line between two of the parts it meets", () => {
    const drawn = linesView(SHOP, "Shop", "db")!;
    expect(order(drawn.source)).toEqual(["shop", "web", "db", "admin"]);
    expect(lines(drawn.source)).toEqual(["web->db", "admin->db"]);
    // The style line naming a part still drawn stays.
    expect(drawn.source).toContain('UpdateElementStyle(admin, $fontColor="red")');
  });

  it("group around the part itself where its lines meet none of the product's parts", () => {
    const drawn = linesView(SHOP, "Shop", "mail")!;
    expect(drawn.own).toEqual({ alias: "mail", label: "Mail", boundary: false });
    expect(order(drawn.source)).toEqual(["callers", "bank", "product", "mail"]);
    expect(lines(drawn.source)).toEqual(["bank->mail"]);
  });

  it("draw a Deployment part inside its own nodes and each part it meets inside the place that holds it, grouped around its top-level node", () => {
    const deployment = estate.diagrams.deployment!;
    const drawn = linesView(deployment, "Fixture estate", "bus_s1")!;
    expect(drawn.own).toEqual({ alias: "site_s1", label: "Harbour Street", boundary: true });
    const parentOf = new Map(deployment.elements.map((e) => [e.alias, e.parent]));
    // Every part is drawn inside each node that holds it in the whole view.
    for (const alias of drawn.kept) if (parentOf.get(alias)) expect(drawn.kept.has(parentOf.get(alias)!)).toBe(true);
    // The site's bus sends its work to the cloud's, which is drawn in the cloud's box.
    expect(lines(drawn.source)).toContain("bus_s1->bus_c");
    expect(drawn.kept.has("cloud")).toBe(true);
    expect(lines(drawn.source).every((l) => l.split("->").includes("bus_s1"))).toBe(true);
  });

  it("aren't grouped where the source sets its own layout, nor drawn for a part the view lacks", () => {
    const own = readDiagram("containers", `${SHOP.source}\n  UpdateLayoutConfig($c4ShapeInRow="2")`);
    const drawn = linesView(own, "Shop", "web")!;
    expect(drawn.own).toBeNull();
    expect(order(drawn.source)).toEqual(["guest", "bank", "shop", "web", "db"]);
    expect(linesView(SHOP, "Shop", "nowhere")).toBeNull();
  });
});
