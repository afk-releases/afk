import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createProduct } from "@/lib/store/bound/products";
import { productSurface } from "@/lib/harness-mcp";
import { strictSchema, type HarnessTool } from "../harness-tool";
import { requestCommandDescription } from "./command";
import { catalogueWords, catalogueWordsDiff, sentences, toolWords, wordsDiff, type CatalogueWords } from "./tool-words";
import { everySurface, PROBES } from "./whole-catalogue";

describe("sentences", () => {
  it("splits a text so its sentences join back to it exactly", () => {
    const text = "Lands a branch. It waits, e.g. for room, and i.e. never longer! does it? `x` ends here.\n\nA new paragraph";
    expect(sentences(text)).toEqual(["Lands a branch. ", "It waits, e.g. for room, and i.e. never longer! ", "does it? ", "`x` ends here.\n\n", "A new paragraph"]);
    expect(sentences(text).join("")).toBe(text);
  });

  it("keeps a decimal, a path and a ref whole, as no whitespace follows their full stop", () => {
    expect(sentences("Takes 1.5 GiB from src/lib/a.ts (AFK-12). Then stops.")).toEqual(["Takes 1.5 GiB from src/lib/a.ts (AFK-12). ", "Then stops."]);
  });
});

describe("the words a catalogue differs by", () => {
  const words = (description: string, field: string) => toolWords(description, z.toJSONSchema(strictSchema({ repo: z.string().describe(field), paths: z.array(z.object({ path: z.string().describe("A path.") })) })));

  it("reads each parameter's description by where it sits", () => {
    expect(words("Lands it. Then waits.", "The repo.")).toEqual({ "": ["Lands it. ", "Then waits."], "$.repo": ["The repo."], "$.paths[].path": ["A path."] });
  });

  it("names each sentence removed and added, and where it sits", () => {
    expect(wordsDiff(words("Lands it. Then waits.", "The repo."), words("Lands it. Then returns.", "The repo, by name."))).toEqual([
      'the description: - "Then waits."',
      'the description: + "Then returns."',
      '$.repo: - "The repo."',
      '$.repo: + "The repo, by name."',
    ]);
  });

  it("says a surface gained or lost on a line of its own, and a change once for the surfaces it is alike on", () => {
    const before = catalogueWords([
      { surface: "do", name: "land", words: words("Lands it.", "The repo.") },
      { surface: "explore", name: "land", words: words("Lands it.", "The repo.") },
      { surface: "tech", name: "land", words: words("Lands it.", "The repo.") },
    ]);
    const after = catalogueWords([
      { surface: "do", name: "land", words: words("Lands it now.", "The repo.") },
      { surface: "explore", name: "land", words: words("Lands it now.", "The repo.") },
      { surface: "ops", name: "land", words: words("Lands it.", "The repo.") },
    ]);
    expect(catalogueWordsDiff(before, after)).toEqual([
      "land (tech): no longer served",
      "land (ops): newly served",
      'land (do, explore): the description: - "Lands it."',
      'land (do, explore): the description: + "Lands it now."',
    ]);
  });
});

/**
 * The committed baseline: every served tool's words as the branch that last
 * wrote it served them (AFK-8351). No check writes it on a landing, so a
 * change to a tool's words shows in the Do's own commit, as the diff its
 * Verify reads (Verification standard 1.2.14). The hand-written pins stay
 * where they are: a pin says what must stay said, this only that something
 * changed.
 */
const BASELINE = path.join(__dirname, "tool-words.baseline.json");

/** `write` records the catalogue's words as they stand. */
const WRITE = process.env.AFK_TOOL_WORDS_BASELINE;

const HOW = "Read each line, and where the words are what you meant, record them with AFK_TOOL_WORDS_BASELINE=write pnpm exec vitest run src/lib/tools/tool-words.test.ts, so the diff is in your commit.";

/** A Do on afk itself (`platform: true`), the one seat served all of afk's staging tools (AFK-6794, AFK-7224). */
const PLATFORM_DO = PROBES.find((p) => p.surface === "do")!;

function wordsOf(surface: string, tool: HarnessTool) {
  return { surface, name: tool.name, words: toolWords(tool.description, z.toJSONSchema(strictSchema(tool.schema))) };
}

async function currentWords(): Promise<CatalogueWords> {
  const entries = (await everySurface()).map(({ surface, tool }) => wordsOf(surface, tool));
  const product = await createProduct(`Probe product ${Math.random().toString(36).slice(2)}`);
  const platform = await productSurface({ productId: product.id, ...PLATFORM_DO.seat, sessionId: "probe-do-platform", platform: true }, PLATFORM_DO.channels);
  entries.push(...platform.map((tool) => wordsOf("do (afk)", tool)));
  // What a hub's sessions read of request_command (AFK-4805, AFK-8592), with and without a terminal image, and no contexts, which are an installation's.
  const command = entries.find((e) => e.surface === "do" && e.name === "request_command")!;
  for (const [surface, terminals] of [["do (hub)", true], ["do (hub, no terminals)", false]] as const) {
    entries.push({ surface, name: "request_command", words: { ...command.words, "": sentences(requestCommandDescription(true, [], terminals)) } });
  }
  return catalogueWords(entries);
}

describe("the served tools' words against the baseline (AFK-8351)", () => {
  // The words a shell's environment would change: a hub's, its terminal image and its kube contexts.
  beforeEach(() => {
    vi.stubEnv("AFK_HUB", "");
    vi.stubEnv("AFK_SHELL_IMAGE", "");
    vi.stubEnv("AFK_SHELL_CONTEXTS", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("serves every tool with the words the baseline holds", async () => {
    const current = await currentWords();
    const text = `${JSON.stringify(current, null, 2)}\n`;
    if (WRITE === "write") {
      writeFileSync(BASELINE, text);
      return;
    }
    const baseline = existsSync(BASELINE) ? (JSON.parse(readFileSync(BASELINE, "utf8")) as CatalogueWords) : {};
    const lines = catalogueWordsDiff(baseline, current);
    expect(lines, `These tools' words differ from the baseline:\n${lines.join("\n")}\n\n${HOW}`).toEqual([]);
    expect(text, `The baseline's surfaces or order differ from the catalogue's. ${HOW}`).toBe(existsSync(BASELINE) ? readFileSync(BASELINE, "utf8") : "");
  });

  it("reads afk's staging tools from the Do on afk, its reads from afk's UX manager too, and a hub's request_command", async () => {
    const current = await currentWords();
    // afk's UX manager walks staging's board (AFK-10329): its reads alone.
    expect(current.staging_reads?.map((v) => v.on)).toEqual([["ux", "do (afk)"]]);
    expect(current.staging_steps?.map((v) => v.on)).toEqual([["do (afk)"]]);
    expect(current.request_command.flatMap((v) => v.on)).toEqual(expect.arrayContaining(["do", "do (hub)", "do (hub, no terminals)"]));
  });
});
