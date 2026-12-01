import { describe, expect, it } from "vitest";
import { previousContexts } from "./agent.mts";

/** An environment image's `previous` context in a cell (AFK-1080): the nearest earlier commit's image in the cell's Zot. */
describe("an image's previous context in the cell", () => {
  const c = (n: string) => n.repeat(40);
  const d = (n: string) => `sha256:${n.repeat(64)}`;
  const repo = "zot.cell.example/products/shop/env-shop";

  it("is the image at the nearest commit before that the cell's Zot holds, by digest", async () => {
    const asked: string[] = [];
    const held: Record<string, string> = { [c("b")]: d("2"), [c("c")]: d("3") };
    const named = await previousContexts(repo, { contexts: { previous: "previous" }, before: [c("a"), c("b"), c("c")] }, async (tag) => (asked.push(tag), held[tag] ?? null));
    expect(named).toEqual({ previous: `docker-image://${repo}@${d("2")}` });
    expect(asked).toEqual([c("a"), c("b")]);
  });

  it("is left out where none is held, where nothing names it, and for what isn't a commit or a digest", async () => {
    expect(await previousContexts(repo, { contexts: { previous: "previous" }, before: [c("a")] }, async () => null)).toEqual({});
    expect(await previousContexts(repo, { before: [c("a")] }, async () => d("1"))).toEqual({});
    expect(await previousContexts(repo, { contexts: { previous: "latest" }, before: [c("a")] }, async () => d("1"))).toEqual({});
    expect(await previousContexts(repo, { contexts: { previous: "previous" }, before: ["main"] }, async () => d("1"))).toEqual({});
    expect(await previousContexts(repo, { contexts: { previous: "previous" }, before: [c("a")] }, async () => "sha256:short")).toEqual({});
  });
});
