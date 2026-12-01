import { describe, expect, it } from "vitest";
import { ToolListNews } from "./tool-list-news";

/**
 * The runner's half of telling a CLI its tools changed (AFK-783): which
 * version it loaded, which the server serves, and when it is owed the news.
 * The runner itself, with a real CLI behind it, is verified live.
 */
describe("ToolListNews", () => {
  it("owes nothing while the CLI holds the list the server serves", () => {
    const news = new ToolListNews();
    news.listed("harness", "a");
    news.serving("harness", "a");
    expect(news.owed("harness")).toBeNull();
  });

  it("owes nothing before the CLI has listed, whatever the server serves", () => {
    const news = new ToolListNews();
    news.serving("harness", "b");
    expect(news.owed("harness")).toBeNull();
  });

  it("owes the news once per version the server moves to", () => {
    const news = new ToolListNews();
    news.listed("harness", "a");
    news.serving("harness", "b");
    expect(news.owed("harness")).toEqual({ from: "a", to: "b" });
    expect(news.owed("harness")).toBeNull();
    news.serving("harness", "c");
    expect(news.owed("harness")).toEqual({ from: "a", to: "c" });
  });

  it("owes nothing once the CLI has listed the new version", () => {
    const news = new ToolListNews();
    news.listed("harness", "a");
    news.serving("harness", "b");
    news.listed("harness", "b");
    expect(news.owed("harness")).toBeNull();
  });

  it("keeps each server apart", () => {
    const news = new ToolListNews();
    news.listed("harness", "a");
    news.listed("docs", "x");
    news.serving("docs", "y");
    expect(news.owed("harness")).toBeNull();
    expect(news.owed("docs")).toEqual({ from: "x", to: "y" });
  });

  it("takes a server that names no version as unchanged", () => {
    const news = new ToolListNews();
    news.listed("harness", "a");
    news.serving("harness", undefined);
    expect(news.owed("harness")).toBeNull();
  });

  it("leaves the CLI owed its news through a list or call from afk-tool (AFK-7502)", () => {
    const news = new ToolListNews();
    expect(news.answered("harness", "tools/list", "a", true)).toBeNull();
    expect(news.answered("harness", "tools/list", "b", false)).toBeNull();
    expect(news.answered("harness", "tools/call", "b", false)).toBeNull();
    expect(news.answered("harness", "tools/call", "b", true)).toEqual({ from: "a", to: "b" });
    expect(news.answered("harness", "tools/call", "b", true)).toBeNull();
  });

  it("answers the CLI's own list and call as before", () => {
    const news = new ToolListNews();
    expect(news.answered("harness", "initialize", "a", true)).toBeNull();
    expect(news.owed("harness")).toBeNull();
    news.answered("harness", "tools/list", "a", true);
    expect(news.answered("harness", "tools/call", "a", true)).toBeNull();
    news.answered("harness", "tools/list", "b", true);
    expect(news.answered("harness", "tools/call", "b", true)).toBeNull();
    expect(news.answered("harness", "tools/call", "c", true)).toEqual({ from: "b", to: "c" });
  });
});
