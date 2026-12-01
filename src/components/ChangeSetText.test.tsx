// @vitest-environment jsdom
//
// AFK-1207. A hub delivery's Deployment item listed only its first twelve
// changed lines, the new env, and dropped the server image's digest that came
// after them, from the card and from the set the safety check judged.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { changeText } from "@/lib/delivery/change-set";
import { parseKubectlDiff } from "@/lib/delivery/kubectl-diff";
import { ChangeSetText } from "./ChangeSetText";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const env = Array.from({ length: 8 }, (_, n) => [`+        - name: AFK_OIDC_${n}`, `+          value: v${n}`]).flat();
const diff = [
  "diff -u -N /tmp/LIVE-1/apps.v1.Deployment.afk.afk-hub /tmp/MERGED-1/apps.v1.Deployment.afk.afk-hub",
  "--- /tmp/LIVE-1/apps.v1.Deployment.afk.afk-hub",
  "+++ /tmp/MERGED-1/apps.v1.Deployment.afk.afk-hub",
  "@@ -40,7 +40,23 @@",
  ...env,
  "-        image: afkdevsquad.azurecr.io/afk/server@sha256:76fb9149",
  "+        image: afkdevsquad.azurecr.io/afk/server@sha256:f5211c85",
].join("\n");

describe("a change set's long item (AFK-1207)", () => {
  it("keeps every changed line in the judged set, the image change first", () => {
    const [item] = parseKubectlDiff(diff, "afk");
    expect(item.detail).toHaveLength(18);
    expect(item.detail!.slice(0, 2)).toEqual(["-        image: afkdevsquad.azurecr.io/afk/server@sha256:76fb9149", "+        image: afkdevsquad.azurecr.io/afk/server@sha256:f5211c85"]);
    const judged = changeText([item]);
    expect(judged).toContain("sha256:f5211c85");
    expect(judged).toContain("AFK_OIDC_7");
  });

  it("shows the image change on the card, and folds the rest behind how many lines it isn't showing", () => {
    const { container } = render(<ChangeSetText className="" text={changeText(parseKubectlDiff(diff, "afk"))} />);
    expect(container.textContent).toContain("sha256:f5211c85");
    expect(container.textContent).not.toContain("AFK_OIDC_7");
    fireEvent.click(screen.getByRole("button", { name: "6 more lines" }));
    expect(container.textContent).toContain("AFK_OIDC_7");
    fireEvent.click(screen.getByRole("button", { name: "fewer lines" }));
    expect(container.textContent).not.toContain("AFK_OIDC_7");
  });

  it("shows a short item whole, with nothing to unfold", () => {
    const { container } = render(<ChangeSetText className="" text={"[image] web in zot: a → b\n    one\n[workload] Service/web in ns: running → changed"} />);
    expect(container.textContent).toBe("[image] web in zot: a → b\n    one\n[workload] Service/web in ns: running → changed");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("reads as accessible to axe folded and unfolded (Q8)", async () => {
    render(<ChangeSetText className="font-mono text-xs" text={changeText(parseKubectlDiff(diff, "afk"))} />);
    await expectAccessible(document.body, "ChangeSetText folded");
    fireEvent.click(screen.getByRole("button", { name: "6 more lines" }));
    expect(screen.getByRole("button", { name: "fewer lines" })).toBeTruthy();
    await expectAccessible(document.body, "ChangeSetText unfolded");
  });
});
