// @vitest-environment jsdom
//
// AFK-1267. A page draws nobody a press the gate refuses them: a Viewer
// reads a product's todos, epics and order with no Place, Lift or label to
// change, and a Member gets each of them back. The browser walk beside
// walk-reach (`scripts/walk-controls.mts`) proves it page by page on a hub
// tier; these hold the pieces that read the sight.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExplorationYield, Todo } from "@/lib/domain/todos";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";
import { YieldTable } from "./YieldTable";
import WaitLine from "./WaitLine";
import { EpicLabelEditor } from "./EpicPill";
import { useTodoActions } from "./useTodoActions";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/p/afk/todos",
}));

const as = (role: "viewer" | "member" | "admin"): Sight => ({ all: null, clients: {}, products: { p1: role } });

function todo(over: Partial<Todo> = {}): Todo {
  return {
    id: "id-AFK-1",
    ref: "AFK-1",
    productId: "p1",
    title: "A todo",
    body: "",
    state: "open",
    outcome: null,
    onActivityAt: null,
    surfacesOn: null,
    icedAt: null,
    awaits: null,
    awaitLifted: null,
    hold: null,
    ...over,
  } as unknown as Todo;
}

function Table() {
  const actions = useTodoActions(() => {}, undefined, { openStarted: false });
  const row: ExplorationYield = {
    todo: todo(),
    product: { id: "p1", name: "afk" },
    href: null,
    line: null,
    live: false,
    needs: [],
    placing: { row: null, queued: false, stopped: false, stalled: false, comes: 0, blocked: false, waitsOn: { decision: false, day: false } },
  };
  return <YieldTable rows={[row]} showProduct={() => false} actions={actions} placing />;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a Viewer of the product", () => {
  it("is offered no Place on an epic's member", () => {
    render(
      <SightProvider sight={as("viewer")}>
        <Table />
      </SightProvider>,
    );
    expect(screen.queryAllByLabelText("Place AFK-1")).toHaveLength(0);
  });

  it("reads a wait, with no Lift", () => {
    render(
      <SightProvider sight={as("viewer")}>
        <WaitLine todo={todo({ awaits: { kind: "written", condition: "the release" } })} />
      </SightProvider>,
    );
    expect(screen.getByText(/Waits on/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Lift" })).toBeNull();
  });

  it("reads an epic's pill, with nothing to press", () => {
    render(
      <EpicLabelEditor productId="p1"
        epicId="e1"
        refId="AFK-9"
        label="Multi-user"
        colour={"mauve" as never}
        neighbours={[]}
        productName="afk"
        title="An epic"
        onSaved={() => {}}
        readOnly
      />,
    );
    expect(screen.getByText("Multi-user")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("a Member of the product", () => {
  it("is offered each of them", () => {
    render(
      <SightProvider sight={as("member")}>
        <Table />
        <WaitLine todo={todo({ awaits: { kind: "written", condition: "the release" } })} />
      </SightProvider>,
    );
    expect(screen.getAllByLabelText("Place AFK-1").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Lift" })).toBeTruthy();
  });
});
