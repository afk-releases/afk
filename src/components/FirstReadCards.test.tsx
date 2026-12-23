// @vitest-environment jsdom
//
// AFK-9051. Cards every visit draws stand before their read answers: each
// card's head with Loading… while its first read is out, and the shared
// line, named by the card, where that read failed. The stage, the Architect
// page and Relationships alone on an Overview draw a line with no head.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/domain/products";

const read = vi.hoisted(() => ({ failure: null as string | null }));
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: null, failure: read.failure, refresh: () => {} }),
  // Loading's 200 ms wait passes at once.
  useDelayed: () => true,
}));
vi.mock("./useWrite", () => ({ useWrite: () => null }));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "person-1", name: "Example Person" }) }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));

const { default: AllowListCard, ClientAllowListCard } = await import("./AllowListCard");
const { default: ReachCards } = await import("./ReachCards");
const { default: GuardrailCard } = await import("./GuardrailCard");
const { default: VulnerabilitiesCard } = await import("./VulnerabilitiesCard");
const { default: TranscriptReviewCard } = await import("./TranscriptReviewCard");
const { DeliveryLeadDayCard, DeliveryLeadNotice } = await import("./DeliveryLeadCards");
const { ArchitectBeforeBaseline, ArchitectNotice, ArchitectPageDrawing, RelationshipsCard } = await import("./ArchitectCards");
const { default: Stage } = await import("./Stage");

afterEach(() => {
  cleanup();
  read.failure = null;
});

const FAILED = "afk couldn't be reached.";
const product = { id: "p1", name: "Fixture shop", slug: "fixture-shop" } as Product;

/** Each card drawn on every visit, by the head it stands with, and where two share a head, which it is. */
const CARDS: [string, () => React.ReactElement, string?][] = [
  ["Allow-list", () => <AllowListCard product={product} clientHref="/p/fixture-shop/settings/client#allow-list" />],
  ["Allow-list", () => <ClientAllowListCard client={{ id: "c1", name: "Fixture client" }} />, "A client's Allow-list"],
  ["Guardrail changes", () => <GuardrailCard productId="p1" />],
  ["Vulnerability monitor", () => <VulnerabilitiesCard productId="p1" />],
  ["Transcript review", () => <TranscriptReviewCard productId="p1" />],
  ["Last day", () => <DeliveryLeadDayCard productId="p1" productSlug="fixture-shop" />],
];

function expectFailedLine(name: string) {
  const line = screen.getByText(`${name} couldn't be read. ${FAILED}`);
  expect(line.getAttribute("role")).toBe("status");
  expect(line.className).toContain("text-muted-foreground");
}

describe("a card every visit draws, before its read answers", () => {
  for (const [head, card, which = head] of CARDS) {
    it(`${which} shows its head with Loading… while the read is out`, () => {
      render(card());
      expect(screen.getByRole("heading", { name: head })).toBeTruthy();
      expect(screen.getByText("Loading…")).toBeTruthy();
    });

    it(`${which} shows its head with the shared line where the first read failed`, () => {
      read.failure = FAILED;
      render(card());
      expect(screen.getByRole("heading", { name: head })).toBeTruthy();
      expectFailedLine(head);
      expect(screen.queryByText("Loading…")).toBeNull();
    });
  }

  it("a client's reach shows Grants and Reads by afk, not Products' reach, while the read is out", () => {
    render(<ReachCards clientId="c1" clientName="Fixture client" />);
    expect(screen.getByRole("heading", { name: "Grants" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Reads by afk" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Products’ reach" })).toBeNull();
    expect(screen.getAllByText("Loading…")).toHaveLength(2);
  });

  it("a client's reach shows the shared line under each of its two heads where the first read failed", () => {
    read.failure = FAILED;
    render(<ReachCards clientId="c1" clientName="Fixture client" />);
    expectFailedLine("Grants");
    expectFailedLine("Reads by afk");
    expect(screen.queryByRole("heading", { name: "Products’ reach" })).toBeNull();
  });

  it("the Delivery lead's notice stays away while Last day's line stands for the read", () => {
    render(<DeliveryLeadNotice productId="p1" productSlug="fixture-shop" />);
    expect(document.body.textContent).toBe("");
  });
});

describe("the stage, before /decks answers", () => {
  it("reads Loading…", () => {
    render(<Stage productId="p1" />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("No kick-off prepared yet.")).toBeNull();
  });

  it("names the kick-off where the first read failed", () => {
    read.failure = FAILED;
    render(<Stage productId="p1" />);
    expectFailedLine("The kick-off");
  });
});

describe("the Architect page, before its read answers", () => {
  const page = () => (
    <>
      <ArchitectNotice productId="p1" productSlug="fixture-shop" productName="Fixture shop" />
      <ArchitectPageDrawing productId="p1" productSlug="fixture-shop" productName="Fixture shop" intro="It keeps the product's shape." onOpenDoc={() => {}} />
      <RelationshipsCard productId="p1" productName="Fixture shop" />
      <ArchitectBeforeBaseline productId="p1" productName="Fixture shop" does={["Draws the architecture."]} />
    </>
  );

  it("reads one Loading… where its cards go, with no head", () => {
    render(page());
    expect(screen.getAllByText("Loading…")).toHaveLength(1);
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("says once that the architecture couldn't be read where the first read failed", () => {
    read.failure = FAILED;
    render(page());
    expectFailedLine("The architecture");
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });
});

describe("Relationships alone on an unmanaged product's Overview", () => {
  it("draws nothing while the read is out, since it shows only once an Architecture is accepted", () => {
    render(<RelationshipsCard productId="p1" productName="Fixture shop" alone />);
    expect(document.body.textContent).toBe("");
  });

  it("stands the shared line where the card goes, with no head, where the first read failed", () => {
    read.failure = FAILED;
    render(<RelationshipsCard productId="p1" productName="Fixture shop" alone />);
    expectFailedLine("Relationships");
    expect(screen.queryByRole("heading")).toBeNull();
  });
});
