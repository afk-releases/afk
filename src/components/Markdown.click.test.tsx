// @vitest-environment jsdom
//
// The rendered body edits on click, but not every click that reaches its
// handler is a click on the body: React bubbles a portal's clicks through the
// component tree, so closing an image preview used to open the editor behind
// it (AFK-238).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it } from "vitest";
import { clickEditsBody } from "./Markdown";

function Body() {
  const [edits, setEdits] = useState(0);
  return (
    <div onClick={(e) => clickEditsBody(e) && setEdits((n) => n + 1)}>
      <p>prose</p>
      <img alt="shot" />
      <span data-asset>chip</span>
      <button type="button">Load image from tracker.example</button>
      {createPortal(<button type="button">close preview</button>, document.body)}
      <output>{edits}</output>
    </div>
  );
}

afterEach(cleanup);

describe("clickEditsBody", () => {
  it("edits on a click on the prose", () => {
    render(<Body />);
    fireEvent.click(screen.getByText("prose"));
    expect(screen.getByRole("status").textContent).toBe("1");
  });

  it("leaves an image and a stored file their own click", () => {
    render(<Body />);
    fireEvent.click(screen.getByAltText("shot"));
    fireEvent.click(screen.getByText("chip"));
    expect(screen.getByRole("status").textContent).toBe("0");
  });

  it("leaves a control in the prose its own click (AFK-1244)", () => {
    render(<Body />);
    fireEvent.click(screen.getByText("Load image from tracker.example"));
    expect(screen.getByRole("status").textContent).toBe("0");
  });

  it("ignores a click that bubbled out of a portal", () => {
    render(<Body />);
    fireEvent.click(screen.getByText("close preview"));
    expect(screen.getByRole("status").textContent).toBe("0");
  });
});
