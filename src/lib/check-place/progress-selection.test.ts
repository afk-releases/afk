import { describe, expect, it } from "vitest";
import { createProduct } from "../store/bound/products";
import { checkRunsOfLanding, createLanding, startCheckRun } from "../store/bound/landings";
import { progressOf } from "./shared";

/*
 * AFK-11880: a running check's selection line is kept on its row the first
 * time any output shows it, as it runs or as it ends, since the tail a long
 * run keeps has lost a line printed at its start.
 */

async function runs(names: string[]) {
  const product = await createProduct(`Marks ${Math.random().toString(36).slice(2, 8)}`);
  const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "marks", headSha: "abc" });
  const ids = new Map<string, string>();
  for (const name of names) ids.set(name, (await startCheckRun({ productId: product.id, repoName: "app", landingId: landing.id, name, trigger: "land", sha: "abc" })).id);
  const read = async () => new Map((await checkRunsOfLanding(landing.id)).map((r) => [r.name, r.selection]));
  return { ids, read };
}

describe("a run's selection line (AFK-11880)", () => {
  it("is kept from its output as it runs, though its end has lost it, and a later line changes nothing", async () => {
    const { ids, read } = await runs(["narrow"]);
    const live = progressOf(ids.get("narrow")!);
    live.progress("[afk] check:\n[afk] selected: 1,050 of 1,988 test files\n RUN v4");
    live.progress("[afk] check:\n[afk] selected: 1,050 of 1,988 test files\n ✓ a.test.ts");
    await live.end("…\n ✓ z.test.ts\n[afk] whole: 1,988 test files, no list");
    expect((await read()).get("narrow")).toEqual({ selected: 1050, of: 1988 });
  });

  it("is kept from the output the run ended with where no progress showed it, and is none where nothing did", async () => {
    const { ids, read } = await runs(["all", "plain"]);
    const all = progressOf(ids.get("all")!);
    all.progress("…\n ✓ a.test.ts");
    await all.end("…\n ✓ z.test.ts\n[afk] whole: 1,988 test files, no list");
    const plain = progressOf(ids.get("plain")!);
    plain.progress("first");
    await plain.end("first\nsecond");
    const marks = await read();
    expect(marks.get("all")).toEqual({ selected: null, of: 1988 });
    expect(marks.get("plain")).toBeNull();
  });
});
