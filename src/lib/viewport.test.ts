import { describe, expect, it } from "vitest";
import { viewport } from "./viewport";

describe("the root viewport", () => {
  it("never stops a person zooming", () => {
    expect(viewport).not.toHaveProperty("maximumScale");
    expect(viewport).not.toHaveProperty("userScalable");
    expect(viewport).not.toHaveProperty("minimumScale");
  });

  it("still fits the device and paints under the home indicator", () => {
    expect(viewport).toMatchObject({ width: "device-width", initialScale: 1, viewportFit: "cover" });
  });
});
