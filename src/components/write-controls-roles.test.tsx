// @vitest-environment jsdom
//
// AFK-2771. Each control this stage moved onto `useWrite` holds both sides:
// drawn for every role its route's need allows, and absent, or drawn
// disabled with its value showing, for every role the need refuses, a
// Viewer included. The need is the route manifest's, read through the
// sender, never typed in beside the control.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountWithClients } from "@/lib/domain/clients";
import type { CredentialView } from "@/lib/domain/credentials";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";

const answers = vi.hoisted(() => ({ byUrl: {} as Record<string, unknown> }));
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => ({ data: answers.byUrl[url] ?? null, missing: false, failure: null, refresh: async () => {}, setData: () => {} }),
  mutate: async () => ({ ok: true, status: 200, data: {} }),
}));
vi.mock("./StatusProvider", () => ({
  useAppStatus: () => ({ queue: { cells: [{ kind: "local", ceiling: 3 }] }, limits: [], budgets: [] }),
  useStatusRefresh: () => () => {},
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

const { default: RunsOnLine } = await import("./RunsOnLine");
const { default: WaitLine } = await import("./WaitLine");
const { default: RepoGateChip } = await import("./RepoGateChip");
const { default: OwnerLine } = await import("./OwnerLine");
const { ApprovalsNeededCard, SignInCard } = await import("./ApprovalsCards");
const { KillSwitchCard } = await import("./KillSwitchCard");
const { RecordRetentionCard } = await import("./RecordRetentionCard");
const { SiemExportCard } = await import("./SiemExportCard");
const { default: CapStepper } = await import("./CapStepper");
const { default: DesignShareDialog } = await import("./DesignShareDialog");
const { default: CredentialDialog } = await import("./CredentialDialog");
const { default: BudgetsDialog } = await import("./BudgetsDialog");
const { default: ClientSettings } = await import("./ClientSettings");

afterEach(() => {
  cleanup();
  answers.byUrl = {};
});

const at = (role: "viewer" | "member" | "admin"): Sight => ({ all: null, clients: {}, products: { p1: role } });
const atClient = (role: "viewer" | "member" | "admin"): Sight => ({ all: null, clients: { c1: role }, products: {} });
const atAll = (role: "viewer" | "member" | "admin"): Sight => ({ all: role, clients: {}, products: {} });
const draw = (sight: Sight, ui: React.ReactNode) => render(<SightProvider sight={sight}>{ui}</SightProvider>);
/** A button is disabled; a switch or a picker, which is no form element, says so by its aria-disabled or data-disabled. */
const disabled = (el: HTMLElement) =>
  (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true" || el.hasAttribute("data-disabled");

describe("a todo's Runs on (PATCH /api/todos/[id]/account, adminAll)", () => {
  const read = { account: null, product: { name: "Fixture product" }, options: [{ id: "a1", name: "Fixture seat" }] };
  it("draws Change… for an Admin at All clients", () => {
    answers.byUrl["/api/todos/t1/account"] = read;
    draw(atAll("admin"), <RunsOnLine todoId="t1" />);
    expect(screen.getByRole("button", { name: "Change…" })).toBeTruthy();
  });
  it.each(["viewer", "member", "admin"] as const)("shows the value alone to a product %s", (role) => {
    answers.byUrl["/api/todos/t1/account"] = read;
    draw(at(role), <RunsOnLine todoId="t1" />);
    expect(screen.getByText("Same as Fixture product")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Change…" })).toBeNull();
  });
});

describe("a todo's wait (PATCH /api/todos/[id], steer)", () => {
  const todo = { id: "t1", productId: "p1", state: "open" as const, awaits: { kind: "written" as const, text: "the fixture's DNS settles" }, awaitLifted: null };
  it.each(["member", "admin"] as const)("draws Lift for a %s", (role) => {
    draw(at(role), <WaitLine todo={todo as never} />);
    expect(screen.getByRole("button", { name: "Lift" })).toBeTruthy();
  });
  it("shows a Viewer the wait with no Lift", () => {
    draw(at("viewer"), <WaitLine todo={todo as never} />);
    expect(document.body.textContent).toContain("Waits on");
    expect(screen.queryByRole("button", { name: "Lift" })).toBeNull();
  });
});

describe("how a repo lands (PATCH /api/products/[id]/repos, admin)", () => {
  const open = (role: "viewer" | "member" | "admin") => {
    draw(at(role), <RepoGateChip productId="p1" repo={{ name: "fixture", autoPush: true } as never} onChanged={() => {}} />);
    fireEvent.click(screen.getByTitle("How work lands in this repo"));
    return screen.getByRole("switch");
  };
  it("lets an Admin switch Push when it lands", () => {
    expect(disabled(open("admin"))).toBe(false);
  });
  it.each(["viewer", "member"] as const)("shows a %s the switch disabled, still on", (role) => {
    const sw = open(role);
    expect(disabled(sw)).toBe(true);
    expect(sw.getAttribute("aria-checked")).toBe("true");
  });
});

describe("a todo's owner (PATCH /api/todos/[id]/owner, steer since AFK-13841)", () => {
  const owner = { kind: "person" as const, id: "u1", name: "Ada Fixture" };
  const line = () => <OwnerLine owner={owner as never} scope={{ kind: "product", id: "p1" }} endpoint="/api/todos/t1/owner" />;
  it.each(["admin", "member"] as const)("draws Assign… for a %s", (role) => {
    draw(at(role), line());
    expect(screen.getByRole("button", { name: "Assign…" })).toBeTruthy();
  });
  it("shows a viewer the owner alone", () => {
    draw(at("viewer"), line());
    expect(screen.getByText("Ada Fixture")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Assign…" })).toBeNull();
  });
});

describe("Sign-in's lock (POST /api/sign-in-lock, adminAll)", () => {
  // canEdit says yes throughout, so only the sender decides.
  const read = { hub: true, provider: "Fixture ID", on: true, canEdit: true, held: null };
  it("lets an Admin at All clients switch it", () => {
    answers.byUrl["/api/sign-in-lock"] = read;
    draw(atAll("admin"), <SignInCard />);
    expect(disabled(screen.getByRole("switch"))).toBe(false);
  });
  it.each([atAll("member"), atAll("viewer"), at("admin")])("shows anyone else the switch disabled, still on", (sight) => {
    answers.byUrl["/api/sign-in-lock"] = read;
    draw(sight, <SignInCard />);
    const sw = screen.getByRole("switch");
    expect(disabled(sw)).toBe(true);
    expect(sw.getAttribute("aria-checked")).toBe("true");
  });
});

describe("Approvals needed (POST /api/approvals-needed, its body's scope)", () => {
  const read = (canEdit: boolean) => ({
    others: [],
    hub: true,
    canEdit,
    scope: "Fixture product",
    rows: [{ group: "production", needed: 2, setHere: true, above: 1, aboveLabel: null, fromLabel: null, holders: 2 }],
    held: [],
  });
  it("lets the scope's Admin, as the server says, raise a number", () => {
    answers.byUrl["/api/approvals-needed?scope=product%3Ap1"] = read(true);
    draw(at("admin"), <ApprovalsNeededCard scopeKey="product:p1" />);
    expect(disabled(screen.getByRole("button", { name: "Raise Production approvals" }))).toBe(false);
  });
  it("shows anyone else the number with nothing to press", () => {
    answers.byUrl["/api/approvals-needed?scope=product%3Ap1"] = read(false);
    draw(at("member"), <ApprovalsNeededCard scopeKey="product:p1" />);
    expect(screen.getByRole("group", { name: "Production approvals" }).textContent).toContain("2");
    expect(disabled(screen.getByRole("button", { name: "Raise Production approvals" }))).toBe(true);
  });
});

describe("the kill switch (POST /api/kill-switch, adminAll)", () => {
  const read = { engaged: null, history: [], rested: [], statedMs: 60_000, canEdit: true };
  it("draws Drill and Engage… for an Admin at All clients", () => {
    answers.byUrl["/api/kill-switch"] = read;
    draw(atAll("admin"), <KillSwitchCard />);
    expect(screen.getByRole("button", { name: "Drill" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Engage…" })).toBeTruthy();
  });
  it.each([atAll("member"), atClient("admin")])("draws neither act for anyone else", (sight) => {
    answers.byUrl["/api/kill-switch"] = read;
    draw(sight, <KillSwitchCard />);
    expect(screen.getByText("Stop the whole line at once")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Drill" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Engage…" })).toBeNull();
  });
});

describe("record retention (POST /api/record-retention, adminAll)", () => {
  const read = { hub: true, months: 24, min: 3, max: 120, canEdit: true, held: null };
  it("lets an Admin at All clients pick", () => {
    answers.byUrl["/api/record-retention"] = read;
    draw(atAll("admin"), <RecordRetentionCard />);
    expect(disabled(screen.getByRole("combobox", { name: "Keep the record for" }))).toBe(false);
  });
  it("shows anyone else the value in a disabled picker", () => {
    answers.byUrl["/api/record-retention"] = read;
    draw(atAll("member"), <RecordRetentionCard />);
    const picker = screen.getByRole("combobox", { name: "Keep the record for" });
    expect(disabled(picker)).toBe(true);
    expect(picker.textContent).toContain("2 years");
  });
});

describe("a client's SIEM export (POST /api/clients/[id]/siem-export, admin)", () => {
  const url = "/api/clients/c1/siem-export";
  const read = { hub: true, on: false, endpoint: "https://otel.example.com:4318", installation: "fixture", header: null, hasCredential: false, waiting: 0, oldestWaitingAt: null, behind: false, status: null, canEdit: true, held: null };
  it("lets the client's Admin edit and turn it on", () => {
    answers.byUrl[url] = read;
    draw(atClient("admin"), <SiemExportCard url={url} name="Fixture client" scopeLabel="Fixture client's record" />);
    expect((screen.getByDisplayValue("https://otel.example.com:4318") as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
  });
  it.each(["viewer", "member"] as const)("shows a %s its fields disabled, and no Turn on", (role) => {
    answers.byUrl[url] = read;
    draw(atClient(role), <SiemExportCard url={url} name="Fixture client" scopeLabel="Fixture client's record" />);
    expect((screen.getByDisplayValue("https://otel.example.com:4318") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
  });
});

describe("the Do-session ceiling (PATCH /api/cells/[id], adminAll)", () => {
  it("lets an Admin at All clients step it", () => {
    draw(atAll("admin"), <CapStepper size="row" />);
    expect(disabled(screen.getByRole("button", { name: "One more Do session at once" }))).toBe(false);
  });
  it("shows anyone else the number with nothing to press", () => {
    draw(at("admin"), <CapStepper size="row" />);
    expect(screen.getByRole("group", { name: "Do sessions at once" }).textContent).toBe("3");
    expect(disabled(screen.getByRole("button", { name: "One more Do session at once" }))).toBe(true);
    expect(disabled(screen.getByRole("button", { name: "One fewer Do session at once" }))).toBe(true);
  });
});

// Only an Admin at All clients moves a client between cells (AFK-8378).
describe("a client's cell (PATCH /api/clients/[id] cellId, adminAll)", () => {
  const detail = {
    client: { id: "c1", name: "Fixture client", slug: "fixture-client", todoPrefix: null, accountId: null, cellId: "cell-1", products: [], docs: [] },
    todoPrefix: { prefix: "TODO", source: "default", next: 1 },
    autoMode: [],
    cells: [{ id: "cell-1", name: "Fixture cell", provider: "azure", cluster: "fixture-aks" }],
  };
  it("lets an Admin at All clients move it", () => {
    answers.byUrl["/api/clients/c1"] = detail;
    draw(atAll("admin"), <ClientSettings clientId="c1" />);
    expect(disabled(screen.getByRole("combobox", { name: "Cell" }))).toBe(false);
  });
  it.each(["admin", "member"] as const)("shows the client's %s the cell in a disabled picker", (role) => {
    answers.byUrl["/api/clients/c1"] = detail;
    draw(atClient(role), <ClientSettings clientId="c1" />);
    const picker = screen.getByRole("combobox", { name: "Cell" });
    expect(disabled(picker)).toBe(true);
    expect(picker.textContent).toContain("Fixture cell");
  });
});

describe("a design's links (POST and DELETE /api/designs/[id]/shares, steer)", () => {
  const shares = { shares: [{ id: "s1", version: 3, url: "https://fixture.example/share/s1", expiresAt: "2026-12-01T10:00:00.000Z", createdAt: "2026-11-01T10:00:00.000Z", createdBy: null }] };
  it.each(["member", "admin"] as const)("lets a %s make and revoke one", (role) => {
    answers.byUrl["/api/designs/d1/shares"] = shares;
    draw(at(role), <DesignShareDialog designId="d1" scope={{ kind: "product", id: "p1" }} version={3} onClose={() => {}} />);
    expect(disabled(screen.getByRole("button", { name: "Create link" }))).toBe(false);
    expect(screen.getByRole("button", { name: "Revoke" })).toBeTruthy();
  });
  it("shows a Viewer the live links with nothing to press", () => {
    answers.byUrl["/api/designs/d1/shares"] = shares;
    draw(at("viewer"), <DesignShareDialog designId="d1" scope={{ kind: "product", id: "p1" }} version={3} onClose={() => {}} />);
    expect(screen.getByText(/Version 3/)).toBeTruthy();
    expect(disabled(screen.getByRole("button", { name: "Create link" }))).toBe(true);
    expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  });
});

describe("a product's credential (DELETE /api/products/[id]/credentials/[credentialId], admin)", () => {
  const credential: CredentialView = { id: "cr1", envVar: "KUBECONFIG", jobs: ["do"], todos: [], writtenAt: "2026-10-20T10:00:00.000Z", createdAt: "2026-10-01T10:00:00.000Z", retiredAt: null, retired: false };
  const dialog = () => <CredentialDialog base="/api/products/p1/credentials" mode={{ kind: "remove", credential }} onClose={() => {}} onSaved={() => {}} />;
  it("lets an Admin remove it", () => {
    draw(at("admin"), dialog());
    expect(disabled(screen.getByRole("button", { name: "Remove" }))).toBe(false);
  });
  it.each(["viewer", "member"] as const)("gives a %s nothing to press", (role) => {
    draw(at(role), dialog());
    expect(disabled(screen.getByRole("button", { name: "Remove" }))).toBe(true);
  });
});

describe("an account's budgets (PATCH /api/accounts/[id], adminAll)", () => {
  const account = {
    id: "a1",
    name: "Fixture API",
    provider: "anthropic",
    holder: null,
    budgets: { daily: 50, weekly: null, monthly: 1000 },
    clients: [{ id: "c1", name: "Fixture client", slug: "fixture-client" }],
    products: [],
    inheriting: [],
  } as unknown as AccountWithClients;
  it("lets an Admin at All clients save them", async () => {
    draw(atAll("admin"), <BudgetsDialog account={account} onClose={() => {}} onSaved={() => {}} />);
    await act(async () => {});
    expect(disabled(screen.getByRole("button", { name: "Save" }))).toBe(false);
  });
  it("shows anyone else each budget in a disabled field", async () => {
    draw(atClient("admin"), <BudgetsDialog account={account} onClose={() => {}} onSaved={() => {}} />);
    await act(async () => {});
    expect((screen.getByDisplayValue("1000") as HTMLInputElement).disabled).toBe(true);
    expect(disabled(screen.getByRole("button", { name: "Save" }))).toBe(true);
  });
});
