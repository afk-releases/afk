// @vitest-environment jsdom
//
// AFK-2034. A Member reaches the managers' pages, and is drawn none of the
// Admin's writes there enabled: no Switch on or off, and the pass schedule,
// the guardrail hold and the
// transcript sample each still show what they hold, with nothing to press.
// What a Member may do there (Run now, Pick now) stays. Each control reads
// its route's need through `useWrite`.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/domain/products";
import type { ProductDetail } from "@/lib/domain/route-contracts";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";

const page = vi.hoisted(() => ({ rolesOn: [] as string[] }));

const product = () =>
  ({
    id: "p1",
    name: "Fixture product",
    slug: "fixture",
    rolesOn: page.rolesOn,
    repos: [{ name: "fixture", lastArchPassCommit: "abc1234" }],
    archPassIntervalDays: 5,
    archPassIntervalCommits: 200,
    uxPassIntervalDays: null,
    securityPassIntervalDays: 7,
    lastArchPassAt: "2026-10-20T08:00:00.000Z",
    lastUxPassAt: null,
    lastSecurityPassAt: "2026-10-18T08:00:00.000Z",
  }) as unknown as Product;

const guardrails = { hold: true, recent: [], widenings: [] };
const review = { state: null, samplePct: 10, tally: [], picks: [] };

const mutate = vi.fn(async (..._args: unknown[]) => ({ ok: true, status: 200, data: {} }));
vi.mock("@/lib/client-data", () => ({
  useDetail: (endpoint: string) => ({
    data: endpoint.endsWith("/guardrails")
      ? guardrails
      : endpoint.endsWith("/transcript-review")
        ? review
        : endpoint.endsWith("/managers/sessions")
          ? { roles: [] }
          : ({ product: product(), commitsSinceArchPass: 42 } as unknown as ProductDetail),
    missing: false,
    refresh: async () => {},
  }),
  useDoc: () => ({ doc: null, docLoading: false, selectedDocId: null, setSelectedDocId: () => {} }),
  useUrlState: () => [null, () => {}],
  mutate: (...args: unknown[]) => mutate(...args),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => "/p/fixture/security-lead",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("./StatusProvider", () => ({ useStatusRefresh: () => () => {} }));
vi.mock("./PageHeader", () => ({
  default: ({ title, meta, controls }: { title: string; meta?: React.ReactNode; controls?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
      {controls}
    </header>
  ),
}));
vi.mock("./TabTitle", () => ({ default: () => null, TAB_RANK: { doc: 1 } }));
vi.mock("./VulnerabilitiesCard", () => ({ default: () => <p>Vulnerabilities</p> }));
// A role's place is heavy and live; its stand-in draws the slots the page fills.
vi.mock("./RoleTab", async (original) => ({
  ...(await original<typeof import("./RoleTab")>()),
  default: ({ afterSessions }: { afterSessions?: React.ReactNode }) => <div>{afterSessions}</div>,
}));
vi.mock("./DeliveryLeadCards", () => ({ DeliveryLeadDayCard: () => null, DeliveryLeadNotice: () => null }));

const { default: ManagerView } = await import("./ManagerView");
const { default: GuardrailCard } = await import("./GuardrailCard");
const { default: TranscriptReviewCard } = await import("./TranscriptReviewCard");
const { PassScheduleCard } = await import("./PassCards");

/** Each control, a button or a switch, by its accessible name. */
const controls = (name: string) => [...screen.queryAllByRole("button", { name }), ...screen.queryAllByRole("switch", { name })];

/** A button is disabled; a switch, which is no form element, says so by its aria-disabled. */
const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true";

const as = (role: "viewer" | "member" | "admin"): Sight => ({ all: null, clients: {}, products: { p1: role } });

beforeEach(() => {
  mutate.mockClear();
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function cards(role: "member" | "admin") {
  render(
    <SightProvider sight={as(role)}>
      <PassScheduleCard product={product()} pass="architecture" commitsSinceArchPass={42} onChanged={() => {}} onRunPass={() => {}} runPassBusy={null} />
      <GuardrailCard productId="p1" />
      <TranscriptReviewCard productId="p1" />
    </SightProvider>,
  );
}

/** The controls a Member was drawn and the gate refused (AFK-2034), the demo schedule's gone with it (AFK-1955). */
const SETTINGS = [
  "Lower the days between passes",
  "Raise the days between passes",
  "Lower the commits between passes",
  "Raise the commits between passes",
  "Hold guardrail changes",
  "Sample less",
  "Sample more",
];

describe("a Member on the managers' pages", () => {
  it("is drawn none of the Admin's settings enabled, and reads what each holds", () => {
    cards("member");
    for (const name of SETTINGS) {
      expect(controls(name), name).toHaveLength(1);
      expect(disabled(controls(name)[0]), name).toBe(true);
    }
    expect(screen.getByText("5d")).toBeTruthy();
    expect(screen.getByText("200 commits")).toBeTruthy();
    expect(screen.getByText("10%")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Hold guardrail changes" }).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps what is a Member's: Run now and Pick now", () => {
    cards("member");
    expect(screen.getByRole("button", { name: "Run now" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pick now" })).toBeTruthy();
  });

  it("is offered no Switch on or Switch off", () => {
    page.rolesOn = [];
    const { unmount } = render(
      <SightProvider sight={as("member")}>
        <ManagerView productId="p1" role="tech_lead" />
      </SightProvider>,
    );
    expect(screen.queryByRole("button", { name: /Switch on/ })).toBeNull();
    unmount();
    page.rolesOn = ["security_lead"];
    render(
      <SightProvider sight={as("member")}>
        <ManagerView productId="p1" role="security_lead" />
      </SightProvider>,
    );
    expect(screen.getByText("On")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Switch off" })).toBeNull();
  });
});

describe("an Admin on the managers' pages", () => {
  it("is drawn each of them enabled", () => {
    cards("admin");
    for (const name of SETTINGS.filter((n) => n !== "Lower the days between passes")) {
      expect(controls(name), name).toHaveLength(1);
      expect(disabled(controls(name)[0]), name).toBe(false);
    }
  });

  it("is offered Switch off", () => {
    page.rolesOn = ["security_lead"];
    render(
      <SightProvider sight={as("admin")}>
        <ManagerView productId="p1" role="security_lead" />
      </SightProvider>,
    );
    expect(screen.getByRole("button", { name: "Switch off" })).toBeTruthy();
  });
});
