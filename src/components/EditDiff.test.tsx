// @vitest-environment jsdom
//
// AFK-14937. A change drawn as History draws one, in a scroll region of its
// own name: an edit made in Confluence, or the change Replace makes over a
// page someone made by hand; while it reads, and where it couldn't be read.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EditDiff } from "./EditDiff";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const parts = [{ kind: "hunk" as const, heading: null, lines: [{ kind: "del" as const, text: "Words pasted by hand." }, { kind: "add" as const, text: "Plain words." }] }];

describe("EditDiff (AFK-14937)", () => {
  it("draws the change, and says by its name where it is cut", async () => {
    const { container } = render(<EditDiff shown={{ parts, cut: true }} failed={false} what="What Replace changes" />);
    const region = container.querySelector("[data-scroll-region]")!;
    expect(region.textContent).toContain("Words pasted by hand.");
    expect(region.textContent).toContain("What Replace changes is longer than afk shows here.");
    await expectAccessible(container, "EditDiff");
  });

  it("says the change couldn't be read, by its name, and keeps the edit's name by default", () => {
    expect(render(<EditDiff shown={null} failed what="What Replace changes" />).container.textContent).toBe("What Replace changes couldn’t be read.");
    cleanup();
    expect(render(<EditDiff shown={null} failed />).container.textContent).toBe("The edit couldn’t be read.");
  });
});
