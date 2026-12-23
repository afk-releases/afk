// @vitest-environment jsdom
//
// AFK-14736. Publish to Confluence… and Send for review… sit side by side on
// an artefact's page and read through one shared cache: a send re-reads the
// publish view, so the press appears after a first send with no reload, and
// a later send's newer version is the one the publish dialog names. A new
// version written, sent or not, re-reads it too (AFK-14935).

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import type { ArtefactPublishView } from "./ArtefactPublish";
import { SightProvider } from "./SightProvider";

// The review dialog's own sends are ArtefactReviewDialog.test.tsx's: here it
// only reports a send, as each of its presses does once the write lands.
vi.mock("./ArtefactReviewDialog", () => ({
  reviewsOf: (docId: string) => `/api/docs/${encodeURIComponent(docId)}/reviews`,
  default: ({ onSent }: { onSent: () => void }) => (
    <button type="button" onClick={onSent}>
      Sent
    </button>
  ),
}));

// Fetched once, out of the live channel: nothing but a send reads again.
vi.mock("@/lib/live-client", () => ({ useLive: () => true, liveConnected: () => true, watchLive: () => () => {} }));

const { forgetKept } = await import("@/lib/client-data");
const { SendForReviewPress } = await import("./ArtefactReview");
const { PublishPress } = await import("./ArtefactPublish");

const ARCH = { space: "ARCH", parent: "123456" };
const notSent: ArtefactPublishView = { place: ARCH, target: null, published: null, refusal: null, publishing: false, use: true, edit: null, pageRead: null };
const sentAt = (version: number): ArtefactPublishView => ({ ...notSent, target: { version, title: "High-level design", place: ARCH, draw: [] } });

let publish: ArtefactPublishView = notSent;
const reads: string[] = [];

beforeEach(() => {
  publish = notSent;
  reads.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      reads.push(url);
      const body = url.includes("/publish") ? publish : { version: 1, fences: [], shares: [], review: null };
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
});

afterEach(() => {
  cleanup();
  forgetKept();
  vi.unstubAllGlobals();
});

const admin: Sight = { all: null, clients: {}, products: { p1: "admin" } } as Sight;
const page = () =>
  render(
    <SightProvider sight={admin}>
      <SendForReviewPress docId="a1" productId="p1" />
      <PublishPress docId="a1" productId="p1" />
    </SightProvider>,
  );

/** A send through the press's dialog, as the review dialog reports one. */
async function send() {
  fireEvent.click(screen.getByRole("button", { name: "Send for review" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Sent" })));
}

describe("Publish to Confluence… after a send (AFK-14736)", () => {
  it("appears once a first version is sent for review, with no remount", async () => {
    const { container } = page();
    await waitFor(() => expect(reads).toContain("/api/docs/a1/publish"));
    const row = container.firstChild;
    expect(screen.queryByRole("button", { name: "Publish to Confluence" })).toBeNull();
    publish = sentAt(1);
    await send();
    await waitFor(() => expect(screen.getByRole("button", { name: "Publish to Confluence" })).toBeTruthy());
    expect(container.firstChild).toBe(row);
  });

  it("names the newer version in the dialog after a later send", async () => {
    publish = sentAt(1);
    page();
    await waitFor(() => expect(screen.getByRole("button", { name: "Publish to Confluence" })).toBeTruthy());
    publish = sentAt(2);
    await send();
    await waitFor(() => expect(reads.filter((r) => r === "/api/docs/a1/publish")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Publish to Confluence" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Publish version 2 to Confluence" })).toBeTruthy());
  });
});

describe("Publish to Confluence… after a version is written (AFK-14935)", () => {
  const pressAt = (at: string) => (
    <SightProvider sight={admin}>
      <PublishPress docId="a1" productId="p1" at={at} />
    </SightProvider>
  );

  it("appears once a new version is written, unsent, with no reload", async () => {
    const { rerender } = render(pressAt("2026-12-23T10:00:00.000Z"));
    await waitFor(() => expect(reads).toEqual(["/api/docs/a1/publish"]));
    expect(screen.queryByRole("button", { name: "Publish to Confluence" })).toBeNull();
    publish = sentAt(2);
    rerender(pressAt("2026-12-23T10:05:00.000Z"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Publish to Confluence" })).toBeTruthy());
    expect(reads).toEqual(["/api/docs/a1/publish", "/api/docs/a1/publish"]);
  });
});
