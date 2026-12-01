// @vitest-environment jsdom
//
// AFK-2771, landing 2. Plan's and a todo's own controls draw through
// `useWrite`, and the todo acts send through `useWriter` at the todo's own
// product: each is drawn for every role its route's need allows, and absent,
// or disabled with its value showing, for every role it refuses.

import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListedTodo } from "@/lib/domain/todos";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";

const answers = vi.hoisted(() => ({ byUrl: {} as Record<string, unknown> }));
const sent = vi.hoisted(() => [] as { url: string; method?: string }[]);
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => ({ data: answers.byUrl[url] ?? null, missing: false, failure: null, refresh: async () => {}, setData: () => {} }),
  mutate: async (url: string, opts: { method?: string } = {}) => {
    sent.push({ url, method: opts.method });
    return { ok: true, status: 200, data: {} };
  },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null, useStatusRefresh: () => () => {} }));

const { GateOverride } = await import("./PlaceControls");
const { EpicLabelEditor } = await import("./EpicPill");
const { useTodoActions } = await import("./useTodoActions");

beforeEach(() => {
  sent.length = 0;
});
afterEach(() => {
  cleanup();
  answers.byUrl = {};
});

const at = (role: "viewer" | "member" | "admin"): Sight => ({ all: null, clients: {}, products: { p1: role } });
const wrap = (sight: Sight) => ({ children }: { children: ReactNode }) => <SightProvider sight={sight}>{children}</SightProvider>;
const draw = (sight: Sight, ui: ReactNode) => render(<SightProvider sight={sight}>{ui}</SightProvider>);

describe("a gate's Override (POST /api/products/[id]/deliveries/[deliveryId]/override, steer)", () => {
  const gate = { key: "soak", label: "soak: 17h of 24h", mark: "not-yet", overridable: true } as never;
  it.each(["member", "admin"] as const)("draws a %s Override", (role) => {
    draw(at(role), <GateOverride productId="p1" deliveryId="d1" gate={gate} onChanged={() => {}} />);
    expect(screen.getByRole("button", { name: "Override" })).toBeTruthy();
  });
  it("draws a Viewer none", () => {
    draw(at("viewer"), <GateOverride productId="p1" deliveryId="d1" gate={gate} onChanged={() => {}} />);
    expect(screen.queryByRole("button", { name: "Override" })).toBeNull();
  });
});

describe("an epic's pill (PATCH /api/epics/[id], steer at its home)", () => {
  const pill = () => (
    <EpicLabelEditor productId="p1" epicId="e1" refId="FIX-1" label="Checkout" colour={"blue" as never} neighbours={[]} productName="Fixture" title="Checkout" onSaved={() => {}} />
  );
  it.each(["member", "admin"] as const)("opens its editor for a %s", (role) => {
    draw(at(role), pill());
    expect(screen.getByRole("button", { name: /Checkout/ })).toBeTruthy();
  });
  it("shows a Viewer the pill alone", () => {
    draw(at("viewer"), pill());
    expect(screen.getByText("Checkout")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("the todo acts (useTodoActions, at the todo's own product)", () => {
  const todo = { id: "t1", ref: "FIX-1", productId: "p1" } as ListedTodo;
  it.each(["member", "admin"] as const)("send a %s's close", async (role) => {
    const { result } = renderHook(() => useTodoActions(() => {}), { wrapper: wrap(at(role)) });
    await act(() => result.current.setState(todo, "closed", "done"));
    expect(sent).toEqual([{ url: "/api/todos/t1", method: "PATCH" }]);
  });
  it("send a Viewer's nothing, as the gate would refuse it", async () => {
    const { result } = renderHook(() => useTodoActions(() => {}), { wrapper: wrap(at("viewer")) });
    await act(() => result.current.setState(todo, "closed", "done"));
    await act(() => result.current.startSession(todo, "do"));
    expect(sent).toEqual([]);
  });
  it("read the todo's product, not the switcher's", async () => {
    const elsewhere = { id: "t2", ref: "OTH-1", productId: "p2" } as ListedTodo;
    const { result } = renderHook(() => useTodoActions(() => {}), { wrapper: wrap(at("admin")) });
    await act(() => result.current.setState(elsewhere, "closed", "done"));
    expect(sent).toEqual([]);
  });
});

it("opens a Member the editor's Save", () => {
  draw(at("member"), <EpicLabelEditor productId="p1" epicId="e1" refId="FIX-1" label="Checkout" colour={"blue" as never} neighbours={[]} productName="Fixture" title="Checkout" onSaved={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: /Checkout/ }));
  expect(screen.getByRole("button", { name: /Save/ })).toBeTruthy();
});
