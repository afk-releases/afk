// @vitest-environment jsdom
//
// AFK-10415: a landing through a pull request on its page from `lg` up, in
// Activity's region and below `lg`, drawn from a view as `GET
// /api/landings/[id]` answers it: the band, the checks on GitHub in a box of
// their own, Review, Merge on GitHub and Update afk's main, and each step's
// output, GitHub's text drawn as markdown.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Landing, LandingGraphStep, LandingView } from "@/lib/domain/chrome-status";
import { pullGroup, pullPick, pullShown, pullSteps, pullView } from "@/lib/pull-landing";
import type { PullRecord, PullSeen } from "@/lib/pull-requests/record";
import { expectAccessible } from "./test-a11y";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/landings/l1",
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const { LandingBody } = await import("./LandingPage");
const { RegionBody } = await import("./LandingRegion");

afterEach(cleanup);

const NOW = Date.parse("2026-11-26T13:10:00.000Z");
const at = (m: number) => new Date(NOW + m * 60_000).toISOString();

const lander = (id: string, stage: LandingGraphStep["stage"], over: Partial<LandingGraphStep> = {}): LandingGraphStep => ({
  id,
  label: id.replace(/^every:/, ""),
  stage,
  group: stage === "every" ? "every" : null,
  state: "passed",
  detail: null,
  startedAt: at(-200),
  ms: 4_000,
  waitingSince: null,
  waitedMs: null,
  usualMs: null,
  needs: [],
  ...over,
});

const EVERY = ["secrets", "tests", "dependencies", "long-files", "shape", "code-health"].map((n) => lander(`every:${n}`, "every"));

const record = (over: Partial<PullRecord> = {}): PullRecord => ({
  number: 57,
  url: "https://github.example/acme/shop-api/pull/57",
  branch: "s/ACME-142/vat-per-line",
  head: "e4f5a6b7c8d9",
  base: "base",
  commits: ["c1"],
  pushedAt: at(-200),
  method: "rebase",
  push: 2,
  earlier: [],
  by: { kind: "token", connection: "GitHub", clientName: "Acme Ltd" },
  ...over,
});

const seen = (over: Partial<PullSeen> = {}): PullSeen => ({
  head: "e4f5a6b7c8d9",
  approvals: 1,
  checks: [
    { name: "build / test", state: "passed", conclusion: "success", startedAt: at(-197), endedAt: at(-195), title: "Build passed", summary: "**112** tests passed", url: "https://github.example/run/1", app: "ci" },
    { name: "preview", state: "skipped", conclusion: "skipped", startedAt: null, endedAt: null, title: null, summary: null, url: null, app: null },
  ],
  reviews: [
    {
      id: 9,
      kind: "review",
      who: "codescene[bot]",
      bot: true,
      state: "COMMENTED",
      head: "a1b2c3d4",
      at: at(-230),
      body: "### Code Health declined in 2 files\n\n- **Complex Method**: `priceBasket`",
      url: "https://github.example/acme/shop-api/pull/57#pullrequestreview-9",
      lines: [{ id: 31, who: "codescene[bot]", path: "src/basket/price.ts", line: 42, body: "Complex Method: priceBasket has a cyclomatic complexity of 14.", replyTo: null }],
    },
  ],
  through: { who: "laurence79" },
  ...over,
});

type Row = Pick<Landing, "id" | "state" | "step" | "createdAt" | "startedAt" | "endedAt" | "landedSha" | "result">;

/** A landing's read, as `landing-read.ts` builds it from a pull request's rows. */
function viewOf(rows: Row[], over: Partial<LandingView> = {}): LandingView {
  const g = pullGroup(rows, rows[0].id)!;
  const pull = pullView(g);
  const steps = [lander("rebase", "rebase"), ...EVERY, ...pullSteps(g.live, pull, NOW)];
  const pick = pullPick(g.live.state, pull, steps);
  return {
    id: g.live.id,
    productId: "p",
    state: g.live.state,
    repo: "shop-api",
    ref: "ACME-142",
    title: "Basket totals round VAT per line, not per order",
    doSleeps: false,
    branch: "s/ACME-142/vat-per-line",
    headSha: pull.head,
    createdAt: g.live.createdAt,
    startedAt: g.live.startedAt,
    endedAt: g.live.endedAt,
    landedSha: g.live.landedSha,
    verifyRound: 2,
    queue: null,
    done: 0,
    total: steps.length,
    leftMs: null,
    waitingForRoom: 0,
    steps,
    output: pick ? { step: pick, text: null, live: false } : null,
    conflict: null,
    error: null,
    pull,
    ...over,
  };
}

const row = (id: string, state: Landing["state"], result: Record<string, unknown>, over: Partial<Row> = {}): Row => ({ id, state, step: null, createdAt: at(-260), startedAt: at(-259), endedAt: null, landedSha: null, result, ...over });

/** Push 1 woke the Do with CodeScene's findings, and afk replied in the thread; push 2 waits for an approval. */
const waiting = () =>
  viewOf([
    row("r2", "in_review", { pullRequest: record({ seen: seen() }), replies: [] }, { createdAt: at(-205) }),
    row("r1", "failed", { pullRequest: record({ push: 1, head: "a1b2c3d4", pushedAt: at(-246) }), github: { line: "pull request #57: codescene[bot] commented on push 1", next: "", sent: "" }, replies: [{ at: at(-220), id: 77, url: "https://github.example/r/77", answers: { comment: 31 }, body: "**afk, for ACME-142:** priceBasket is split in two." }] }, { endedAt: at(-230) }),
  ]);

describe("a landing through a pull request on its page (AFK-10415)", () => {
  it("draws the design's columns: Push to GitHub, the checks on GitHub in a captioned box, Review, Merge on GitHub and Update afk's main", async () => {
    const view = waiting();
    const { container } = render(<LandingBody view={view} now={NOW} asked={null} onSelect={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2, name: /Waiting for 1 approval on GitHub · 3h 15m/ })).toBeTruthy();
    expect(screen.getByText(/Checks passed at (?:\w{3} )?\d\d:\d\d · no reviewer has looked yet/)).toBeTruthy();
    expect(screen.getByText("push 2", { selector: "span" })).toBeTruthy();
    const link = screen.getByRole("link", { name: /Pull request #57 on GitHub/ });
    expect(link.getAttribute("href")).toBe("https://github.example/acme/shop-api/pull/57");
    expect(link.getAttribute("target")).toBe("_blank");
    // No box for the repo's own checks, where it declares none.
    expect(screen.queryByText("None of the repo's checks ran.")).toBeNull();
    const box = screen.getByRole("group", { name: "Checks on GitHub" });
    expect(within(box).getAllByRole("button").map((b) => b.textContent)).toEqual([expect.stringContaining("Checks on GitHub"), expect.stringContaining("build / test"), expect.stringContaining("preview")]);
    const order = [...container.querySelectorAll("[data-node]")].map((n) => n.getAttribute("data-node"));
    expect(order.slice(order.indexOf("push"))).toEqual(["push", "github:build / test", "github:preview", "review", "review", "review:review:9", "review:approval", "merge", "update"]);
    // Review: its approvals, each review's verdict and push, and how long the approval has waited, with no bar.
    const review = container.querySelector('[data-node="review"]') as HTMLElement;
    expect(within(review).getByText("1 approval needed")).toBeTruthy();
    expect(within(review).getByText("commented, push 1 · 1 on lines")).toBeTruthy();
    expect(within(review).getByRole("button", { name: /An approval/ }).textContent).toContain("3h 15m");
    // The page opens on Push to GitHub: every push, newest first, why and what came of it, and whose token pushed them.
    const out = screen.getByRole("region", { name: /Push to GitHub/ });
    expect(within(out).getByText("2 pushes to this pull request")).toBeTruthy();
    const rows = within(out).getAllByRole("row");
    expect(rows.map((r) => within(r).getByRole("rowheader").textContent)).toEqual(["2", "1"]);
    expect(rows[1].textContent).toMatch(/Opened the pull request\. codescene\[bot\] commented on push 1 at (?:\w{3} )?\d\d:\d\d, and the Do woke\./);
    expect(rows[0].textContent).toMatch(/The Do pushed again after codescene\[bot\] commented on push 1\. Checks passed at (?:\w{3} )?\d\d:\d\d\./);
    expect(within(out).getByText(/Acme Ltd's connection/).textContent).toBe("Acme Ltd's connection GitHub, laurence79's token. The pull request, its pushes and afk's replies show on GitHub as laurence79.");
    await expectAccessible(container, "PullLanding waiting for an approval");
  });

  it("waits for a review's words where the read carried another step's, as it waits for a check's log (Verify round 1, F2)", () => {
    const view = waiting();
    render(<LandingBody view={{ ...view, pull: pullShown(view.pull!, "push") }} now={NOW} asked="review:review:9" onSelect={vi.fn()} />);
    const out = screen.getByRole("region", { name: /^codescene\s*commented/ });
    expect(within(out).queryByRole("heading", { name: "Code Health declined in 2 files" })).toBeNull();
    expect(within(out).queryByText("Complex Method: priceBasket has a cyclomatic complexity of 14.")).toBeNull();
  });

  it("names afk's GitHub App under Push to GitHub where the App pushed (AFK-10418's route)", () => {
    const pr = record({ by: { kind: "app", app: "afk-dev-squad", owner: "acme" }, seen: seen({ through: undefined }) });
    const view = viewOf([row("r2", "in_review", { pullRequest: pr })]);
    render(<LandingBody view={view} now={NOW} asked="push" onSelect={vi.fn()} />);
    const out = screen.getByRole("region", { name: /Push to GitHub/ });
    expect(within(out).getByText(/GitHub App/).textContent).toBe("afk's GitHub App afk-dev-squad on acme. The pull request, its pushes and afk's replies show on GitHub as the App's bot.");
  });

  it("shows a check on GitHub as its title and summary in markdown with Open on GitHub, and a review as markdown with its comments on lines and afk's replies", () => {
    const view = waiting();
    const { rerender } = render(<LandingBody view={view} now={NOW} asked="github:build / test" onSelect={vi.fn()} />);
    let out = screen.getByRole("region", { name: /build \/ test/ });
    expect(within(out).getByText("Build passed")).toBeTruthy();
    expect(within(out).getByText("112").tagName).toBe("STRONG");
    expect(within(out).getByRole("link", { name: /Open on GitHub/ }).getAttribute("href")).toBe("https://github.example/run/1");

    rerender(<LandingBody view={view} now={NOW} asked="review:review:9" onSelect={vi.fn()} />);
    out = screen.getByRole("region", { name: /^codescene\s*commented/ });
    expect(within(out).getByText(/^commented at (?:\w{3} )?\d\d:\d\d on push 1$/)).toBeTruthy();
    expect(within(out).getByRole("heading", { name: "Code Health declined in 2 files" })).toBeTruthy();
    const onLine = within(out).getByRole("region", { name: "src/basket/price.ts:42" });
    expect(within(onLine).getByText("Complex Method: priceBasket has a cyclomatic complexity of 14.")).toBeTruthy();
    expect(within(onLine).getByText("afk's reply on GitHub")).toBeTruthy();
    expect(within(onLine).getByText("afk, for ACME-142:").tagName).toBe("STRONG");
    expect(within(out).getByRole("link", { name: /Open on GitHub/ }).getAttribute("href")).toBe("https://github.example/acme/shop-api/pull/57#pullrequestreview-9");
  });

  it("says a finished check with no summary gave none, and keeps \"yet\" for one still running (AFK-12365)", () => {
    const actions = (state: "running" | "passed") => ({ name: "check", state, conclusion: state === "passed" ? "success" : null, startedAt: at(-197), endedAt: state === "passed" ? at(-195) : null, title: null, summary: null, url: "https://github.example/run/2", app: "GitHub Actions" });
    const view = (state: "running" | "passed") => viewOf([row("r2", "in_review", { pullRequest: record({ seen: seen({ checks: [actions(state)] }) }), replies: [] })]);
    const { rerender } = render(<LandingBody view={view("passed")} now={NOW} asked="github:check" onSelect={vi.fn()} />);
    let out = screen.getByRole("region", { name: /check/ });
    expect(within(out).getByText("GitHub Actions gave no summary.")).toBeTruthy();
    expect(within(out).getByRole("link", { name: /Open on GitHub/ }).getAttribute("href")).toBe("https://github.example/run/2");

    rerender(<LandingBody view={view("running")} now={NOW} asked="github:check" onSelect={vi.fn()} />);
    out = screen.getByRole("region", { name: /check/ });
    expect(within(out).getByText("GitHub Actions hasn't reported a summary yet.")).toBeTruthy();
  });

  it("says a review with no words of its own but comments on lines has its words on the lines below, with the apostrophe as one (AFK-12322)", () => {
    const quiet = { ...seen().reviews[0], body: "" };
    const view = viewOf([row("r2", "in_review", { pullRequest: record({ seen: seen({ reviews: [quiet] }) }), replies: [] })]);
    render(<LandingBody view={view} now={NOW} asked="review:review:9" onSelect={vi.fn()} />);
    const out = screen.getByRole("region", { name: /^codescene\s*commented/ });
    expect(within(out).getByText("The review’s words are on the lines below.")).toBeTruthy();
    expect(within(out).getByRole("region", { name: "src/basket/price.ts:42" })).toBeTruthy();
  });

  it("draws the merged landing: Merged on GitHub, the commits the merge put on main, and afk's main updated", () => {
    const pr = record({ push: 2, landed: ["1c0b9a8aa", "4f1c2d9bb"], commits: ["c1", "c2"], seen: seen({ subjects: ["Basket totals round VAT per line (ACME-142)", "The VAT rate is one named constant (ACME-142)"] }) });
    const view = viewOf([row("r2", "landed", { pullRequest: pr }, { endedAt: at(0), landedSha: "4f1c2d9bb" })]);
    render(<LandingBody view={view} now={NOW} asked={null} onSelect={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2, name: /Merged on GitHub as 4f1c2d9/ })).toBeTruthy();
    expect(screen.getByText(/Took 4h 20m · merged (?:\w{3} )?\d\d:\d\d by afk · afk's main is at 4f1c2d9/)).toBeTruthy();
    const out = screen.getByRole("region", { name: /Merge on GitHub/ });
    expect(within(out).getByText("GitHub rebased 2 commits onto main, each keeping afk's message:")).toBeTruthy();
    expect(within(out).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["4f1c2d9The VAT rate is one named constant (ACME-142)", "1c0b9a8Basket totals round VAT per line (ACME-142)"]);
    expect(screen.getByRole("button", { name: /Update afk's main/ }).textContent).not.toContain("not run");
  });

  it("draws a merge GitHub refused as the merge's own output, and afk waiting", () => {
    const pr = record({ seen: seen({ approvals: 2, refused: { at: at(-8), said: "At least 2 approving reviews are required by reviewers with write access." } }) });
    const view = viewOf([row("r2", "in_review", { pullRequest: pr })]);
    render(<LandingBody view={view} now={NOW} asked={null} onSelect={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2, name: /GitHub refused the merge · waiting for 2 more approvals/ })).toBeTruthy();
    const out = screen.getByRole("region", { name: /Merge on GitHub/ });
    expect(within(out).getByText("At least 2 approving reviews are required by reviewers with write access.").tagName).toBe("PRE");
    expect(within(out).getByText("What afk does")).toBeTruthy();
  });

  it("below lg, draws the same steps as a list at 44pt, and a tap on Review shows its rows and then a review's output", async () => {
    const view = waiting();
    const onSelect = vi.fn();
    const { container, rerender } = render(<LandingBody view={view} now={NOW} asked={null} onSelect={onSelect} compact />);
    const list = screen.getByRole("list", { name: "Steps" });
    const rows = [...list.querySelectorAll(":scope > li > button")];
    expect(rows.map((b) => b.getAttribute("data-row"))).toEqual(["rebase", "every", "push", "github", "review", "merge", "update"]);
    for (const b of rows) expect(b.className).toContain("max-lg:min-h-11");
    expect(rows[3].textContent).toContain("1 passed, 1 skipped");
    expect(rows[4].textContent).toContain("1 approval needed");
    expect(rows[4].textContent).toContain("3h 15m");
    fireEvent.click(rows[4]);
    expect(onSelect).toHaveBeenCalledWith("review:review:9");
    rerender(<LandingBody view={view} now={NOW} asked="review:review:9" onSelect={onSelect} compact />);
    const head = screen.getByRole("region", { name: "Review" });
    expect(within(head).getByText("1 approval needed")).toBeTruthy();
    expect(within(head).getAllByRole("button").map((b) => b.getAttribute("data-row"))).toEqual(["review:review:9", "review:approval"]);
    expect(screen.getByRole("heading", { name: "Code Health declined in 2 files" })).toBeTruthy();
    await expectAccessible(container, "LandingBody pull request on a phone");
  });
});

describe("Activity's region beside a landing through a pull request (AFK-10415)", () => {
  it("says where GitHub has got to, links the pull request, and lists the same steps", async () => {
    const view = waiting();
    const { container } = render(<RegionBody view={view} now={NOW} asked="review" onSelect={vi.fn()} reason={null} />);
    expect(screen.getByRole("heading", { level: 2, name: /Waiting for 1 approval on GitHub · 3h 15m/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /#57 on GitHub/ }).getAttribute("target")).toBe("_blank");
    expect(screen.getByRole("link", { name: /Open the landing/ }).getAttribute("href")).toBe("/landings/r2");
    expect([...screen.getByRole("list", { name: "Steps" }).querySelectorAll(":scope > li > button")].map((b) => b.getAttribute("data-row"))).toEqual(["rebase", "every", "push", "github", "review", "merge", "update"]);
    const out = screen.getByRole("region", { name: /Review/ });
    expect(within(out).getByText("Nobody is named as a reviewer on GitHub, so anyone with write access to shop-api can approve.")).toBeTruthy();
    await expectAccessible(container, "RegionBody pull request");
  });
});
