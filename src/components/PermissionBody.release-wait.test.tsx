// @vitest-environment jsdom
//
// AFK-14846. A Delivery item that holds afk's next release says so in its
// pane in the Inbox, directly above Unblocks, from the gate's read; the
// same card in the session's own transcript, drawn from the same gate,
// leaves it out.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DELIVERY_TOOL } from "@/lib/transcript";
import { sinceWords } from "@/lib/moment-words";

const read: { gate: Record<string, unknown> | null } = { gate: null };

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: read.gate, failure: null, missing: false, setData: () => {}, refresh: () => {} }),
  useDelayed: () => true,
}));

const { PermissionBody, InInboxPane } = await import("./PermissionBody");

afterEach(() => {
  cleanup();
  read.gate = null;
});

const SINCE = new Date(Date.now() - 2 * 3_600_000).toISOString();
const gate = (over: Record<string, unknown> = {}) => ({ hub: true, scope: "Acme", group: "production", needed: 1, approvers: [], approvals: [], you: null, ...over });
const ITEM = {
  kind: "delivery",
  product: "afk",
  target: "hub-infra",
  version: "d115556" + "0".repeat(33),
  changeSet: "~ azurerm_network_security_rule.ssh",
  what: "closes port 22",
  waiting: [{ ref: "AFK-13699", title: "A sitting" }],
};
const LINE = `afk's next release has waited on this since ${sinceWords(SINCE)}; staging takes no new build until it's answered.`;

const lines = () => [...document.querySelectorAll("p")].map((p) => p.textContent);

describe("a Delivery holding afk's next release (AFK-14846)", () => {
  it("says so in the Inbox pane, as a muted line directly above Unblocks", () => {
    read.gate = gate({ releaseSince: SINCE });
    render(
      <InInboxPane.Provider value={true}>
        <PermissionBody toolName={DELIVERY_TOOL} input={ITEM} gateKey="card:q1" />
      </InInboxPane.Provider>,
    );
    const line = [...document.querySelectorAll("p")].find((p) => p.textContent === LINE)!;
    expect(line.className).toContain("text-2xs");
    expect(line.className).toContain("text-muted-foreground");
    expect(line.nextElementSibling?.textContent).toMatch(/^Unblocks/);
  });

  it("leaves it out of the session's own transcript, read from the same gate", () => {
    read.gate = gate({ releaseSince: SINCE });
    render(<PermissionBody toolName={DELIVERY_TOOL} input={ITEM} gateKey="card:q1" />);
    expect(lines()).not.toContain(LINE);
    expect(document.body.textContent).not.toContain("next release");
  });

  it("names the release whose promotion it holds and the place it waits to reach, where the gate says so (AFK-15253)", () => {
    const sha = "1a2b3c4" + "0".repeat(33);
    for (const [rung, place] of [["production", "production"], ["released", "the release channel"], [null, "the next place"]] as const) {
      read.gate = gate({ releaseSince: SINCE, releasePromotion: { repo: "afk", sha, rung } });
      render(
        <InInboxPane.Provider value={true}>
          <PermissionBody toolName={DELIVERY_TOOL} input={ITEM} gateKey="card:q1" />
        </InInboxPane.Provider>,
      );
      expect(lines()).toContain(`afk 1a2b3c4 has waited on this since ${sinceWords(SINCE)} to go from staging to ${place}; staging takes no new build while it waits.`);
      expect(lines()).not.toContain(LINE);
      cleanup();
    }
  });

  it("says nothing in the pane where the gate names no wait, as once the item is answered", () => {
    read.gate = gate();
    render(
      <InInboxPane.Provider value={true}>
        <PermissionBody toolName={DELIVERY_TOOL} input={ITEM} gateKey="card:q1" />
      </InInboxPane.Provider>,
    );
    expect(document.body.textContent).not.toContain("next release");
  });
});
