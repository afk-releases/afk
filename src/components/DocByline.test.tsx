// @vitest-environment jsdom
//
// AFK-731. A document a human wrote carries `writtenBy: null`, and its byline
// reads as it always did: no "written by" clause, empty or otherwise.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { DocWithWriter } from "@/lib/domain/documents";
import DocByline from "./DocByline";

afterEach(cleanup);

const doc = {
  folder: "architecture",
  updatedAt: "2026-10-11T10:00:00.000Z",
} as DocWithWriter;

describe("DocByline", () => {
  it("names no writer for a human's document", () => {
    const { container } = render(<DocByline doc={{ ...doc, writtenBy: null }} />);
    expect(container.textContent).toMatch(/^architecture · updated /);
    expect(container.textContent).not.toMatch(/written/);
  });

  it("names the session that wrote it", () => {
    const writtenBy = { ref: "AFK-218", sessionId: "s1", title: "Do", href: "/s/s1" };
    const { container } = render(<DocByline doc={{ ...doc, writtenBy }} />);
    expect(container.textContent).toMatch(/written/);
    expect(container.textContent).toContain("AFK-218");
  });

  // A local midday, so the day reads the same in every zone the suite runs in.
  it("prints the version and the day it was written in place of the relative time (AFK-13840)", () => {
    const { container } = render(<DocByline doc={{ ...doc, writtenBy: null }} printed={{ version: 4, at: "2026-10-11T12:00:00" }} />);
    expect(container.textContent).toBe("architecture · version 4 · 11 Oct 2026");
  });
});
