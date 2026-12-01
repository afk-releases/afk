// @vitest-environment jsdom
//
// AFK-11897. A device check's step links each http or https address in it,
// opening a new tab and ending in ↗, and shows a link with any other scheme
// as its words.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import StepText from "./StepText";
import { expectAccessible } from "./test-a11y";
import { expectNewTab } from "./test-link-marks";

vi.mock("@/lib/live-client", () => ({ useLive: () => true }));

afterEach(cleanup);

describe("a device check's step (AFK-11897)", () => {
  it("links a web address in a new tab, and keeps any other as words", async () => {
    render(
      <ol>
        <li>
          <StepText text="Open [stg-hub](https://stg.example/) in Safari, then press [this](javascript:alert)." />
        </li>
      </ol>,
    );
    const link = screen.getByRole("link", { name: "stg-hub" });
    expect(link.getAttribute("href")).toBe("https://stg.example/");
    expectNewTab(link);
    expect(screen.queryByRole("link", { name: "this" })).toBeNull();
    expect(document.body.textContent).toBe("Open stg-hub in Safari, then press this.");
    await expectAccessible(document.body, "StepText");
  });
});
