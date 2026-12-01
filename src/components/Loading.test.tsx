// @vitest-environment jsdom
//
// Q8. The one loading word reads as accessible to axe, as a line and inline.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Loading from "./Loading";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/client-data", () => ({ useDelayed: () => true }));

afterEach(cleanup);

describe("Loading", () => {
  it("reads as accessible to axe, shown (Q8)", async () => {
    render(
      <>
        <Loading />
        <button type="button">
          <Loading inline />
        </button>
      </>,
    );
    expect(screen.getAllByText("Loading…")).toHaveLength(2);
    await expectAccessible(document.body, "Loading");
  });
});

describe("Loading with a failure (AFK-4652)", () => {
  it("draws the failure line at once, named, with the region's own next step, as a status", async () => {
    render(
      <>
        <Loading failure="afk answered 502 with nothing more." name="Plan" then="Plan shows it once a later read brings it." />
        <button type="button">
          <Loading inline failure="afk couldn't be reached." />
        </button>
      </>,
    );
    const [line, inline] = screen.getAllByRole("status");
    expect(line.textContent).toBe("Plan couldn't be read. afk answered 502 with nothing more. Plan shows it once a later read brings it.");
    expect(inline.textContent).toBe("This couldn't be read. afk couldn't be reached.");
    expect(screen.queryByText("Loading…")).toBeNull();
    await expectAccessible(document.body, "Loading failed");
  });
});
