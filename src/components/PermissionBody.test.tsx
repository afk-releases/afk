// @vitest-environment jsdom
//
// AFK-1925. The user's card for a delivery the Ops policy reserves to them
// lists who waits on it, with the Inbox's *Unblocks* list, and says nothing
// of waiters where none wait.
//
// AFK-2028. A signed document's edit card, and a session's Edit card, show
// every line of the edit: a clipped line is one accepted unread.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DELIVERY_TOOL, OPS_POLICY_TOOL, UPSTREAM_ISSUE_CARD } from "@/lib/transcript";
import { EditDiff, PermissionBody, permissionFooter, permissionHeader } from "./PermissionBody";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const card = (over: Record<string, unknown> = {}) => ({
  kind: "delivery",
  product: "Acme",
  target: "hub-infra",
  version: "0123456789abcdef0123456789abcdef01234567",
  changeSet: "~ azurerm_kubernetes_cluster.hub",
  what: "the hub's Terraform at 0123456",
  ...over,
});

describe("several delivery chains' card (AFK-3125)", () => {
  it("shows every chain as it stands and as it would be", () => {
    const chains = [
      { action: "change", name: "hub", current: ["hub: verdicts"], proposed: ["hub: verified, range"] },
      { action: "declare", name: "cells", current: null, proposed: ["cells: soak"] },
    ];
    render(<PermissionBody toolName={DELIVERY_TOOL} input={{ kind: "chains", product: "Acme", chains }} />);
    expect(screen.getByText("Delivery chains")).toBeTruthy();
    expect(screen.getByText("hub: verdicts")).toBeTruthy();
    expect(screen.getByText("hub: verified, range")).toBeTruthy();
    expect(screen.getByText("cells: soak")).toBeTruthy();
    expect(screen.getByText(/One Accept writes every chain here/).textContent).not.toMatch(/removed/);
  });

  it("draws a removed chain struck through, then Removed, and says how its targets are judged (AFK-7334)", async () => {
    const chains = [
      { action: "remove", name: "a", current: ["a: a-stg → a-prd (soak)"], proposed: null },
      { action: "remove", name: "b", current: ["b: b-stg → b-prd (soak)"], proposed: null },
      { action: "remove", name: "c", current: ["c: c-stg → c-prd (window)"], proposed: null },
    ];
    const { container } = render(
      <>
        <p>{permissionHeader(DELIVERY_TOOL, { kind: "chains", product: "Acme", chains })}</p>
        <PermissionBody toolName={DELIVERY_TOOL} input={{ kind: "chains", product: "Acme", chains }} />
      </>,
    );
    expect(screen.getByText("Change 3 delivery chains on Acme?")).toBeTruthy();
    for (const line of ["a: a-stg → a-prd (soak)", "b: b-stg → b-prd (soak)", "c: c-stg → c-prd (window)"]) expect(screen.getByText(line).className).toMatch(/line-through/);
    expect(screen.getAllByText("Removed")).toHaveLength(3);
    const footnote = screen.getByText(/One Accept writes every chain here/).textContent!;
    expect(footnote).toMatch(/The removed chains’ targets are judged as targets in no chain are/);
    expect(footnote).not.toMatch(/main’s head/);
    await expectAccessible(container, "the several chains card with removals");
  });
});

describe("a push branch's card (AFK-10294)", () => {
  const input = (over: Record<string, unknown>) => ({ kind: "push-branch", product: "Acme", repo: "api", current: null, proposed: "afk/line", action: "set", ...over });
  const drawn = (over: Record<string, unknown>) =>
    render(
      <>
        <p>{permissionHeader(DELIVERY_TOOL, input(over))}</p>
        <PermissionBody toolName={DELIVERY_TOOL} input={input(over)} />
      </>,
    );

  it("asks to push the repo to a branch of its own, and says afk never writes main there", async () => {
    const { container } = drawn({});
    expect(container.querySelector("p")!.textContent).toBe("Push api to a branch of its own instead of main on Acme?");
    expect(screen.getByText("Push branch")).toBeTruthy();
    expect(screen.getByText("afk/line").className).not.toMatch(/line-through/);
    expect(container.querySelectorAll("pre")).toHaveLength(1);
    expect(screen.getByText("afk pushes each landing to this branch on the git of record instead of main, and never writes main there. Deliveries are unchanged.")).toBeTruthy();
    await expectAccessible(container, "the push branch card");
  });

  it("asks to move it, showing both branches", () => {
    const { container } = drawn({ action: "change", current: "afk/old" });
    expect(container.querySelector("p")!.textContent).toBe("Move the branch afk pushes api to on Acme?");
    expect(screen.getByText("afk/old").className).toMatch(/line-through/);
    expect(screen.getByText("afk/line").className).not.toMatch(/line-through/);
  });

  it("asks to push main again, and says landings stop where main there has commits afk's lacks", () => {
    const { container } = drawn({ action: "remove", current: "afk/line", proposed: null });
    expect(container.querySelector("p")!.textContent).toBe("Push api to main again on Acme?");
    expect(screen.getByText("afk pushes each landing to main on the git of record again. If main there has commits afk's main lacks, landings stop until they're brought in.")).toBeTruthy();
  });

  it("says a remote's landings push main to the repo's push branch there", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={{ kind: "remote", action: "set", product: "Acme", repo: "api", current: null, proposed: "https://git.example/acme/api.git", pushBranch: "afk/line" }} />);
    expect(screen.getByText(/^Every landing on this repo pushes main to afk\/line here from afk's server\./)).toBeTruthy();
  });
});

describe("a pull-request mode's card (AFK-10411)", () => {
  const MODE = "merge by rebase once the repo's rules and every check on it pass";
  const input = (over: Record<string, unknown>) => ({ kind: "pull-requests", product: "Acme", repo: "api", current: null, proposed: MODE, method: "rebase", action: "set", ...over });
  const drawn = (over: Record<string, unknown>) =>
    render(
      <>
        <p>{permissionHeader(DELIVERY_TOOL, input(over))}</p>
        <PermissionBody toolName={DELIVERY_TOOL} input={input(over)} />
      </>,
    );

  it("asks to land the repo through pull requests, and says afk never pushes main there", async () => {
    const { container } = drawn({});
    expect(container.querySelector("p")!.textContent).toBe("Land api through pull requests on Acme?");
    expect(screen.getByText("Pull requests")).toBeTruthy();
    expect(screen.getByText(MODE).className).not.toMatch(/line-through/);
    expect(container.querySelectorAll("pre")).toHaveLength(1);
    expect(screen.getByText("Each landing opens a pull request on GitHub, and afk merges it by rebase once the repo's rules and every check on it pass. afk never pushes main there. afk follows main there, other people's commits included, and lists the commits it didn't land.")).toBeTruthy();
    await expectAccessible(container, "the pull requests card");
  });

  it("says when afk merges under rules and through auto-merge (AFK-10417)", () => {
    drawn({ merge: "rules", proposed: "merge by rebase as soon as the repo's rules allow, whatever checks they don't require" });
    expect(screen.getByText("Each landing opens a pull request on GitHub, and afk merges it by rebase as soon as the repo's rules allow, whatever checks they don't require. afk never pushes main there. afk follows main there, other people's commits included, and lists the commits it didn't land.")).toBeTruthy();
    cleanup();
    drawn({ merge: "auto", proposed: "merge through GitHub's auto-merge, by rebase, once the repo's rules allow" });
    expect(screen.getByText("Each landing opens a pull request on GitHub, and afk merges it through GitHub's auto-merge, by rebase, once the repo's rules allow. afk never pushes main there. afk follows main there, other people's commits included, and lists the commits it didn't land.")).toBeTruthy();
  });

  it("says afk merges by squash or by a merge commit (AFK-10416)", () => {
    drawn({ method: "squash", proposed: "merge by squash once the repo's rules and every check on it pass" });
    expect(screen.getByText("Each landing opens a pull request on GitHub, and afk merges it by squash once the repo's rules and every check on it pass. afk never pushes main there. afk follows main there, other people's commits included, and lists the commits it didn't land.")).toBeTruthy();
    cleanup();
    drawn({ method: "merge", proposed: "merge by merge commit once the repo's rules and every check on it pass" });
    expect(screen.getByText("Each landing opens a pull request on GitHub, and afk merges it by merge commit once the repo's rules and every check on it pass. afk never pushes main there. afk follows main there, other people's commits included, and lists the commits it didn't land.")).toBeTruthy();
  });

  it("asks to change how afk merges, showing both", () => {
    const { container } = drawn({ action: "change", current: "an older way" });
    expect(container.querySelector("p")!.textContent).toBe("Change how afk merges api\u2019s pull requests on Acme?");
    expect(screen.getByText("an older way").className).toMatch(/line-through/);
  });

  it("asks to land straight onto main again, and says landings stop where main there has commits afk's lacks", () => {
    const { container } = drawn({ action: "remove", current: MODE, proposed: null });
    expect(container.querySelector("p")!.textContent).toBe("Land api straight onto main again on Acme?");
    expect(screen.getByText("afk pushes each landing to main on GitHub again. If main there has commits afk's main lacks, landings stop until they're brought in.")).toBeTruthy();
  });

  it("says a remote's landings open pull requests there", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={{ kind: "remote", action: "set", product: "Acme", repo: "api", current: null, proposed: "https://github.com/acme/api.git", pullRequests: true }} />);
    expect(screen.getByText(/^Every landing on this repo opens a pull request here from afk's server, and afk merges it under the repo's rules\./)).toBeTruthy();
  });
});

describe("several delivery targets' card (AFK-7228)", () => {
  it("shows each target under its name, as it stands and as it would be, a removed one as Removed", async () => {
    const targets = [
      { action: "declare", name: "stg-2", current: null, proposed: ["terraform acme/stg-2"] },
      { action: "change", name: "prd", current: ["terraform acme/prd-old"], proposed: ["terraform acme/prd"] },
      { action: "remove", name: "old", current: ["terraform acme/old"], proposed: null },
    ];
    const { container } = render(
      <>
        <p>{permissionHeader(DELIVERY_TOOL, { kind: "targets", product: "Acme", targets })}</p>
        <PermissionBody toolName={DELIVERY_TOOL} input={{ kind: "targets", product: "Acme", targets }} />
      </>,
    );
    expect(screen.getByText("Change 3 delivery targets on Acme?")).toBeTruthy();
    expect(screen.getByText("Delivery targets")).toBeTruthy();
    expect(screen.getByText("stg-2")).toBeTruthy();
    expect(screen.getByText("terraform acme/stg-2")).toBeTruthy();
    expect(screen.getByText("terraform acme/prd-old").className).toMatch(/line-through/);
    expect(screen.getByText("terraform acme/prd").className).not.toMatch(/line-through/);
    expect(screen.getByText("terraform acme/old").className).toMatch(/line-through/);
    expect(screen.getByText("Removed")).toBeTruthy();
    expect(screen.getByText(/One Accept writes every target here.*A removed target takes no more deliveries/)).toBeTruthy();
    await expectAccessible(container, "the several targets card");
  });

  it("says nothing of removal where the batch removes nothing", () => {
    const targets = [
      { action: "declare", name: "stg-2", current: null, proposed: ["terraform acme/stg-2"] },
      { action: "declare", name: "stg-3", current: null, proposed: ["terraform acme/stg-3"] },
    ];
    render(<PermissionBody toolName={DELIVERY_TOOL} input={{ kind: "targets", product: "Acme", targets }} />);
    expect(screen.getByText(/One Accept writes every target here/).textContent).not.toMatch(/removed/);
  });
});

describe("several delivery targets' places card (AFK-5506)", () => {
  it("shows every target's place as it stands and as it would be", () => {
    const places = [
      { name: "hub", current: null, proposed: "Acme's live, production, in group acme" },
      { name: "rehearsal", current: "A rehearsal, outside the ladder, in group acme", proposed: null },
    ];
    render(<PermissionBody toolName={DELIVERY_TOOL} input={{ kind: "places", product: "Acme", places }} />);
    expect(screen.getByText("Places")).toBeTruthy();
    expect(screen.getByText("Acme's live, production, in group acme")).toBeTruthy();
    expect(screen.getByText("A rehearsal, outside the ladder, in group acme")).toBeTruthy();
    expect(screen.getByText("No place")).toBeTruthy();
    expect(screen.getByText(/One Accept writes every place here/)).toBeTruthy();
  });
});

describe("a delivery's card", () => {
  it("lists the todos waiting on the delivery", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ waiting: [{ ref: "AFK-1", title: "Check the hub's node pool" }] })} />);
    expect(screen.getByText(/Unblocks · 1/)).toBeTruthy();
    expect(screen.getByText("Check the hub's node pool")).toBeTruthy();
  });

  it("lists nothing where nobody waits", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card()} />);
    expect(screen.queryByText(/Unblocks/)).toBeNull();
    expect(screen.getByText(/azurerm_kubernetes_cluster/)).toBeTruthy();
  });
});

describe("what watches a delivery's target (AFK-2879)", () => {
  it("names each watch where the target serves people", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ watched: ["afk's probe · x.example.com/health", "Grafana · Checkout rules"] })} />);
    expect(screen.getByText("Watched by: afk's probe · x.example.com/health, Grafana · Checkout rules")).toBeTruthy();
  });

  it("says nothing watches a serving target with no watch", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ watched: [] })} />);
    expect(screen.getByText("Nothing watches this place.")).toBeTruthy();
  });

  it("shows no line for a target that serves nobody", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card()} />);
    expect(screen.queryByText(/Watched by|Nothing watches/)).toBeNull();
  });
});

describe("a delivery whose saved plan matched its pinned list (AFK-7276)", () => {
  it("says the plan matches the changes pinned in the file, and that Yes applies that plan alone", async () => {
    const { container } = render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ pinned: { file: "terraform/bootstrap/expected-changes", lines: 4 } })} />);
    expect(screen.getByText("The plan matches the 4 changes pinned in terraform/bootstrap/expected-changes, and Yes applies that plan alone.")).toBeTruthy();
    await expectAccessible(container, "a pinned delivery's card");
  });

  it("counts one change as one, and says nothing where the target pins none", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ pinned: { file: "expected-changes", lines: 1 } })} />);
    expect(screen.getByText(/matches the 1 change pinned in expected-changes,/)).toBeTruthy();
    cleanup();
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card()} />);
    expect(screen.queryByText(/pinned in/)).toBeNull();
  });
});

describe("why a delivery's card went up (AFK-6372)", () => {
  const ROUTES = "acme-web-prd/vercel.json: changes vercel.json's routes, which can set headers and proxy to another origin";
  const FOOTER = "Yes runs exactly this change set; if the target has moved by then, it is evaluated again instead, and nothing runs.";

  it("keeps the policy's footer on a card the policy reserves", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card()} />);
    expect(screen.getByText(`The Ops policy reserves this target to you. ${FOOTER}`)).toBeTruthy();
    expect(screen.queryByText(/Delivery danger/)).toBeNull();
  });

  it("names the danger that raised a production delivery's card, in place of the policy's sentence", async () => {
    const { container } = render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ target: "acme-web-prd", dangers: [ROUTES] })} />);
    expect(screen.getByText("This change set carries a Delivery danger, which the Security standard reserves to you:")).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toBe(ROUTES);
    expect(screen.getByText(FOOTER)).toBeTruthy();
    expect(screen.queryByText(/reserves this target/)).toBeNull();
    await expectAccessible(container, "a delivery card raised for a danger");
  });

  it("counts several dangers and lists each", () => {
    const fence = "acme/prd: a NetworkPolicy, which carries the fence";
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ dangers: [ROUTES, fence] })} />);
    expect(screen.getByText(/carries 2 Delivery dangers,/)).toBeTruthy();
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([ROUTES, fence]);
  });

  it("names what an ask-destructive delivery destroys, beside the danger it carries (AFK-8360)", async () => {
    const drop = "aws_db_instance.main in acme/prd is destructive";
    const { container } = render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ target: "acme-web-prd", destructive: [drop], dangers: [ROUTES] })} />);
    const says = [...container.querySelectorAll("p")].map((p) => p.textContent);
    const destroys = says.indexOf("The Ops policy reserves to you a change set that destroys something, and this one does:");
    expect(destroys).toBeGreaterThan(-1);
    expect(says.indexOf("This change set carries a Delivery danger, which the Security standard reserves to you:")).toBeGreaterThan(destroys);
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([drop, ROUTES]);
    expect(screen.queryByText(/reserves this target/)).toBeNull();
    await expectAccessible(container, "a delivery card raised for a destructive item and a danger");
  });

  it("names what an ask-destructive delivery destroys where it carries no danger, in place of the policy's sentence", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ destructive: ["aws_s3_bucket.logs in acme/prd is destructive"] })} />);
    expect(screen.getByText("The Ops policy reserves to you a change set that destroys something, and this one does:")).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toBe("aws_s3_bucket.logs in acme/prd is destructive");
    expect(screen.queryByText(/Delivery danger|reserves this target/)).toBeNull();
  });

  it("names the restarts of a data store an ask-data line's staging didn't show (AFK-9439)", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ restarts: ["StatefulSet/openbao in openbao restarts a data store"] })} />);
    expect(screen.getByText("The Ops policy reserves to you a restart of a data store that staging didn't show, and this change set makes one:")).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toBe("StatefulSet/openbao in openbao restarts a data store");
    expect(screen.queryByText(/reserves this target/)).toBeNull();
  });

  it("names only the data deletes an ask-data line keeps for the user, worded as row W7 (AFK-9443)", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ deletes: ["prd would delete PersistentVolumeClaim/data-web-0 in acme, which holds data"] })} />);
    expect(screen.getByText("The Ops policy keeps for you a delete of something that holds data, and this change set makes one:")).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toBe("prd would delete PersistentVolumeClaim/data-web-0 in acme, which holds data");
    expect(screen.queryByText(/Delivery danger|reserves this target/)).toBeNull();
  });

  it("says why a rollback is the user's, in place of the policy's sentence", () => {
    render(<PermissionBody toolName={DELIVERY_TOOL} input={card({ rollback: ["aws_db_instance.main in acme/prd is destructive"] })} />);
    expect(screen.getByText("The Security standard reserves to you a rollback that destroys something or carries a Delivery danger, and this one does:")).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toBe("aws_db_instance.main in acme/prd is destructive");
    expect(screen.queryByText(/reserves this target/)).toBeNull();
  });
});

describe("an edit on a card", () => {
  const lines = (prefix: string) => Array.from({ length: 12 }, (_, n) => `${prefix} line ${n + 1}`).join("\n");
  const policyEdit = {
    document: "Quality register",
    action: "update",
    edit: { oldString: lines("old"), newString: lines("new") },
  };

  it("shows a signed document's edit whole, every line unclipped", () => {
    const { container } = render(<PermissionBody toolName={OPS_POLICY_TOOL} input={policyEdit} />);
    const pres = [...container.querySelectorAll("pre")];
    expect(pres.map((p) => p.textContent)).toEqual([lines("old"), lines("new")]);
    expect(container.querySelector(".cc-clip")).toBeNull();
    expect(screen.getByText("+12")).toBeTruthy();
  });

  it("shows a session's Edit card whole too", () => {
    const { container } = render(<PermissionBody toolName="Edit" input={{ old_string: lines("old"), new_string: lines("new") }} />);
    expect(container.querySelector(".cc-clip")).toBeNull();
    expect(container.textContent).toContain("new line 12");
  });

  it("still clips a transcript's Edit row", () => {
    const { container } = render(<EditDiff input={{ old_string: lines("old"), new_string: lines("new") }} />);
    expect(container.querySelectorAll(".cc-clip")).toHaveLength(2);
  });
});

describe("an issue for a public tracker's card (AFK-2655)", () => {
  const issue = {
    kind: "upstream-issue",
    product: "Payments API",
    tracker: "GitHub Issues example-org/payments-api",
    for: "CHK-412",
    title: "POST /payments: add an idempotency key",
    body: "POST /payments takes an optional Idempotency-Key header.\n\n---\n\n**Filed by afk, an agent, not a person.**",
    fields: { issue_type: "Task", labels: "afk" },
  };

  it("shows the issue word for word, its tracker, its fields and the work it is for, and says what Yes does", async () => {
    const { container } = render(<PermissionBody toolName={UPSTREAM_ISSUE_CARD} input={issue} />);
    expect(screen.getByText("Public issue")).toBeTruthy();
    expect(screen.getByText(/GitHub Issues example-org\/payments-api/)).toBeTruthy();
    expect(screen.getByText("issue type: Task · labels: afk")).toBeTruthy();
    expect(screen.getByText(issue.title)).toBeTruthy();
    expect(screen.getByText(/Filed by afk, an agent, not a person/)).toBeTruthy();
    await expectAccessible(container, "the public issue card");
    cleanup();
    render(<p>{permissionHeader(UPSTREAM_ISSUE_CARD, issue)}</p>);
    expect(screen.getByText(/File this issue in Payments API.s public tracker\?/)).toBeTruthy();
    cleanup();
    render(<p>{permissionFooter(UPSTREAM_ISSUE_CARD, issue)}</p>);
    expect(screen.getByText(/Yes files this issue as written, where anyone can read it/)).toBeTruthy();
  });
});
