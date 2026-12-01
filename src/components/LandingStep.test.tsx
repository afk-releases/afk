// @vitest-environment jsdom
//
// AFK-4952: a landing step's mark, ticking time and bar, which the landing's
// page draws and AFK-4953's list reuses.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { LandingGraphStep } from "@/lib/domain/chrome-status";
import { StepBar, StepMark, StepTime } from "./LandingStep";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const NOW = Date.parse("2026-11-05T10:00:00.000Z");
const step = (over: Partial<LandingGraphStep>): LandingGraphStep => ({
  id: "check:types",
  label: "types",
  stage: "checks",
  group: null,
  state: "running",
  detail: null,
  startedAt: new Date(NOW - 225_000).toISOString(),
  ms: 1,
  waitingSince: null,
  waitedMs: null,
  usualMs: 450_000,
  needs: [],
  ...over,
});

describe("a landing step's parts", () => {
  it("says its state to a screen reader, ticks its run or its wait, and fills its bar towards its usual time", async () => {
    const { container } = render(
      <ul>
        <li>
          <StepMark state="running" />
          types <StepTime step={step({})} now={NOW} />
          <StepBar step={step({})} now={NOW} />
        </li>
        <li>
          <StepMark state="room" />
          suite <StepTime step={step({ state: "room", startedAt: null, ms: null, waitingSince: new Date(NOW - 420_000).toISOString() })} now={NOW} />
          <StepBar step={step({ state: "room" })} now={NOW} />
        </li>
      </ul>,
    );
    expect(screen.getByText("running:")).toBeTruthy();
    expect(screen.getByText("waiting for room:")).toBeTruthy();
    expect(screen.getByText("3m 45s")).toBeTruthy();
    expect(screen.getByText("7m")).toBeTruthy();
    // Half its usual time, half its bar; a step not running draws none.
    expect((container.querySelector("[style]") as HTMLElement).style.width).toBe("50%");
    expect(container.querySelectorAll("[style]")).toHaveLength(1);
    await expectAccessible(container, "LandingStep");
  });
});
