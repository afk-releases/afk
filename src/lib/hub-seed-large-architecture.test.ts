// AFK-14969. Fixture estate's Architecture is as large as a large real one:
// the parts and lines each view draws, its five near-identical sites, and
// the long cells a few rows carry, read as afk reads any Architecture.

import { describe, expect, it } from "vitest";
import { readArchitecture } from "./architecture";
import { groupedView, ownAliases } from "./architecture-views";
import { largeArchitecture } from "./hub-seed-large-architecture";

const views = readArchitecture(largeArchitecture());
const parts = (v: "context" | "containers" | "deployment") => views.diagrams[v]!.elements.filter((e) => !e.type.endsWith("Boundary")).length;
const lines = (v: "context" | "containers" | "deployment") => views.diagrams[v]!.rels.length;

describe("Fixture estate's Architecture", () => {
  it("draws 15, 30 and 126 parts and 22, 57 and 107 lines", () => {
    expect([parts("context"), parts("containers"), parts("deployment")]).toEqual([15, 30, 126]);
    expect([lines("context"), lines("containers"), lines("deployment")]).toEqual([22, 57, 107]);
  });

  it("puts 18 of Containers' parts inside the estate's boundary", () => {
    expect(views.diagrams.containers!.elements.filter((e) => e.parent === "estate")).toHaveLength(18);
  });

  it("deploys to five near-identical sites beside a cloud region, 108 parts in 18 nodes", () => {
    const elements = views.diagrams.deployment!.elements;
    const nodes = elements.filter((e) => e.type === "Deployment_Node");
    expect(nodes).toHaveLength(18);
    const sites = nodes.filter((n) => n.parent === undefined && n.alias.startsWith("site_"));
    expect(sites).toHaveLength(5);
    // Each site holds the same parts under the same names, its own suffix aside.
    const held = (site: string) =>
      elements
        .filter((e) => e.type !== "Deployment_Node" && nodes.find((n) => n.alias === e.parent)?.parent === site)
        .map((e) => `${e.alias.replace(/_s\d$/, "")} ${e.name}`);
    expect(held("site_s1")).toHaveLength(18);
    for (const s of sites) expect(held(s.alias)).toEqual(held("site_s1"));
  });

  it("joins each site to the cloud region by one line, its Event bus to the cloud's", () => {
    const between = views.diagrams.deployment!.rels.filter((r) => r.to === "bus_c" && r.from.startsWith("bus_s"));
    expect(between.map((r) => r.from)).toEqual(["bus_s1", "bus_s2", "bus_s3", "bus_s4", "bus_s5"]);
  });

  it("labels its system differently from the product, and still groups Containers and Context around it (AFK-15034)", () => {
    const containers = groupedView(views.diagrams.containers!, "Fixture estate");
    expect(containers.own).toEqual({ alias: "estate", label: "Fixture estate platform", boundary: true });
    const context = groupedView(views.diagrams.context!, "Fixture estate");
    expect(context.own).toEqual({ alias: "estate", label: "Fixture estate platform", boundary: false });
    expect(ownAliases(views.diagrams.context!, "Fixture estate")).toEqual(["estate"]);
  });

  it("gives every part a row, and a few rows a cell of several thousand characters", () => {
    for (const d of Object.values(views.diagrams)) {
      for (const e of d!.elements.filter((x) => !x.type.endsWith("Boundary"))) expect(views.described[e.alias], e.alias).toBeTruthy();
    }
    const long = Object.values(views.described).filter((w) => w.length >= 3000);
    expect(long.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...long.map((w) => w.length))).toBeGreaterThan(5000);
  });
});
