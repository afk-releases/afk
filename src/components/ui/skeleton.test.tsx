// @vitest-environment jsdom
//
// Q8. The skeleton primitive reads as accessible to axe.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Skeleton } from "./skeleton";
import { expectAccessible } from "../test-a11y";

afterEach(cleanup);

describe("Skeleton", () => {
  it("reads as accessible to axe (Q8)", async () => {
    const { container } = render(
      <div role="status" aria-busy="true" aria-label="Loading fixture rows">
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-4 w-32" />
      </div>,
    );
    expect(container.querySelectorAll("[data-slot=skeleton]")).toHaveLength(2);
    await expectAccessible(document.body, "skeleton");
  });
});
