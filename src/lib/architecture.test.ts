import { describe, expect, it } from "vitest";
import { driftCount, driftOf, drifted, incompleteEdges, readArchitecture, readEdge } from "./architecture";
import { compareViews, markDiagram } from "./architecture-views";

/**
 * The Architecture read as data (AFK-2427): views found by their diagram's
 * keyword, elements and lines by alias, evidence by shape key, and a change
 * marked by comparing aliases.
 */
const DOC = [
  "# Architecture",
  "",
  "## Context",
  "```mermaid",
  "C4Context",
  '  Person(staff, "Staff", "takes orders")',
  '  System(app, "Shop", "the till")',
  '  System_Ext(stripe, "Stripe", "card payments")',
  '  Rel(staff, app, "orders on")',
  '  Rel(app, stripe, "payments")',
  "```",
  "",
  "| Alias | Name | What it is | Evidence |",
  "|---|---|---|---|",
  "| staff | Staff | People at the till | A person: none |",
  "| stripe | Stripe | Payments | `egress:api.stripe.com:443` |",
  "",
  "## Containers",
  "```mermaid",
  "C4Container",
  '  System_Boundary(b, "Shop") {',
  '    Container(web, "Server", "Next.js", "the back office")',
  '    ContainerDb(db, "Postgres", "Postgres", "sales")',
  "  }",
  '  Rel(web, db, "reads and writes")',
  "```",
  "",
  "| Alias | Name | What it is | Evidence |",
  "|---|---|---|---|",
  "| `web` | Server | The HTTP process | `image:app/Dockerfile`, `workload:app/deploy/web.yaml#Deployment/web` |",
  "| db | Postgres | Its store | `workload:app/deploy/db.yaml#StatefulSet/db` |",
  "",
  "## Counted, not drawn",
  "- `credential:STRIPE_KEY`: a secret, not a part",
].join("\n");

describe("readArchitecture", () => {
  it("reads each element's technology and the boundary it is drawn in, and each line's label and technology (AFK-3548)", () => {
    const { containers, context } = readArchitecture(DOC).diagrams;
    const web = containers!.elements.find((e) => e.alias === "web")!;
    expect([web.techn, web.parent]).toEqual(["Next.js", "b"]);
    expect(containers!.elements.find((e) => e.alias === "b")!.parent).toBeUndefined();
    // A system's second quoted argument is what it is, not a technology.
    expect(context!.elements.find((e) => e.alias === "app")!.techn).toBeUndefined();
    expect(containers!.rels[0]).toMatchObject({ label: "reads and writes", techn: undefined });
  });

  it("finds each view by its keyword, its elements and lines by alias, and every key it cites", () => {
    const views = readArchitecture(DOC);
    expect(Object.keys(views.diagrams).sort()).toEqual(["containers", "context"]);
    expect(views.diagrams.context!.elements.map((e) => [e.alias, e.type, e.name])).toEqual([
      ["staff", "Person", "Staff"],
      ["app", "System", "Shop"],
      ["stripe", "System_Ext", "Stripe"],
    ]);
    expect(views.diagrams.context!.rels.map((r) => r.key)).toEqual(["staff->app", "app->stripe"]);
    expect(views.diagrams.containers!.elements.map((e) => e.alias)).toEqual(["b", "web", "db"]);
    expect(views.cited).toEqual([
      "egress:api.stripe.com:443",
      "image:app/Dockerfile",
      "workload:app/deploy/web.yaml#Deployment/web",
      "workload:app/deploy/db.yaml#StatefulSet/db",
      "credential:STRIPE_KEY",
    ]);
    expect(views.evidence.web).toContain("image:app/Dockerfile");
    expect(views.evidence.staff).toBe("A person: none");
    expect(views.described.web).toBe("The HTTP process");
  });
});

describe("edges (AFK-3331)", () => {
  const MARKED = [
    "```mermaid",
    "C4Container",
    'System_Boundary(b, "Shop") {',
    '  Container(web, "Web", "Next.js", "The HTTP process")',
    '  ContainerDb(db, "Postgres", "PostgreSQL", "Edge (time): every order")',
    '  Container(signer, "Signer", "Swift", "Edge (hardware, time): signs on a Mac")',
    "}",
    "```",
    "",
    "| Alias | Name | What it is | Edge | Evidence |",
    "|---|---|---|---|---|",
    "| web | Web | The HTTP process | — | `image:app/Dockerfile` |",
    "| db | Postgres | Its store | time; seam: the Store interface (`src/store.ts`); tests: in the image, against a real Postgres | `workload:app/deploy/db.yaml#StatefulSet/db` |",
    "| signer | Signer | Signs builds | hardware, time; seam: Signer | `image:signer/Dockerfile` |",
  ].join("\n");

  it("reads each edge's kinds, seam and tests from the Edge column by its header, and evidence and what it is by theirs", () => {
    const views = readArchitecture(MARKED);
    expect(views.edgeColumn).toBe(true);
    expect(Object.keys(views.edges)).toEqual(["db", "signer"]);
    expect(views.edges.db).toMatchObject({ kinds: ["time"], seam: "the Store interface (`src/store.ts`)", tests: "in the image, against a real Postgres" });
    expect(views.edges.signer).toMatchObject({ kinds: ["hardware", "time"], seam: "Signer" });
    expect(views.evidence.db).toBe("`workload:app/deploy/db.yaml#StatefulSet/db`");
    expect(views.described.db).toBe("Its store");
    expect(views.cited).toContain("image:signer/Dockerfile");
  });

  it("says what an edge lacks, and reads a document with no Edge column as unmarked", () => {
    expect(incompleteEdges(readArchitecture(MARKED))).toEqual({ signer: ["tests"] });
    const plain = readArchitecture(DOC);
    expect(plain.edgeColumn).toBe(false);
    expect(plain.edges).toEqual({});
  });

  it("marks nothing for a dash, none or an empty cell, and keeps a cell with no known kind as an edge lacking one", () => {
    expect(readEdge("—")).toBeNull();
    expect(readEdge(" none ")).toBeNull();
    expect(readEdge("")).toBeNull();
    expect(readEdge("slow; seam: X; tests: CI")).toMatchObject({ kinds: [], seam: "X", tests: "CI" });
    expect(readEdge("Money and flakiness; tests: nightly")).toMatchObject({ kinds: ["money", "flakiness"], tests: "nightly" });
  });

  it("counts an unmarked document as drift", () => {
    expect(drifted({ gone: [], undrawn: [], unmarked: true })).toBe(true);
    expect(driftCount({ gone: [], undrawn: ["a"], unmarked: true })).toBe(2);
    expect(drifted({ gone: [], undrawn: [] })).toBe(false);
  });
});

describe("compareViews and markDiagram", () => {
  it("leaves out a view that reads the same, and names what a change adds, changes and removes", () => {
    const after = DOC.replace('    ContainerDb(db, "Postgres", "Postgres", "sales")', '    ContainerDb(db, "Postgres", "Postgres 18", "sales")\n    Container(site, "Website", "nginx", "static pages")')
      .replace('  Rel(web, db, "reads and writes")', '  Rel(web, db, "reads and writes")\n  Rel(site, web, "sign-up")');
    const changes = compareViews(readArchitecture(DOC), readArchitecture(after));
    expect(changes.map((c) => c.view)).toEqual(["containers"]);
    expect(changes[0]).toMatchObject({ added: ["site"], changed: ["db"], removed: [], addedRels: ["site->web"], changedRels: [], removedRels: [] });
    const marked = markDiagram(changes[0].after!.source, changes[0]);
    expect(marked).toContain('UpdateElementStyle(site, $borderColor="#a6e3a1", $fontColor="#a6e3a1")');
    expect(marked).toContain('UpdateElementStyle(db, $borderColor="#fab387", $fontColor="#fab387")');
    expect(marked).toContain('UpdateRelStyle(site, web, $lineColor="#a6e3a1", $textColor="#a6e3a1")');
    expect(markDiagram("C4Context\n", {})).toBe("C4Context\n");
  });

  it("draws every view as added for a baseline, with nothing before it", () => {
    const changes = compareViews(null, readArchitecture(DOC));
    expect(changes.map((c) => [c.view, c.before, c.added.length])).toEqual([
      ["context", null, 3],
      ["containers", null, 3],
    ]);
  });
});

describe("driftOf", () => {
  it("reads both ways: a key cited and gone, and an item the reading has that nothing cites", () => {
    const cited = readArchitecture(DOC).cited;
    expect(drifted(driftOf(cited, cited))).toBe(false);
    const d = driftOf(cited, [...cited.filter((k) => k !== "image:app/Dockerfile"), "image:app/api/Dockerfile"]);
    expect(d).toEqual({ gone: ["image:app/Dockerfile"], undrawn: ["image:app/api/Dockerfile"] });
    expect(drifted(d)).toBe(true);
  });
});

describe("planned keys (AFK-2431)", () => {
  const PLANNED = `${DOC}\n| api | API | Not built yet | \`planned: image:app/api/Dockerfile by afk-12\` |`;

  it("cites a planned key with the todo that builds it", () => {
    const views = readArchitecture(PLANNED);
    expect(views.cited).toContain("image:app/api/Dockerfile");
    expect(views.planned).toEqual({ "image:app/api/Dockerfile": "AFK-12" });
    expect(readArchitecture(DOC).planned).toEqual({});
  });

  it("is not gone while expected, and matches once the reading has it", () => {
    const { cited } = readArchitecture(PLANNED);
    const reading = readArchitecture(DOC).cited;
    expect(driftOf(cited, reading, new Set(["image:app/api/Dockerfile"]))).toEqual({ gone: [], undrawn: [] });
    expect(driftOf(cited, reading)).toEqual({ gone: ["image:app/api/Dockerfile"], undrawn: [] });
    expect(driftOf(cited, [...reading, "image:app/api/Dockerfile"])).toEqual({ gone: [], undrawn: [] });
  });
});
