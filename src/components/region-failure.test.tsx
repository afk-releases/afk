// @vitest-environment jsdom
//
// AFK-4652: a region whose first read fails says so in afk's words, in place
// of a Loading… that would no longer be true, and swaps the answer in when a
// later read brings one (the UX standard's *A failure reads in afk's words,
// never the browser's*). Read through the real `useDetail`, with fetch stubbed.

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetKept, useDetail } from "@/lib/client-data";
import MissingOrLoading from "./MissingOrLoading";
import Loading from "./Loading";
import { expectAccessible } from "./test-a11y";

vi.mock("./PageHeader", () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }));

afterEach(() => {
  cleanup();
  forgetKept();
  vi.unstubAllGlobals();
});

/** A page whose read is its whole region, as Journeys' is. */
function Journeys() {
  const { data, missing, failure } = useDetail<{ n: number }>("/api/products/p1/journeys");
  if (!data) return <MissingOrLoading missing={missing} failure={failure} noun="product" title="Journeys" />;
  return <p>{data.n} journeys</p>;
}

/** A region inside a page, drawn with `Loading`. */
function Spend() {
  const { data, failure, refresh } = useDetail<{ n: number }>("/api/spend");
  return (
    <>
      {data ? <p>${data.n} spent</p> : <Loading failure={failure} />}
      <button type="button" onClick={() => void refresh()}>
        Read again
      </button>
    </>
  );
}

const BROWSER_WORDS = ["The string did not match the expected pattern", "Unexpected token", "Load failed"];

describe("a region whose first read fails (AFK-4652)", () => {
  it("draws MissingOrLoading's failure line, named for the page, not Loading…", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } })));
    render(<Journeys />);
    const line = await screen.findByRole("status");
    expect(line.textContent).toBe("Journeys couldn't be read. afk answered 504: upstream request timeout. It may still go through.");
    expect(screen.queryByText("Loading…")).toBeNull();
    await expectAccessible(document.body, "MissingOrLoading after a failed read");
  });

  it("fed the door's 504, shows none of a browser's own words", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } })));
    render(<Spend />);
    await screen.findByText(/^This couldn't be read\. afk answered 504: upstream request timeout\./);
    for (const words of BROWSER_WORDS) expect(document.body.textContent).not.toContain(words);
  });

  it("reads afk couldn't be reached for a request that never arrives, and swaps the answer in when a later read brings one", async () => {
    let reachable = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (!reachable) throw new TypeError("Load failed");
        return new Response(JSON.stringify({ n: 3 }), { status: 200 });
      }),
    );
    render(<Spend />);
    expect((await screen.findByRole("status")).textContent).toBe("This couldn't be read. afk couldn't be reached.");
    expect(document.body.textContent).not.toContain("Load failed");
    reachable = true;
    await act(async () => screen.getByRole("button", { name: "Read again" }).click());
    await waitFor(() => expect(screen.getByText("$3 spent")).toBeTruthy());
    expect(screen.queryByRole("status")).toBeNull();
  });
});
