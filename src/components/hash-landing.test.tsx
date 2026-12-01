// @vitest-environment jsdom
//
// AFK-8560, criterion 3. A link to Settings' old #claude-accounts lands on the
// section by its new name, with #model-accounts in the address bar and no
// history step added.

import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHashLanding } from "./hash-landing";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function Page() {
  const scroller = useRef<HTMLDivElement>(null);
  useHashLanding(scroller);
  return (
    <div ref={scroller}>
      <section id="model-accounts">Model accounts</section>
    </div>
  );
}

describe("useHashLanding", () => {
  it("lands an old anchor on its new name, replacing it in place (AFK-8560)", () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    window.history.pushState(null, "", "/settings#claude-accounts");
    const steps = window.history.length;
    render(<Page />);
    expect(window.location.pathname).toBe("/settings");
    expect(window.location.hash).toBe("#model-accounts");
    expect(window.history.length).toBe(steps);
    expect(scrolled).toHaveBeenCalled();
  });

  it("leaves an anchor with no other name as it is", () => {
    Element.prototype.scrollIntoView = vi.fn();
    window.history.pushState(null, "", "/settings#model-accounts");
    render(<Page />);
    expect(window.location.hash).toBe("#model-accounts");
  });
});
