// @vitest-environment jsdom
//
// The axe check at landing (AFK-2045) fails a view that loses an accessible
// name or role, and passes one that keeps them.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("expectAccessible", () => {
  it("passes a named button, a labelled field and a valid role", async () => {
    render(
      <main>
        <button type="button" aria-label="Close">
          <svg aria-hidden="true" />
        </button>
        <label>
          Search <input type="search" />
        </label>
        <div role="tablist">
          <button type="button" role="tab" aria-selected="true">
            Open
          </button>
        </div>
      </main>,
    );
    await expectAccessible(document.body, "Fixture");
  });

  it("fails an icon button that has lost its name", async () => {
    render(
      <button type="button">
        <svg aria-hidden="true" />
      </button>,
    );
    await expect(expectAccessible(document.body, "Fixture")).rejects.toThrow(/button-name/);
  });

  it("fails a role that isn't one", async () => {
    render(<div role="buton">Go</div>);
    await expect(expectAccessible(document.body, "Fixture")).rejects.toThrow(/aria-roles/);
  });

  it("fails a field with no label", async () => {
    render(<input type="text" />);
    await expect(expectAccessible(document.body, "Fixture")).rejects.toThrow(/label/);
  });

  it("leaves a date a test pinned as it found it (AFK-15325)", async () => {
    const pinned = new Date(2020, 10, 17, 12, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(pinned);
    try {
      render(<button type="button">Go</button>);
      await expectAccessible(document.body, "Fixture");
      expect(new Date()).toEqual(pinned);
    } finally {
      vi.useRealTimers();
    }
  });
});
