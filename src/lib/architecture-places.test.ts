// AFK-14990. A Deployment view's places and one place's drawing: each
// top-level node a place, a wrapper around most of the view giving its
// nodes, and one place drawn with every part its lines meet, each inside
// the nodes that hold it, grouped so it takes the frame's count.

import { describe, expect, it } from "vitest";
import { readArchitecture, readDiagram } from "./architecture";
import { placesOf, placeView } from "./architecture-views";
import { withRow, wideRows } from "./c4-row";
import { largeArchitecture } from "./hub-seed-large-architecture";

const estate = readArchitecture(largeArchitecture()).diagrams.deployment!;

/** A cloud platform around nearly every part, in two accounts, beside a hosted identity provider and an outside system. */
const PLATFORM = readDiagram(
  "deployment",
  [
    "C4Deployment",
    "  title Shop: where it runs",
    '  System_Ext(bank, "Bank", "takes payments")',
    '  Deployment_Node(platform, "Cloud platform", "Cloud") {',
    '    Deployment_Node(staging, "staging", "Cloud account") {',
    '      Container(web_s, "Web app", "Next.js")',
    '      ContainerDb(db_s, "Orders store", "Postgres")',
    "    }",
    '    Deployment_Node(live, "live", "Cloud account") {',
    '      Container(web_l, "Web app", "Next.js")',
    '      ContainerDb(db_l, "Orders store", "Postgres")',
    '      Container(reg_l, "Image registry", "Zot")',
    "    }",
    "  }",
    '  Deployment_Node(idp, "Hosted identity", "SaaS") {',
    '    Container(signin, "Sign-in", "OIDC")',
    "  }",
    '  Rel(web_s, db_s, "Reads and writes")',
    '  Rel(web_s, reg_l, "Pulls images from")',
    '  Rel(web_s, signin, "Signs staff in with")',
    '  Rel(web_s, bank, "Charges cards through")',
    '  Rel(web_l, db_l, "Reads and writes")',
    "  UpdateElementStyle(db_l, $fontColor=\"red\")",
  ].join("\n"),
);

/** The aliases a source draws, in its order. */
const order = (source: string) => [...source.matchAll(/^\s*(\w+)\((\w+)/gm)].filter((m) => !m[1].startsWith("Update") && m[1] !== "Rel").map((m) => m[2]);
const lines = (source: string) => [...source.matchAll(/^\s*Rel\((\w+), (\w+)/gm)].map((m) => `${m[1]}->${m[2]}`);

describe("a Deployment view's places", () => {
  it("are Fixture estate's cloud region and five sites, each with its 20 parts", () => {
    expect(placesOf(estate)).toEqual([
      { alias: "cloud", name: "A cloud region", count: 20 },
      { alias: "site_s1", name: "Harbour Street", count: 20 },
      { alias: "site_s2", name: "Market Square", count: 20 },
      { alias: "site_s3", name: "Old Mill", count: 20 },
      { alias: "site_s4", name: "Station Road", count: 20 },
      { alias: "site_s5", name: "Riverside", count: 20 },
    ]);
  });

  it("take a wrapper's nodes where it holds only nodes and more than half the view's parts, and leave a part outside every node out", () => {
    expect(placesOf(PLATFORM)).toEqual([
      { alias: "staging", name: "staging", count: 2 },
      { alias: "live", name: "live", count: 3 },
      { alias: "idp", name: "Hosted identity", count: 1 },
    ]);
  });

  it("keep a node holding only nodes but half the view's parts or fewer as one place", () => {
    const half = readDiagram(
      "deployment",
      [
        "C4Deployment",
        '  Deployment_Node(platform, "Cloud platform") {',
        '    Deployment_Node(a, "staging") {',
        '      Container(web_a, "Web app")',
        "    }",
        '    Deployment_Node(b, "live") {',
        '      Container(web_b, "Web app")',
        "    }",
        "  }",
        '  Deployment_Node(site, "Shop floor") {',
        '    Container(till, "Till")',
        '    Container(printer, "Printer")',
        '    Container(scale, "Scale")',
        "  }",
      ].join("\n"),
    );
    // 4 of the view's 9 parts: not more than half.
    expect(placesOf(half).map((p) => p.alias)).toEqual(["platform", "site"]);
  });

  it("keep a node holding a part beside its nodes as one place, however much of the view it holds", () => {
    const mixed = readDiagram(
      "deployment",
      ['C4Deployment', '  Deployment_Node(platform, "Cloud platform") {', '    Container(dns, "DNS")', '    Deployment_Node(a, "staging") {', '      Container(web_a, "Web app")', "    }", "  }", '  Deployment_Node(site, "Shop floor") {', "  }"].join("\n"),
    );
    expect(placesOf(mixed).map((p) => p.alias)).toEqual(["platform", "site"]);
  });

  it("are none on another view", () => {
    expect(placesOf(readDiagram("containers", 'C4Container\n  Deployment_Node(n, "N") {\n  }'))).toEqual([]);
  });
});

describe("one place drawn", () => {
  it("draws a site's own parts, the cloud's Event bus in its own nodes, and only the lines that meet the site", () => {
    const { source, own, place } = placeView(estate, "site_s1")!;
    expect(own).toEqual({ alias: "site_s1", label: "Harbour Street", boundary: true });
    expect(place).toEqual({ alias: "site_s1", name: "Harbour Street", count: 20 });
    const drawn = order(source);
    expect(drawn.filter((a) => a.endsWith("_s1"))).toHaveLength(21);
    // The cloud's bus, inside the cloud region and its estate namespace, with nothing else of the cloud.
    expect(drawn.filter((a) => !a.endsWith("_s1"))).toEqual(["called", "cloud", "cluster", "bus_c"]);
    expect(lines(source)).toHaveLength(19);
    expect(lines(source)).toContain("bus_s1->bus_c");
    expect(lines(source).every((l) => l.includes("_s1"))).toBe(true);
  });

  it("draws the cloud region with the five sites' Event buses calling it from above", () => {
    const drawn = order(placeView(estate, "cloud")!.source);
    expect(drawn.slice(0, 2)).toEqual(["callers", "site_s1"]);
    expect(drawn.filter((a) => /_s\d$/.test(a)).filter((a) => a.startsWith("bus_"))).toEqual(["bus_s1", "bus_s2", "bus_s3", "bus_s4", "bus_s5"]);
    expect(drawn.filter((a) => /_s\d$/.test(a) && !/^(site|server|bus)_/.test(a))).toEqual([]);
  });

  it("draws an account one level down inside its wrapper, the other account holding only what its lines meet, and outside systems grouped", () => {
    const { source, own } = placeView(PLATFORM, "staging")!;
    expect(own).toEqual({ alias: "platform", label: "Cloud platform", boundary: true });
    expect(order(source)).toEqual(["platform", "staging", "web_s", "db_s", "live", "reg_l", "called", "bank", "idp", "signin"]);
    expect(lines(source)).toEqual(["web_s->db_s", "web_s->reg_l", "web_s->signin", "web_s->bank"]);
    // The title stays, and a style line naming a part left out goes with it.
    expect(source).toContain("title Shop: where it runs");
    expect(source).not.toContain("db_l");
  });

  it("is nothing for a place the view doesn't have, a wrapper among them", () => {
    expect(placeView(PLATFORM, "platform")).toBeNull();
    expect(placeView(estate, "nowhere")).toBeNull();
  });

  it("takes the frame's count with one boundary a row, where the whole Deployment takes none", () => {
    const { source } = placeView(estate, "site_s1")!;
    expect(withRow(source, 6, true)).toContain('UpdateLayoutConfig($c4ShapeInRow="6", $c4BoundaryInRow="1")');
    expect(wideRows(source, 6, true)).toBe(true);
    expect(withRow(estate.source, 6)).toBe(estate.source);
    expect(wideRows(estate.source, 6)).toBe(false);
  });
});
