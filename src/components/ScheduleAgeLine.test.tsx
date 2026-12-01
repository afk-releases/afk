// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { expectAccessible } from "./test-a11y";
import ScheduleAgeLine from "./ScheduleAgeLine";

afterEach(cleanup);

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe("ScheduleAgeLine (AFK-5094)", () => {
  it("draws nothing while the kept schedule is fresh, or with no age", () => {
    const { container } = render(<ScheduleAgeLine age={{ readAt: ago(2), oldAt: ago(-13) }} shows="Up next shows its last reading" />);
    expect(container.textContent).toBe("");
    render(<ScheduleAgeLine age={undefined} shows="Up next shows its last reading" />);
    expect(screen.queryByText(/Not read for/)).toBeNull();
  });

  it("says its age once past its backstop by the page's own clock, and reads as accessible to axe (Q8)", async () => {
    render(<ScheduleAgeLine age={{ readAt: ago(42), oldAt: ago(27) }} shows="this date is from the last reading" />);
    expect(screen.getByText("Not read for 42m: this date is from the last reading, since a fresh one hasn't come back.")).toBeTruthy();
    await expectAccessible(document.body, "ScheduleAgeLine");
  });
});
