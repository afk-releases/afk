// @vitest-environment jsdom
//
// AFK-13479. An amendment carrying the tool declaration it licenses shows it
// on the Amendment item under "The tool it declares", in the block
// set_tool's own Question draws, and, while it waits, what its Accept does.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AmendmentTool, TOOL_ACCEPT_LINE, TOOL_HEADING } from "./AmendmentTool";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const tool = { name: "restart-api", lines: ["afk's rollout-restart: Restarts stg's api", "on stg: colima/p-stg, callable by ops_manager"] };

describe("AmendmentTool", () => {
  it("draws the declaration's lines under its heading, and what Accept does while it waits", async () => {
    const { container } = render(<AmendmentTool tool={tool} settled={false} />);
    expect(screen.getByRole("heading", { name: TOOL_HEADING })).toBeTruthy();
    expect(container.querySelector("pre")?.textContent).toBe(tool.lines.join("\n"));
    expect(screen.getByText(TOOL_ACCEPT_LINE)).toBeTruthy();
    await expectAccessible(container, "AmendmentTool");
  });

  it("leaves out what Accept does once settled, and draws nothing where it carries no tool", () => {
    const { container, rerender } = render(<AmendmentTool tool={tool} settled />);
    expect(screen.queryByText(TOOL_ACCEPT_LINE)).toBeNull();
    rerender(<AmendmentTool tool={undefined} settled={false} />);
    expect(container.innerHTML).toBe("");
  });
});
