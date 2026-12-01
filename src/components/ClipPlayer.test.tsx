// @vitest-environment jsdom
//
// AFK-2804, Q8. A journey slide's clip player reads as accessible to axe:
// the video, the seek slider with a tick per step, play, mute, volume, speed
// and full screen.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import ClipPlayer from "./ClipPlayer";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("ClipPlayer", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <ClipPlayer
        src="/api/slides/slide-1/clip?v=1"
        durationMs={42_000}
        marks={[
          { step: 1, offsetMs: 500 },
          { step: 2, offsetMs: 8100 },
          { step: 3, offsetMs: 21_300 },
        ]}
        label="Fixture basket checkout, recorded at rehearsal"
        onTime={() => {}}
      />,
    );
    expect(screen.getByRole("slider", { name: "Seek" }).getAttribute("aria-valuetext")).toBe("0:00 of 0:42");
    screen.getByRole("button", { name: "Play" });
    // Named by the speed it shows, then what it is (AFK-6858).
    fireEvent.click(screen.getByRole("button", { name: "1× playback speed" }));
    expect(screen.getByRole("button", { name: "1.5× playback speed" }).getAttribute("aria-label")).toBeNull();
    await expectAccessible(document.body, "ClipPlayer");
  });

  it("pulls each step's number left by as much of its width as its tick is along the track, so the ends stay inside the slider (AFK-8573)", async () => {
    render(
      <ClipPlayer
        src="/api/slides/slide-1/clip?v=1"
        durationMs={32_000}
        marks={[
          { step: 1, offsetMs: 0 },
          { step: 2, offsetMs: 16_000 },
          { step: 12, offsetMs: 32_000 },
        ]}
        label="Fixture basket checkout, recorded at rehearsal"
        onTime={() => {}}
      />,
    );
    const slider = screen.getByRole("slider", { name: "Seek" });
    const placed = ["1", "2", "12"].map((n) => {
      const el = [...slider.querySelectorAll("span")].find((s) => s.textContent === n)!;
      return [el.style.left, el.style.transform];
    });
    expect(placed).toEqual([
      ["0%", "translateX(-0%)"],
      ["50%", "translateX(-50%)"],
      ["100%", "translateX(-100%)"],
    ]);
    await expectAccessible(document.body, "ClipPlayer");
  });
});
