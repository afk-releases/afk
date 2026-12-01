// @vitest-environment jsdom
//
// AFK-1856. Where a journey stands, in the words both Journeys pages share,
// for each standing the store gives today. It reads as accessible to axe (Q8).

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import JourneyStanding from "./JourneyStanding";
import { RefPrefixProvider } from "./RefPrefixProvider";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("where a journey stands", () => {
  it("reads each standing, with what is in flight after it", async () => {
    const { container } = render(
      <RefPrefixProvider seed={["FIX"]}>
        <ul>
          <li>
            <JourneyStanding standing={{ kind: "being_built" }} inFlight={1} />
          </li>
          <li>
            <JourneyStanding standing={{ kind: "complete" }} inFlight={0} />
          </li>
          <li>
            <JourneyStanding standing={{ kind: "accepted", at: new Date("2026-10-21T08:00:00.000").toISOString() }} inFlight={1} retried />
          </li>
          <li>
            <JourneyStanding standing={{ kind: "complete" }} inFlight={0} retried fix="FIX-15" />
          </li>
          <li>
            <JourneyStanding standing={{ kind: "changed", since: new Date("2026-10-20T08:00:00.000").toISOString() }} inFlight={2} />
          </li>
          <li>
            <JourneyStanding standing={{ kind: "retired", at: new Date("2026-10-22T08:00:00.000").toISOString() }} inFlight={0} />
          </li>
        </ul>
      </RefPrefixProvider>,
    );
    expect([...container.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "Being builttest switched off",
      "Completenot accepted yet",
      "Accepted 21 Oct· 1 in flight· passed on a retry",
      "Completenot accepted yet· passed on a retry, FIX-15 fixes it",
      "Changed· 2 more in flight",
      "Retired 22 Oct",
    ]);
    // The fix's ref is the prose pill inside its sentence, one run of text,
    // so the check and axe-core read it as a link among words (AFK-3575).
    const pill = container.querySelector<HTMLAnchorElement>("a.ref-pill")!;
    expect(pill.getAttribute("href")).toBe("/todos/FIX-15");
    const sentence = pill.parentElement!.parentElement!;
    expect(sentence.textContent).toBe("· passed on a retry, FIX-15 fixes it");
    expect(sentence.className).not.toMatch(/\bflex\b/);
    await expectAccessible(document.body, "JourneyStanding");
  });

  // AFK-3822. A Journeys row can wear the working mauve or the peach wash, and
  // a translucent `-soft` fill lets it through: the failed replay's red read
  // 3.7:1 on the peach. Each badge takes the opaque ground composited over the
  // page's, which reads the same on every ground a row wears.
  it("draws each badge on an opaque ground, never a translucent tint", () => {
    const { getByText } = render(
      <RefPrefixProvider seed={["FIX"]}>
        <ul>
          <li>
            <JourneyStanding
              standing={{ kind: "waiting", at: new Date("2026-10-21T08:00:00.000").toISOString() }}
              inFlight={0}
              replayFailed={{ place: "a copy pinned to 28714c7", step: null }}
            />
          </li>
          <li>
            <JourneyStanding standing={{ kind: "waiting", at: new Date("2026-10-21T08:00:00.000").toISOString() }} inFlight={1} />
          </li>
        </ul>
      </RefPrefixProvider>,
    );
    const failed = getByText("Failed on a copy pinned to 28714c7");
    expect(failed.className).toContain("bg-destructive-badge");
    expect(failed.className).not.toMatch(/-soft\b/);
    const waiting = getByText("Waiting for you");
    expect(waiting.className).toContain("bg-warning-badge");
    expect(waiting.className).not.toMatch(/-soft\b/);
  });
});
