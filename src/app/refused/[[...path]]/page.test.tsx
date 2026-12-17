// @vitest-environment jsdom
//
// AFK-14294 (UX manager AFK-14301): a client page that a person whose roles
// are only at the client's products reaches anyway says who it is for, and
// offers the two pages they open there; anyone else's refusal reads as before.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";

const carried = vi.hoisted(() => ({ sight: "" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-afk-sight": carried.sight }) }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`); }, usePathname: () => "/", useRouter: () => ({ push() {} }) }));
vi.mock("@/components/PageHeader", () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }));

const { default: Refused } = await import("./page");

afterEach(cleanup);

const tag = () => Math.random().toString(36).slice(2, 8);
const open = async (path: string) => render(await Refused({ params: Promise.resolve({ path: path.split("/").filter(Boolean) }) } as never));

describe("the refused page at a client (AFK-14294)", () => {
  it("tells someone whose roles are only at its products who the page is for, and offers Inbox and Teams", async () => {
    const client = await createClient(`Acme ${tag()}`);
    const shop = await createProduct(`Shop ${tag()}`, { clientId: client.id });
    carried.sight = JSON.stringify({ all: null, clients: {}, products: { [shop.id]: "member" } });
    await open(`/c/${client.slug}`);
    expect(screen.getByText(`Overview is for anyone with a role at ${client.name}, and you hold a role only at its products.`)).toBeTruthy();
    expect(screen.getByText(`At ${client.name} you can open:`)).toBeTruthy();
    expect(screen.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Inbox", `/c/${client.slug}/inbox`],
      ["Teams", `/c/${client.slug}/teams`],
    ]);
    cleanup();
    await open(`/c/${client.slug}/spend`);
    expect(screen.getByText(`Spend is for a Member or an Admin of ${client.name}, and you hold a role only at its products.`)).toBeTruthy();
  });

  it("says nothing of the client to someone with no role under it", async () => {
    const client = await createClient(`Acme ${tag()}`);
    const elsewhere = await createClient(`Globex ${tag()}`);
    const theirs = await createProduct(`Till ${tag()}`, { clientId: elsewhere.id });
    carried.sight = JSON.stringify({ all: null, clients: {}, products: { [theirs.id]: "member" } });
    await open(`/c/${client.slug}`);
    expect(screen.getByText("You hold no role where this page is.")).toBeTruthy();
    expect(screen.queryAllByRole("link")).toEqual([]);
  });
});
