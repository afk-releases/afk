// @vitest-environment jsdom
//
// AFK-10070: the header keeps only its ⋯ menu, Copy workspace path then
// Manage repos →, since no product keeps the integration its pill read
// (AFK-637, AFK-1991, AFK-5519).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/domain/products";

const useDetail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-data", () => ({ mutate: vi.fn(), useDetail }));

const { default: ProductHeaderControls } = await import("./ProductHeaderControls");

afterEach(() => cleanup());

describe("the product header's controls", () => {
  it("are one ⋯ menu, holding Copy workspace path then Manage repos →, and read nothing", async () => {
    const product = { id: "p", name: "Fixture product", slug: "fixture", repos: [{ name: "repo" }], workspacePath: "/w" } as unknown as Product;
    const onManageRepos = vi.fn();
    render(<ProductHeaderControls product={product} onManageRepos={onManageRepos} />);
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["More"]);
    expect(screen.queryByText(/integration|no environment/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["Copy workspace path", "Manage repos →"]);
    fireEvent.click(items[1]);
    expect(onManageRepos).toHaveBeenCalledOnce();
    expect(useDetail).not.toHaveBeenCalled();
  });
});
