// @vitest-environment jsdom
//
// AFK-2052, Q8. A declared tool's calls read as accessible to axe, a call in
// each state with and without its session's link.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolCallView } from "@/lib/domain/delivery-chains";
import { expectAccessible } from "./test-a11y";
import ToolCalls from "./ToolCalls";

afterEach(() => cleanup());

const call = (over: Partial<ToolCallView>): ToolCallView => ({
  id: "c1",
  tool: "fixture-deploy",
  step: "stg",
  state: "ok",
  detail: "--image fixture:1.2.3",
  exitCode: 0,
  startedAt: "2026-10-20T09:15:00.000Z",
  answered: false,
  who: "FIX-12",
  href: "/products/fixture/sessions/s1",
  ...over,
});

describe("the tool calls list", () => {
  it("reads as accessible to axe with calls in each state (Q8)", async () => {
    render(
      <ToolCalls
        empty="No calls yet."
        calls={[
          call({}),
          call({ id: "c2", state: "failed", exitCode: 2, detail: "exited 2: image not found" }),
          call({ id: "c3", state: "refused", detail: "not declared for prd", href: null, who: "ops manager" }),
          call({ id: "c4", state: "stored", detail: "waits for your card" }),
          call({ id: "c5", state: "stored", answered: true }),
        ]}
      />,
    );
    expect(screen.getByText("Exit 2")).toBeTruthy();
    await expectAccessible(document.body, "ToolCalls");
  });

  it("reads as accessible to axe empty (Q8)", async () => {
    render(<ToolCalls empty="No calls yet." calls={[]} />);
    expect(screen.getByText("No calls yet.")).toBeTruthy();
    await expectAccessible(document.body, "ToolCalls empty");
  });
});
