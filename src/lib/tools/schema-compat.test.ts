import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { catalogueBreaks, catalogueInputs, inputBreaks, type CatalogueInputs } from "./schema-compat";
import { strictSchema } from "../harness-tool";
import { everySurface } from "./whole-catalogue";

const json = (shape: z.ZodRawShape) => z.toJSONSchema(strictSchema(shape));

describe("inputBreaks", () => {
  const land = { repo: z.string(), branch: z.string() };

  it("takes a new optional field as compatible: the old call still parses", () => {
    expect(inputBreaks(json(land), json({ ...land, what: z.string().optional() }))).toEqual([]);
  });

  it("calls a new required field a break", () => {
    expect(inputBreaks(json(land), json({ ...land, what: z.string() }))).toEqual(["$: now requires what"]);
  });

  it("calls a field made required a break", () => {
    const before = json({ ...land, what: z.string().optional() });
    expect(inputBreaks(before, json({ ...land, what: z.string() }))).toEqual(["$: now requires what"]);
  });

  it("calls a dropped field a break, since a strict input refuses a key it does not name", () => {
    expect(inputBreaks(json({ ...land, what: z.string().optional() }), json(land))).toEqual(["$: no longer takes what"]);
  });

  it("calls a changed type a break, and a type joined by another compatible", () => {
    const strings = json({ paths: z.array(z.string()).optional() });
    expect(inputBreaks(strings, json({ paths: z.string().optional() }))).toEqual(["$.paths: no longer takes array (now string)"]);
    expect(inputBreaks(strings, json({ paths: z.union([z.array(z.string()), z.string()]).optional() }))).toEqual([]);
  });

  it("calls a narrowed enum a break and a widened one compatible", () => {
    const two = json({ outcome: z.enum(["done", "wont_do"]) });
    expect(inputBreaks(two, json({ outcome: z.enum(["done"]) }))).toEqual(['$.outcome: no longer takes "wont_do"']);
    expect(inputBreaks(two, json({ outcome: z.enum(["done", "wont_do", "moved"]) }))).toEqual([]);
  });

  it("calls a tightened bound a break and a loosened one compatible", () => {
    const short = json({ title: z.string().max(200) });
    expect(inputBreaks(short, json({ title: z.string().max(100) }))).toEqual(["$.title: maxLength 200 → 100"]);
    expect(inputBreaks(short, json({ title: z.string().max(400) }))).toEqual([]);
    expect(inputBreaks(json({ n: z.number() }), json({ n: z.number().min(1) }))).toEqual(["$.n: minimum 1"]);
  });

  it("reaches into arrays of objects", () => {
    const before = json({ questions: z.array(z.object({ header: z.string() })) });
    const after = json({ questions: z.array(z.object({ header: z.string(), kind: z.string() })) });
    expect(inputBreaks(before, after)).toEqual(["$.questions[]: now requires kind"]);
  });

  it("reads a field named for a JSON Schema keyword as a field", () => {
    const before = json({ title: z.string(), description: z.string().optional() });
    expect(inputBreaks(before, json({ title: z.string() }))).toEqual(["$: no longer takes description"]);
  });

  it("ignores a change of prose", () => {
    expect(inputBreaks(json({ repo: z.string().describe("old") }), json({ repo: z.string().describe("new") }))).toEqual([]);
  });
});

/**
 * The committed baseline: every tool's input as main served it when it was
 * last written. A landing whose tools break it fails here, so a session that
 * loaded the old shape before an install can still call the new server.
 */
const BASELINE = path.join(__dirname, "tool-inputs.baseline.json");

/**
 * How the baseline is rewritten. `write` records the catalogue as it stands
 * and refuses where that breaks the baseline; `break` records a break on
 * purpose, once the release before carried the compatible shape.
 */
const WRITE = process.env.AFK_TOOLS_BASELINE;

/**
 * Where a write goes: the baseline itself, or, in the `copies` check on a
 * landing (AFK-2564), the same path under the check's hand-back directory,
 * for the lander to land.
 */
const WRITE_TO = process.env.AFK_HANDS_BACK ? path.join(process.env.AFK_HANDS_BACK, "files", path.relative(path.join(__dirname, "../../.."), BASELINE)) : BASELINE;

async function currentInputs(): Promise<CatalogueInputs> {
  const entries = (await everySurface()).map(({ surface, tool }) => ({
    surface,
    name: tool.name,
    input: z.toJSONSchema(strictSchema(tool.schema)),
  }));
  return catalogueInputs(entries);
}

const HOW =
  "Change a harness tool's input compatibly for a release: a new field optional, an enum or a bound widened, a two-call protocol whose first call is still the old call (\"Changing a harness tool\" in *Session lifecycle*). Once a release carrying the compatible shape is installed, take the old shape away and record it with AFK_TOOLS_BASELINE=break pnpm vitest run src/lib/tools/schema-compat.test.ts.";

describe("the harness tools' inputs against the baseline (AFK-783)", () => {
  it("breaks no call the baseline's tools took, and the baseline is up to date", async () => {
    const current = await currentInputs();
    const baseline = existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, "utf8")) as CatalogueInputs) : {};
    const breaks = catalogueBreaks(baseline, current);
    if (WRITE === "break" || (WRITE === "write" && breaks.length === 0)) {
      if (WRITE_TO !== BASELINE && existsSync(BASELINE) && readFileSync(BASELINE, "utf8") === `${JSON.stringify(current, null, 2)}\n`) return;
      mkdirSync(path.dirname(WRITE_TO), { recursive: true });
      writeFileSync(WRITE_TO, `${JSON.stringify(current, null, 2)}\n`);
      return;
    }
    expect(breaks, `These tool inputs refuse calls the baseline's took:\n${breaks.join("\n")}\n\n${HOW}`).toEqual([]);
    expect(
      JSON.stringify(current, null, 2),
      "A tool's input changed compatibly: record it with AFK_TOOLS_BASELINE=write pnpm vitest run src/lib/tools/schema-compat.test.ts",
    ).toBe(JSON.stringify(baseline, null, 2));
  });

  it("flags a deliberately breaking change to a real tool", async () => {
    const current = await currentInputs();
    const broken = structuredClone(current);
    const land = broken.land[0].input as { properties: Record<string, unknown>; required: string[] };
    land.properties.paths = { type: "string" };
    land.required.push("what");
    expect(catalogueBreaks(current, broken)).toEqual([
      `land (${current.land[0].on.join(", ")}): $.paths: no longer takes array (now string)`,
      `land (${current.land[0].on.join(", ")}): $: now requires what`,
    ]);
  });
});
