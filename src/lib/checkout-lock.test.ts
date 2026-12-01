import { describe, expect, it } from "vitest";
import { checkoutFree, checkoutHeld, withCheckout } from "./checkout-lock";

describe("waiting for a checkout to come free (AFK-2482)", () => {
  it("resolves at once where nobody holds the checkout, so a release before the wait is never missed", async () => {
    const dir = "/nowhere/free";
    await withCheckout(dir, async () => {});
    expect(checkoutHeld(dir)).toBe(false);
    await checkoutFree(dir);
  });

  it("resolves only once the last holder, and whoever waited behind it, lets go", async () => {
    const dir = "/nowhere/held";
    let first!: () => void;
    let second!: () => void;
    const a = withCheckout(dir, () => new Promise<void>((r) => (first = r)));
    const b = withCheckout(dir, () => new Promise<void>((r) => (second = r)));
    await new Promise((r) => setTimeout(r, 0));
    let free = false;
    const waited = checkoutFree(dir).then(() => void (free = true));
    first();
    await a;
    await new Promise((r) => setTimeout(r, 20));
    expect(free).toBe(false);
    second();
    await b;
    await waited;
    expect(free).toBe(true);
    expect(checkoutHeld(dir)).toBe(false);
  });
});
