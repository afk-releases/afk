// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectAccessible } from "../test-a11y";
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from "./preview-card";

afterEach(() => cleanup());

describe("PreviewCard", () => {
  it("reads as accessible to axe, open with its content (Q8)", async () => {
    render(
      <PreviewCard defaultOpen>
        <PreviewCardTrigger href="/todos/FIX-12">FIX-12</PreviewCardTrigger>
        <PreviewCardContent>
          <p>Acme&apos;s fixture todo</p>
          <a href="/todos/FIX-12">Open FIX-12</a>
        </PreviewCardContent>
      </PreviewCard>,
    );
    expect(await screen.findByText("Acme's fixture todo")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open FIX-12" })).toBeTruthy();
    await expectAccessible(document.body, "preview-card");
  });
});
