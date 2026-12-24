// @vitest-environment jsdom
//
// AFK-1812. A research call's row says each fetch's outcome in words as well
// as by its mark: fetched, failed, or no outcome recorded for a curl that
// wrote none.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ResearchOutput } from "./SessionToolRows";

afterEach(cleanup);

describe("a research call's fetches (AFK-1812)", () => {
  it("names each outcome, an unknown one apart from a failure", () => {
    render(
      <ResearchOutput
        detail={{}}
        view={{
          status: "answered",
          answer: "a",
          sources: [],
          reason: null,
          fetches: [
            { kind: "fetch", target: "https://docs.example.com/a", ok: true },
            { kind: "curl", target: "http://203.0.113.7/", ok: false },
            { kind: "curl", target: "https://b.example/", ok: null },
          ],
        }}
      />,
    );
    const rows = screen.getByText("What it fetched").parentElement!.querySelectorAll("li");
    expect([...rows].map((r) => r.textContent)).toEqual([
      "✓fetchedfetchhttps://docs.example.com/a",
      "✗failedcurlhttp://203.0.113.7/",
      "?no outcome recordedcurlhttps://b.example/",
    ]);
  });
});
