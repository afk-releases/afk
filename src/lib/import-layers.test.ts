import { describe, expect, it } from "vitest";
import type { Graph } from "./import-structure";
import { type LayerBaseline, layerFaults, layerReading, testOnly } from "./import-layers";

/**
 * afk's layer check (AFK-6045, the Verification standard's rules 6.1, 6.4
 * and 6.5) on fixture graphs: what `layerReading` and `layerFaults` fail and
 * pass. The check of afk's own tree runs in `import-structure.test.ts`,
 * beside the structure guard, so both read each module once (AFK-8670).
 */

/** A fixture graph from `from: [load, lazy, type]` lists. */
function graphOf(spec: Record<string, { load?: string[]; lazy?: string[]; type?: string[] }>): Graph {
  const graph: Graph = new Map();
  const names = new Set(Object.keys(spec));
  for (const e of Object.values(spec)) for (const t of [...(e.load ?? []), ...(e.lazy ?? []), ...(e.type ?? [])]) names.add(t);
  for (const name of names) {
    const e = spec[name] ?? {};
    graph.set(name, { load: new Set(e.load), lazy: new Set(e.lazy), type: new Set(e.type) });
  }
  return graph;
}

const NONE = new Set<string>();
const EMPTY: LayerBaseline = { run: {}, type: {} };

/** Fixture layers, so a fixture graph's names don't fail as stale against afk's. */
const FIXTURE = [
  { n: 1 as const, name: "the model and its leaves", names: ["src/lib/domain/"] },
  { n: 2 as const, name: "the store", names: ["src/lib/store/"] },
  { n: 3 as const, name: "the line's logic", names: ["src/lib/"] },
  { n: 4 as const, name: "the pages' parts", names: ["src/components/"] },
  { n: 5 as const, name: "the entry points", names: ["src/app/", "src/lib/tools/"] },
];

/** The faults of a fixture graph, with the store's leaves and baseline given. */
const faultsOf = (g: Graph, baseline = EMPTY, leaves = NONE, unread: string[] = []) =>
  layerFaults(layerReading(g, leaves, unread, FIXTURE), baseline);

/** Every fixture layer named once, so no fixture fails for a stale name. */
const named = {
  "src/app/page.tsx": { load: ["src/components/Card.tsx", "src/lib/tools/tool.ts"] },
  "src/components/Card.tsx": { load: ["src/lib/order.ts"] },
  "src/lib/order.ts": { load: ["src/lib/store/todos.ts"] },
  "src/lib/store/todos.ts": { load: ["src/lib/domain/todos.ts"] },
};

describe("afk's layers (AFK-6045)", () => {
  describe("on fixture graphs", () => {
    it("passes imports down the layers and within one", () => {
      const g = graphOf({ ...named, "src/lib/order.ts": { load: ["src/lib/store/todos.ts", "src/lib/plan.ts"], type: ["src/lib/domain/todos.ts"] } });
      expect(faultsOf(g)).toEqual([]);
    });

    it("fails a new run-time import up a layer, at load or lazy, naming the import, both layers and the fix", () => {
      for (const kind of ["load", "lazy"] as const) {
        const up = kind === "load" ? { load: ["src/lib/domain/todos.ts", "src/lib/order.ts"] } : { load: ["src/lib/domain/todos.ts"], lazy: ["src/lib/order.ts"] };
        const g = graphOf({ ...named, "src/lib/store/todos.ts": up });
        expect(faultsOf(g), kind).toEqual([
          "New run-time import up the layers: src/lib/store/todos.ts -> src/lib/order.ts, from layer 2, the store, into layer 3, the line's logic. " +
            "Move the shared code down to the lowest layer that needs it, or have the code above hand in what the code below needs (a parameter, a callback, or an interface declared below and set from above); never a lazy import() (rules 6.1 and 6.3, AFK-6045).",
        ]);
        expect(faultsOf(g, { run: { "src/lib/store/todos.ts -> src/lib/order.ts": "why" }, type: {} }), kind).toEqual([]);
      }
    });

    it("fails a new type-only import up a layer", () => {
      const g = graphOf({ ...named, "src/lib/order.ts": { load: ["src/lib/store/todos.ts"], type: ["src/lib/tools/tool.ts"] } });
      expect(faultsOf(g)).toEqual([
        expect.stringMatching(/^New type-only import up the layers: src\/lib\/order\.ts -> src\/lib\/tools\/tool\.ts, from layer 3, the line's logic, into layer 5, the entry points\. Move the type down/),
      ]);
      expect(faultsOf(g, { run: {}, type: { "src/lib/order.ts -> src/lib/tools/tool.ts": "why" } })).toEqual([]);
    });

    it("reads an import that is both run-time and type-only as run-time, so a listed type entry turning run-time fails", () => {
      const g = graphOf({ ...named, "src/lib/order.ts": { load: ["src/lib/store/todos.ts", "src/lib/tools/tool.ts"], type: ["src/lib/tools/tool.ts"] } });
      expect(faultsOf(g, { run: {}, type: { "src/lib/order.ts -> src/lib/tools/tool.ts": "why" } })).toEqual([
        expect.stringMatching(/^New run-time import up the layers: src\/lib\/order\.ts -> src\/lib\/tools\/tool\.ts/),
        "type lists src/lib/order.ts -> src/lib/tools/tool.ts, which no longer points up the layers as a type-only import: take it out",
      ]);
    });

    it("fails a stale entry", () => {
      expect(faultsOf(graphOf(named), { run: { "src/lib/a.ts -> src/lib/tools/b.ts": "why" }, type: {} })).toEqual([
        "run lists src/lib/a.ts -> src/lib/tools/b.ts, which no longer points up the layers as a run-time import: take it out",
      ]);
    });

    it("reads the store's leaves as layer 1", () => {
      const g = graphOf({ ...named, "src/lib/log.ts": { type: ["src/lib/store/todos.ts"] } });
      expect(faultsOf(g, EMPTY, new Set(["src/lib/log.ts"]))).toEqual([
        expect.stringMatching(/^New type-only import up the layers: src\/lib\/log\.ts -> src\/lib\/store\/todos\.ts, from layer 1, the model and its leaves, into layer 2, the store\./),
      ]);
    });

    it("leaves tests and what only tests reach outside the layers, by who imports them rather than by name", () => {
      const g = graphOf({
        ...named,
        "src/lib/order.test.ts": { load: ["src/lib/order.ts", "src/lib/briefings.ts"] },
        // Named like any module, reached only from a test: outside the layers, its upward import unread.
        "src/lib/briefings.ts": { load: ["src/lib/tools/tool.ts", "src/lib/helper.ts"] },
        "src/lib/helper.ts": { type: ["src/app/page.tsx"] },
        "e2e/todos.spec.ts": { load: ["src/lib/tools/tool.ts"] },
      });
      expect(testOnly(g, NONE, FIXTURE)).toEqual(new Set(["src/lib/order.test.ts", "src/lib/briefings.ts", "src/lib/helper.ts", "e2e/todos.spec.ts"]));
      expect(faultsOf(g)).toEqual([]);
    });

    it("keeps in its layer what a test reaches and an entry point or a module nothing imports reaches too", () => {
      const g = graphOf({
        ...named,
        // An entry point only tests import, such as a route: still layer 5, so what it imports is layered.
        "src/app/api/route.ts": { load: ["src/lib/reader.ts"] },
        "src/app/api/route.test.ts": { load: ["src/app/api/route.ts"] },
        "src/lib/reader.ts": { type: ["src/lib/tools/tool.ts"] },
        // Nothing imports it, so it is a root and keeps its layer.
        "src/lib/child.mjs": { load: ["src/lib/tools/tool.ts"] },
      });
      expect(testOnly(g, NONE, FIXTURE)).toEqual(new Set(["src/app/api/route.test.ts"]));
      expect(faultsOf(g).map((f) => f.split(",")[0])).toEqual([
        "New run-time import up the layers: src/lib/child.mjs -> src/lib/tools/tool.ts",
        "New type-only import up the layers: src/lib/reader.ts -> src/lib/tools/tool.ts",
      ]);
    });

    it("fails a module no layer names, among the graph and among what layered modules import from outside it", () => {
      const g = graphOf({ ...named, "src/types/x.ts": { load: ["src/lib/order.ts"] } });
      const unread = ["src/lib/order.ts -> plugin/afk/driving/rec.cjs", "src/lib/order.test.ts -> deploy/x.mjs"];
      g.set("src/lib/order.test.ts", { load: new Set(["src/lib/order.ts"]), lazy: new Set(), type: new Set() });
      expect(faultsOf(g, EMPTY, NONE, unread)).toEqual([
        "plugin/afk/driving/rec.cjs sits in no layer and is no test: name its layer in src/lib/import-layers.ts (AFK-6045)",
        "src/types/x.ts sits in no layer and is no test: name its layer in src/lib/import-layers.ts (AFK-6045)",
      ]);
    });

    it("fails a module two layers name, and a name that matches no module", () => {
      const g = graphOf(named);
      expect(faultsOf(g, EMPTY, new Set(["src/lib/tools/tool.ts", "src/lib/gone.ts"]))).toEqual([
        "src/lib/tools/tool.ts is named by layer 1, the model and its leaves and by layer 5, the entry points: name it in one layer in src/lib/import-layers.ts (AFK-6045)",
        "The layers name src/lib/gone.ts, which matches no module: take it out of src/lib/import-layers.ts or the structure guard's storeClosure",
      ]);
      const extra = FIXTURE.map((l) => (l.n === 4 ? { ...l, names: [...l.names, "src/hooks/"] } : l));
      expect(layerFaults(layerReading(g, NONE, [], extra), EMPTY)).toEqual([
        "The layers name src/hooks/, which matches no module: take it out of src/lib/import-layers.ts or the structure guard's storeClosure",
      ]);
    });
  });
});
