// @vitest-environment jsdom
//
// AFK-2771. Settings' cards draw their writes through `useWrite`, since
// Settings' fieldset reaches no base-ui widget and no portal: each control
// is drawn for every role its route's need allows, and absent, or drawn
// disabled with its value showing, for every role it refuses.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CellCard } from "@/lib/cells/types";
import { SESSION_JOBS } from "@/lib/domain/jobs";
import type { MacCard } from "@/lib/mac-service/coordinator";
import type { PeoplePayload } from "@/lib/people-view";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";

const answers = vi.hoisted(() => ({ byUrl: {} as Record<string, unknown> }));
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDelayed: () => true,
  useDetail: (url: string) => ({ data: answers.byUrl[url] ?? null, missing: false, failure: null, refresh: async () => {}, setData: () => {} }),
  mutate: async () => ({ ok: true, status: 200, data: {} }),
}));
vi.mock("./StatusProvider", () => ({
  useAppStatus: () => ({ queue: { cells: [{ kind: "local", ceiling: 3 }] }, budgets: [] }),
  useStatusRefresh: () => () => {},
}));

const { default: CellsCard } = await import("./CellsCard");
const { default: MacsCard } = await import("./MacsCard");
const { default: ModelsCard } = await import("./ModelsCard");
const { PeopleCard } = await import("./PeopleCards");
const { default: DeliverySecrets } = await import("./DeliverySecrets");

afterEach(() => {
  cleanup();
  answers.byUrl = {};
});

const at = (role: "viewer" | "member" | "admin"): Sight => ({ all: null, clients: {}, products: { p1: role } });
const atClient = (role: "viewer" | "member" | "admin"): Sight => ({ all: null, clients: { c1: role }, products: {} });
const atAll = (role: "viewer" | "member" | "admin"): Sight => ({ all: role, clients: {}, products: {} });
const draw = (sight: Sight, ui: React.ReactNode) => render(<SightProvider sight={sight}>{ui}</SightProvider>);
const disabled = (el: HTMLElement) =>
  (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true" || el.hasAttribute("data-disabled");

const cell = {
  id: "cell-1",
  kind: "hosted",
  name: "Fixture cell",
  provider: "Azure AKS",
  cluster: "fixture",
  poolType: null,
  sessionBudget: 2,
  chartVersion: "0.1.67",
  agentVersion: "test",
  architectures: [],
  environments: null,
  pause: null,
  joinedAt: "2026-10-20T08:00:00.000Z",
  lastSeenAt: "2026-10-20T08:00:00.000Z",
  forgottenAt: null,
  state: "connected",
  shares: [{ clientId: "c1", name: "Fixture client", slug: "fixture-client", weight: 2, live: 0, queued: 0 }],
  running: [],
  waiting: [],
  rested: [],
  clients: [],
  sessionsRunning: 0,
  current: true,
  refused: null,
  fenceShort: [],
  gatewayBehind: null,
  gatewayUnsynced: null,
  clusterLine: null,
  unclaimed: [{ clientId: "c9", name: "Gone client", namespaces: ["afk-gone"] }],
} as unknown as CellCard;

describe("the Cells card (PATCH, DELETE /api/cells/[id], POST /api/cells/join-tokens: adminAll)", () => {
  it("draws an Admin at All clients Add a cell…, Pause, a cell's menu and Remove…", () => {
    answers.byUrl["/api/cells"] = { cells: [cell], chart: null, hub: true };
    draw(atAll("admin"), <CellsCard />);
    expect(screen.getByRole("button", { name: "Add a cell…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Pause/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "More for Fixture cell" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove…" })).toBeTruthy();
  });
  it("draws anyone else none of its acts, and no cell, since only an Admin at All clients reads them (AFK-5740)", () => {
    answers.byUrl["/api/cells"] = { cells: [cell], chart: null, hub: true };
    draw(atAll("member"), <CellsCard />);
    expect(screen.getByText("Only an Admin at All clients sees the cells.")).toBeTruthy();
    expect(screen.queryByText("Fixture cell")).toBeNull();
    for (const name of ["Add a cell…", /Pause/, "More for Fixture cell", "Remove…"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });
});

const mac = {
  id: "mac-1",
  name: "Fixture Mac",
  model: "Mac mini (M4)",
  memoryGb: 32,
  state: "connected",
  lastSeenAt: "2026-10-22T09:59:00.000Z",
  slots: { builds: { taken: 0, total: 2 }, sims: { taken: 0, total: 3 } },
  xcodes: [],
  runtimes: [],
  running: [],
  waiting: [],
  network: [{ kind: "till", name: "Fixture till", model: null, clientId: null }],
  roles: ["VM host"],
  leaseUsers: false,
  unready: [],
} as unknown as MacCard;

describe("the Macs card (PATCH, DELETE /api/macs/[id], POST /api/macs/join-codes: adminAll)", () => {
  it("draws an Admin at All clients Add a Mac… and a Mac's menu", () => {
    answers.byUrl["/api/macs"] = { macs: [mac] };
    draw(atAll("admin"), <MacsCard />);
    expect(screen.getByRole("button", { name: "Add a Mac…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "More for Fixture Mac" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Whose till Fixture till is: No client" })).toBeTruthy();
  });
  it("draws anyone else neither, and no Mac, since only an Admin at All clients reads them (AFK-5740)", () => {
    answers.byUrl["/api/macs"] = { macs: [mac] };
    draw(atAll("member"), <MacsCard />);
    expect(screen.getByText("Only an Admin at All clients sees the Macs.")).toBeTruthy();
    expect(screen.queryByText("Fixture Mac")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a Mac…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More for Fixture Mac" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Whose till/ })).toBeNull();
  });
});

describe("a product's Models card (PATCH /api/settings/models, admin at the body's product)", () => {
  const rung = { stored: null, resolved: "fixture-large", from: { level: "all", name: "All clients", base: true }, inherited: "fixture-large", inheritedFrom: null, unrunnable: false, storedEffort: null, resolvedEffort: null, effortFrom: null, inheritedEffort: null, inheritedEffortFrom: null };
  const read = {
    models: [{ value: "fixture-large", displayName: "Fixture Large", description: "The larger fixture model" }],
    offered: null,
    account: null,
    base: rung,
    jobs: Object.fromEntries(SESSION_JOBS.map((j) => [j, rung])),
  };
  const card = () => <ModelsCard level={{ kind: "product", id: "p1" }} name="Fixture product" parent="Fixture client" />;
  const pickers = () => screen.getAllByRole("button").filter((b) => (b.textContent ?? "").includes("Fixture Large"));
  it("lets the product's Admin pick each default", () => {
    answers.byUrl["/api/settings/models?product=p1"] = read;
    draw(at("admin"), card());
    expect(pickers().length).toBeGreaterThan(0);
    for (const p of pickers()) expect(disabled(p)).toBe(false);
  });
  it.each(["viewer", "member"] as const)("shows a %s each default in a disabled picker", (role) => {
    answers.byUrl["/api/settings/models?product=p1"] = read;
    draw(at(role), card());
    expect(pickers().length).toBeGreaterThan(0);
    for (const p of pickers()) expect(disabled(p)).toBe(true);
  });
});

describe("a product's People card (POST, DELETE /api/people/grants, admin at the body's scope)", () => {
  // canEdit says yes throughout, so only the sender decides.
  const read: PeoplePayload = {
    scope: "Fixture product",
    hub: true,
    provider: "Entra",
    canEdit: true,
    locked: false,
    people: [
      {
        person: { id: "u2", name: "Example Member", email: null, lastSeenAt: null },
        role: { role: "member", from: { scope: "This product", source: { kind: "grant", grantId: "g1", by: null, at: "2026-10-20T08:00:00.000Z" } } },
        holds: [{ role: "member", scope: "Fixture product" }],
        grantHere: { id: "g1", role: "member" },
        chart: false,
        pending: false,
      },
    ],
    approvers: [],
    candidates: [],
  } as unknown as PeoplePayload;
  it("draws the product's Admin Add person… and a person's menu", () => {
    answers.byUrl["/api/people?scope=product%3Ap1"] = read;
    draw(at("admin"), <PeopleCard scopeKey="product:p1" name="Fixture product" />);
    expect(screen.getByRole("button", { name: /Add person/ })).toBeTruthy();
    expect(screen.getAllByRole("button").some((b) => /More for Example Member/.test(b.getAttribute("aria-label") ?? ""))).toBe(true);
  });
  it.each(["viewer", "member"] as const)("shows a %s who holds what, with neither", (role) => {
    answers.byUrl["/api/people?scope=product%3Ap1"] = read;
    draw(at(role), <PeopleCard scopeKey="product:p1" name="Fixture product" />);
    expect(screen.getByText("Example Member")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Add person/ })).toBeNull();
    expect(screen.queryAllByRole("button").some((b) => /More for Example Member/.test(b.getAttribute("aria-label") ?? ""))).toBe(false);
  });
});

describe("a client's delivery secrets (POST /api/clients/[id]/delivery-secrets, admin)", () => {
  const read = { secrets: [{ name: "hub-deliverer", ref: "delivery-secret:c1/hub-deliverer" }] };
  it("draws the client's Admin + Delivery secret, and no Connect Vercel, which is the client's Connections' (AFK-9817)", () => {
    answers.byUrl["/api/clients/c1/delivery-secrets"] = read;
    draw(atClient("admin"), <DeliverySecrets clientId="c1" />);
    expect(screen.getByRole("button", { name: "+ Delivery secret" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Connect Vercel/ })).toBeNull();
    // Remove, from the row's menu (AFK-8310): DELETE /api/clients/[id]/delivery-secrets/[name], admin.
    expect(screen.getByRole("button", { name: "More for hub-deliverer" })).toBeTruthy();
  });
  it("shows a Member the secrets' names with neither", () => {
    answers.byUrl["/api/clients/c1/delivery-secrets"] = read;
    draw(atClient("member"), <DeliverySecrets clientId="c1" />);
    expect(screen.getByText("hub-deliverer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "+ Delivery secret" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Connect Vercel/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "More for hub-deliverer" })).toBeNull();
  });
});
