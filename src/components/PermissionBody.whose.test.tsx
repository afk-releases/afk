// @vitest-environment jsdom
//
// AFK-14591. A Delivery's reasons in the Inbox say *you* only to a reader
// who may approve it, read from the gate `ApprovalLines` reads, and name its
// group by its Inbox label to anyone else: a Member who opens it under
// Others', and anyone while the gate is unread or its read failed. On a Mac,
// whose one person approves everything, they read as before.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DELIVERY_TOOL } from "@/lib/transcript";

// The gate's read as a test sets it: a Production approver's, a Member's, a Mac's, held (null) or failed.
const read: { gate: Record<string, unknown> | null; failure: string | null } = { gate: null, failure: null };

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: read.failure === null ? read.gate : null, failure: read.failure, missing: false, setData: () => {}, refresh: () => {} }),
  useDelayed: () => true,
}));

const { PermissionBody } = await import("./PermissionBody");

afterEach(() => {
  cleanup();
  read.gate = null;
  read.failure = null;
});

const gate = (over: Record<string, unknown>) => ({ hub: true, scope: "Acme", group: "production", needed: 1, approvers: [{ id: "p1", name: "Sam Example" }], approvals: [], you: null, ...over });
const APPROVER = gate({ you: { id: "p1", name: "Sam Example", as: { asRole: "Production approver", asSource: "Acme SSO" }, approved: false } });
const MEMBER = gate({ you: { id: "p2", name: "Jo Acme", as: null, approved: false } });
const MAC = gate({ hub: false });

const card = (over: Record<string, unknown> = {}) => ({
  kind: "delivery",
  product: "Acme",
  target: "prd",
  version: "0123456789abcdef0123456789abcdef01234567",
  changeSet: "~ azurerm_kubernetes_cluster.hub",
  what: "the hub's Terraform at 0123456",
  ...over,
});

// Every reason the card can give, one line each; the kept change stored once as keptChanges words it now, and one stored before.
const EVERY = card({
  deletes: ["prd would delete PersistentVolumeClaim/data-web-0 in acme, which holds data"],
  kept: ["prd would add Service/afk-ingress in acme, which the chain keeps for a Production approver's approval (kind Service)", "prd would add Service/old in acme, which the chain keeps for your approval (kind Service)"],
  destructive: ["aws_db_instance.main in acme/prd is destructive"],
  dangers: ["acme/prd: a NetworkPolicy, which carries the fence"],
  restarts: ["StatefulSet/openbao in openbao restarts a data store"],
  requests: ["Deployment/web in acme raises its memory request"],
});

const says = () => [...document.querySelectorAll("p")].map((p) => p.textContent);
const items = () => screen.getAllByRole("listitem").map((li) => li.textContent);

describe("whom a Delivery's reasons name (AFK-14591)", () => {
  it("says you to a Production approver, the gate recording their approval, and to a Mac's one person", () => {
    for (const g of [APPROVER, MAC]) {
      read.gate = g;
      render(<PermissionBody toolName={DELIVERY_TOOL} input={EVERY} gateKey="live:s1:r1" />);
      expect(says()).toEqual(
        expect.arrayContaining([
          "The Ops policy keeps for you a delete of something that holds data, and this change set makes one:",
          "The delivery chain keeps changes to these for your approval, and this change set makes one:",
          "The Ops policy reserves to you a change set that destroys something, and this one does:",
          "This change set carries a Delivery danger, which the Security standard reserves to you:",
          "The Ops policy reserves to you a restart of a data store that staging didn't show, and this change set makes one:",
          "A raised CPU or memory request needs your approval, since staging's room says nothing of production's, and this change set makes one:",
        ]),
      );
      expect(items()).toContain("prd would add Service/afk-ingress in acme, which the chain keeps for your approval (kind Service)");
      expect(items()).toContain("prd would add Service/old in acme, which the chain keeps for your approval (kind Service)");
      cleanup();
    }
  });

  it("names the Production approvers to a Member, and says you nowhere", () => {
    read.gate = MEMBER;
    const { container } = render(<PermissionBody toolName={DELIVERY_TOOL} input={EVERY} gateKey="live:s1:r1" />);
    expect(says()).toEqual(
      expect.arrayContaining([
        "The Ops policy keeps for the Production approvers a delete of something that holds data, and this change set makes one:",
        "The delivery chain keeps changes to these for the Production approvers' approval, and this change set makes one:",
        "The Ops policy reserves to the Production approvers a change set that destroys something, and this one does:",
        "This change set carries a Delivery danger, which the Security standard reserves to the Production approvers:",
        "The Ops policy reserves to the Production approvers a restart of a data store that staging didn't show, and this change set makes one:",
        "A raised CPU or memory request needs the Production approvers' approval, since staging's room says nothing of production's, and this change set makes one:",
      ]),
    );
    // Both kept lines, the one stored before as well, name the group.
    expect(items().filter((l) => l.includes("Service/"))).toEqual([
      "prd would add Service/afk-ingress in acme, which the chain keeps for the Production approvers' approval (kind Service)",
      "prd would add Service/old in acme, which the chain keeps for the Production approvers' approval (kind Service)",
    ]);
    expect(container.textContent).not.toMatch(/\byou\b|\byour\b/);
  });

  it("names the group on a rollback and on a target the policy reserves", () => {
    read.gate = MEMBER;
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ rollback: ["aws_db_instance.main in acme/prd is destructive"] })} gateKey="card:q1" />);
    expect(screen.getByText("The Security standard reserves to the Production approvers a rollback that destroys something or carries a Delivery danger, and this one does:")).toBeTruthy();
    cleanup();
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card()} gateKey="card:q1" />);
    expect(screen.getByText(/^The Ops policy reserves this target to the Production approvers\. Yes runs/)).toBeTruthy();
    cleanup();
    read.gate = APPROVER;
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card()} gateKey="card:q1" />);
    expect(screen.getByText(/^The Ops policy reserves this target to you\. Yes runs/)).toBeTruthy();
  });

  it("never says you while the gate is unread or its read failed", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card()} gateKey="card:q1" />);
    expect(screen.getByText(/^The Ops policy reserves this target to the Production approvers\./)).toBeTruthy();
    cleanup();
    read.failure = "afk didn't answer in time (HTTP 504).";
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card()} gateKey="card:q1" />);
    expect(screen.getByText(/^The Ops policy reserves this target to the Production approvers\./)).toBeTruthy();
  });
});
