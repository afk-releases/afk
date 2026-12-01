// @vitest-environment jsdom
//
// AFK-10219. A click op's pane, as the click ops design's desk-approve,
// desk-myself and desk-todo-page boards draw it: what will be true once it
// is done leads, then Acts as, Reaches, Undo and Browser goes to with each
// host named, the steps folded, and Approve beside Do it myself; where the
// reader isn't in the group the act needs, a line stands in Approve's
// place. Do it myself opens the ask's own steps and Done, and Let afk do it
// returns to Approve.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Todo } from "@/lib/domain/todos";
import type { ClickOp } from "@/lib/domain/click-ops";
import ClickOpPane from "./ClickOpPane";
import { momentDayWords } from "@/lib/moment-words";
import { expectAccessible } from "./test-a11y";
import { SightProvider } from "./SightProvider";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CLICK_OP: ClickOp = {
  effect: "afk's fixture writer App exists on GitHub and is installed on the fixture organisation.",
  reach: "the fixture organisation's repositories",
  undo: "Uninstall and delete the App on GitHub",
  platform: "GitHub",
  account: "fixture-bot",
  hosts: ["github.com", "github.githubassets.com"],
  signIn: { kind: "screen" },
  keeps: [],
  uses: [],
  approvers: "production",
  approved: null,
  hash: "0123456789abcdef",
};

let n = 0;
function clickOp(o: Partial<ClickOp> = {}): Todo & { clickOp: ClickOp } {
  n += 1;
  return {
    id: `id-AFK-${n}`,
    ref: `AFK-${n}`,
    productId: "p1",
    title: "Make afk's fixture writer App",
    body: "",
    state: "open",
    outcome: null,
    hold: "ask",
    holdAction: null,
    askSteps: [{ text: "Open **New GitHub App** on github.com" }, { text: "Press **Create GitHub App**" }],
    askDue: null,
    holdCheck: null,
    issue: null,
    askWorking: null,
    handedBackAt: null,
    handedBackBy: null,
    sentBackAt: null,
    sentBackReason: null,
    askRaisedAt: null,
    clickOp: { ...CLICK_OP, ...o },
  } as unknown as Todo & { clickOp: ClickOp };
}

/** `/api/gates` as it answers a reader in the group, or out of it; the click op's runs (AFK-10220); and Approve's answer. */
function stubBoard(inGroup: boolean, approve: { status: number; body: object } = { status: 200, body: {} }, runs: object = { on: true, runs: [] }) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/click-op") && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify(runs), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (String(url).startsWith("/api/gates")) {
      return new Response(
        JSON.stringify({
          group: "production",
          needed: 1,
          approvals: [],
          approvers: [{ id: "lee", name: "Lee Hart" }],
          hub: true,
          scope: "Fixture",
          you: { id: "me", name: "Jo Park", as: inGroup ? { asRole: "Production approver", asSource: "a group" } : null, approved: false },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify(approve.body), { status: approve.status });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function Pane({ todo }: { todo: Todo & { clickOp: ClickOp } }) {
  return <ClickOpPane todo={todo} steers busy={false} finding={null} onFinding={() => {}} onDone={() => {}} onCloseAnyway={() => {}} closing={false} />;
}

describe("a click op's pane (AFK-10219)", () => {
  it("leads with what will be true once it is done, then the account, reach, undo and each host, the steps folded", async () => {
    stubBoard(true);
    const { container } = render(<Pane todo={clickOp()} />);
    const facts = screen.getByRole("region", { name: "Once it's done" });
    expect(facts.textContent).toContain(CLICK_OP.effect);
    expect([...facts.querySelectorAll("dt")].map((d) => d.textContent)).toEqual(["Acts as", "Reaches", "Undo", "Browser goes to"]);
    expect(facts.querySelector("dd")!.textContent).toBe("fixture-bot on GitHub");
    expect(facts.textContent).toContain("GitHub's own sites: github.com, github.githubassets.com");
    // The steps are folded until opened.
    expect(screen.getByRole("button", { name: "Steps · 2" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Press")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false));
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Approve", "Do it myself"]);
    expect(container.textContent).toContain("Approve opens afk's browser at GitHub's sign-in. You sign in as fixture-bot, and afk does the rest.");
    await expectAccessible(document.body, "ClickOpPane");
  });

  it("says who it waits for in Approve's place where the reader isn't in the group, and a held setting's group", async () => {
    stubBoard(false);
    render(<Pane todo={clickOp()} />);
    await waitFor(() => expect(screen.getByText("Waiting for a Production approver")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Do it myself" })).toBeTruthy();
    cleanup();
    render(<Pane todo={clickOp({ approvers: "guardrail" })} />);
    await waitFor(() => expect(screen.getByText("Waiting for a Guardrail approver")).toBeTruthy());
  });

  it("sends the click op's hash on Approve, and then says it is approved, keeping What you approved and Do it myself", async () => {
    const todo = clickOp();
    const approved = { at: new Date().toISOString(), by: { id: "me", name: "Jo Park" } };
    const fetch = stubBoard(true, { status: 200, body: { ok: true, todo: { ...todo, clickOp: { ...todo.clickOp, approved } } } });
    render(<Pane todo={todo} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/^Approved by you at \d\d:\d\d\.$/));
    expect(fetch).toHaveBeenCalledWith(`/api/todos/${todo.ref}/approve`, expect.objectContaining({ method: "POST", body: JSON.stringify({ hash: CLICK_OP.hash }) }));
    expect(screen.getByRole("region", { name: "What you approved" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Do it myself" })).toBeTruthy();
  });

  it("shows the route's refusal under the buttons", async () => {
    stubBoard(true, { status: 409, body: { error: "AFK-1 changed since you read it: read it again, and approve what it says now" } });
    render(<Pane todo={clickOp()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByText(/changed since you read it/)).toBeTruthy());
  });

  it("opens the ask's own steps and Done on Do it myself, and Let afk do it returns to Approve", async () => {
    stubBoard(true);
    render(<Pane todo={clickOp()} />);
    fireEvent.click(screen.getByRole("button", { name: "Do it myself" }));
    expect(screen.getByText("Steps · 2")).toBeTruthy();
    expect(screen.getByText(/Done when/)).toBeTruthy();
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect([...group.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Done", "Let afk do it"]);
    await expectAccessible(document.body, "ClickOpPane");
    fireEvent.click(screen.getByRole("button", { name: "Let afk do it" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy());
  });

  // AFK-10866: what afk does reads as plain steps beside Approve; Do it myself ticks them, as an ask's.
  it("draws plain numbers beside Approve, and ticks in Do it myself", async () => {
    stubBoard(true);
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
        <Pane todo={clickOp()} />
      </SightProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Steps · 2" }));
    expect(screen.getByText("Create GitHub App")).toBeTruthy();
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Do it myself" }));
    expect(screen.getAllByRole("checkbox").map((b) => b.getAttribute("aria-label"))).toEqual(["Step 1 done", "Step 2 done"]);
  });

  it("offers no Approve while Click ops are off, and says so (AFK-10220)", async () => {
    stubBoard(true, { status: 200, body: {} }, { on: false, runs: [] });
    const { container } = render(<Pane todo={clickOp()} />);
    await waitFor(() => expect(screen.getByText("Click ops are off on this AFK")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Do it myself" })).toBeTruthy();
    expect(container.textContent).toContain("afk does a click op only once an Admin at All clients turns Click ops on in Settings.");
    expect(container.textContent).not.toContain("Approve opens afk's browser");
  });

  it("draws afk's browser's run once approved, in place of the approved line (AFK-10220)", async () => {
    const approved = { at: new Date().toISOString(), by: { id: "me", name: "Jo Park" } };
    const run = { id: "r1", todoId: "x", sessionId: "s1", state: "starting", stopped: null, stoppedBy: null, approver: { id: "me", name: "Jo Park" }, startedAt: approved.at, signInUntil: null, accountFound: null, result: null, why: null, signedOut: null, endedAt: null, presses: [] };
    stubBoard(true, { status: 200, body: {} }, { on: true, runs: [run] });
    render(<Pane todo={clickOp({ approved })} />);
    await waitFor(() => expect(screen.getByText("Starting afk's browser.")).toBeTruthy());
    // No reader is signed in here, so the list reads as to anyone else.
    expect(screen.getByRole("region", { name: "What was approved" })).toBeTruthy();
    expect(screen.queryByText(/^Approved$/)).toBeNull();
  });

  it("keeps a closed click op's run, its result and lines, with nothing left to press (AFK-10220)", async () => {
    const approved = { at: new Date().toISOString(), by: { id: "me", name: "Jo Park" } };
    const run = { id: "r1", todoId: "x", sessionId: "s1", state: "done", stopped: null, stoppedBy: null, approver: { id: "me", name: "Jo Park" }, startedAt: approved.at, signInUntil: null, accountFound: "fixture-bot", result: "The App exists.", why: null, signedOut: true, endedAt: approved.at, presses: [{ id: "p1", at: approved.at, kind: "press", tool: "browser_click", line: "Pressed Create GitHub App", assetId: "a1" }] };
    stubBoard(true, { status: 200, body: {} }, { on: true, runs: [run] });
    render(<ClickOpPane todo={{ ...clickOp({ approved }), state: "closed" } as never} steers={false} busy={false} finding={null} onFinding={() => {}} onDone={() => {}} onCloseAnyway={() => {}} closing={false} />);
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/^Done at \d\d:\d\d\. The App exists\.$/));
    expect(screen.getByText("Pressed Create GitHub App")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Try again|Do it myself|Open the sign-in|Stop/ })).toBeNull();
  });

  it("names how a device-code click op signs in under Approve", async () => {
    stubBoard(true);
    const { container } = render(<Pane todo={clickOp({ signIn: { kind: "device_code", provider: "Azure" } })} />);
    await waitFor(() => expect(container.textContent).toContain("Approve shows a code to sign in as fixture-bot with Azure, and afk does the rest."));
  });

  // AFK-10223, criterion 4: before Approve, a device-code click op names the
  // script its run executes, the page its sign-in opens and every host the
  // run reaches, as desk-devicecode draws them.
  it("names a run's script, where it signs in and every host it reaches, before Approve", async () => {
    stubBoard(true);
    const todo = clickOp({
      platform: "Azure",
      account: "ops@fixture.example.test",
      hosts: ["management.azure.com"],
      signIn: { kind: "device_code", provider: "Azure" },
      run: { repo: "afk-deploy", commit: "4c1e9a2000000000000000000000000000000000", path: "terraform/bootstrap/apply.sh" },
    });
    render(<Pane todo={todo} />);
    const facts = screen.getByRole("region", { name: "Once it's done" });
    const rows = [...facts.querySelectorAll("dt")].map((d) => [d.textContent, d.nextElementSibling!.textContent]);
    expect(rows).toEqual([
      ["Acts as", "ops@fixture.example.test on Azure"],
      ["Reaches", "the fixture organisation's repositories"],
      ["Undo", "Uninstall and delete the App on GitHub"],
      ["Runs", "terraform/bootstrap/apply.sh in afk-deploy, at 4c1e9a2"],
      ["Signs in at", "microsoft.com/devicelogin"],
      ["Run reaches", "login.microsoftonline.com, management.azure.com, graph.microsoft.com"],
    ]);
    await expectAccessible(document.body, "ClickOpPane");
  });

  // AFK-10227, criterion 4: an AWS run names its account, permission set and Identity Center before Approve.
  it("names an AWS run's account, role and Identity Center, its start URL's page and the service hosts it adds, before Approve", async () => {
    stubBoard(true);
    const todo = clickOp({
      platform: "AWS",
      account: "fixture-admin",
      hosts: ["iam.amazonaws.com"],
      signIn: { kind: "device_code", provider: "AWS", aws: { startUrl: "https://fixture-sso.awsapps.com/start", region: "eu-west-2", accountId: "123456789012", role: "FixtureOperator" } },
      run: { repo: "afk-deploy", commit: "4c1e9a2000000000000000000000000000000000", path: "aws/rotate.sh" },
    });
    render(<Pane todo={todo} />);
    const facts = screen.getByRole("region", { name: "Once it's done" });
    const rows = [...facts.querySelectorAll("dt")].map((d) => [d.textContent, d.nextElementSibling!.textContent]);
    expect(rows).toEqual([
      ["Acts as", "fixture-admin on AWS"],
      ["In account", "123456789012 as FixtureOperator, through Identity Center in eu-west-2"],
      ["Reaches", "the fixture organisation's repositories"],
      ["Undo", "Uninstall and delete the App on GitHub"],
      ["Runs", "aws/rotate.sh in afk-deploy, at 4c1e9a2"],
      ["Signs in at", "fixture-sso.awsapps.com/start#/device"],
      ["Run reaches", "oidc.eu-west-2.amazonaws.com, portal.sso.eu-west-2.amazonaws.com, sts.eu-west-2.amazonaws.com, iam.amazonaws.com"],
    ]);
    await expectAccessible(document.body, "ClickOpPane");
  });

  // AFK-10226: a delivery's Terraform click op names the pinned list its plan is held to, and the target, beside what it runs.
  it("names the pinned list and the target a Terraform run is held to, before Approve", () => {
    stubBoard(true);
    const todo = clickOp({
      platform: "Azure",
      account: "ops@fixture.example.test",
      hosts: ["management.azure.com"],
      signIn: { kind: "device_code", provider: "Azure" },
      run: { repo: "afk-deploy", commit: "4c1e9a2000000000000000000000000000000000", path: "terraform/tenant" },
      terraform: { target: "tenant-root", directory: "terraform/tenant", expected: "expected-changes", delivery: "d-1" },
    });
    render(<Pane todo={todo} />);
    const facts = screen.getByRole("region", { name: "Once it's done" });
    const rows = [...facts.querySelectorAll("dt")].map((d) => [d.textContent, d.nextElementSibling!.textContent]);
    expect(rows.slice(3, 5)).toEqual([
      ["Runs", "terraform/tenant in afk-deploy, at 4c1e9a2"],
      ["Held to", "expected-changes, for tenant-root"],
    ]);
  });

  it("says the gate is still being read, not who it waits for, until its first reading is in", async () => {
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => (answer = r))));
    render(<Pane todo={clickOp()} />);
    expect(screen.getByRole("status").textContent).toBe("Who may approve it is still being read.");
    expect(screen.queryByText(/Waiting for/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    answer(new Response("{}", { status: 503 }));
  });

  it("heads the approved list What was approved for a reader who didn't approve it", () => {
    stubBoard(true);
    render(<Pane todo={clickOp({ approved: { at: new Date().toISOString(), by: { id: "lee", name: "Lee Hart" } } })} />);
    expect(screen.getByRole("status").textContent).toMatch(/^Approved by Lee Hart at /);
    expect(screen.getByRole("region", { name: "What was approved" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "What you approved" })).toBeNull();
  });
});

// AFK-11246: a press's failure reads beside Approve as role="alert", never the browser's alert(), and Starting… stands until the run's read lands.
describe("a click op's presses until afk answers (AFK-11246)", () => {
  it("says beside Approve, as an alert, that afk couldn't be reached", async () => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    const ok = stubBoard(true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => ((init?.method ?? "GET") === "POST" ? Promise.reject(new TypeError("Load failed")) : ok(url, init))),
    );
    render(<Pane todo={clickOp()} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    const line = await screen.findByRole("alert");
    const group = screen.getByRole("group", { name: "What you can do with this click op" });
    expect({ line: line.textContent, beside: line.parentElement!.contains(group), alerted: alert.mock.calls.length }).toEqual({ line: "afk couldn't be reached.", beside: true, alerted: 0 });
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("keeps Starting… on Open the sign-in until the run's read after it lands", async () => {
    const approved = { at: new Date().toISOString(), by: { id: "me", name: "Jo Park" } };
    const ok = stubBoard(true);
    let reads = 0;
    let land: () => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        // The first read of the runs answers; the one Open the sign-in starts is held until the test lands it.
        const read = (init?.method ?? "GET") === "GET";
        const runsRead = read && String(url).endsWith("/click-op");
        if (runsRead && ++reads > 1) await new Promise<void>((r) => (land = r));
        return ok(url, init);
      }),
    );
    render(<Pane todo={clickOp({ approved })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open the sign-in" }));
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.getByRole("button", { name: "Starting…" })).toBeTruthy();
    land();
    expect(await screen.findByRole("button", { name: "Open the sign-in" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Starting…" })).toBeNull();
  });
});

/*
 * AFK-11816, criterion 12 and rows P1 to P3: Browser goes to lists every host
 * the driver reaches, by kind, as the pane's read carries the driver's plan,
 * and who declared a declared platform; Approve sends that read's hash; and
 * where no plan stands, Approve's place says why while Do it myself stays.
 */
describe("a click op on a declared platform (AFK-11816)", () => {
  const REACH = {
    hosts: [
      { host: "tickets.example.test", kind: "own" },
      { host: "id.example.test", kind: "sign_in" },
      { host: "www.google.com", kind: "challenge", inspect: { methods: ["GET"], paths: ["/recaptcha/"] } },
      { host: "fonts.example.test", kind: "asset" },
    ],
    declared: { scope: "client", name: "Acme", approverId: "p-fixture", approvedBy: "Fixture", approvedAt: "2026-11-29T12:00:00.000Z" },
    refused: null,
    hash: "fedcba9876543210",
  };
  const onTickets = { platform: "Fixture tickets", hosts: ["tickets.example.test"] };

  it("reads rows P1 and P2: every host by kind, an inspected one with its paths, and who declared it, and Approve sends the drawn hash", async () => {
    const fetch = stubBoard(true, { status: 200, body: {} }, { on: true, runs: [], reach: REACH });
    const { container } = render(<Pane todo={clickOp(onTickets)} />);
    const facts = screen.getByRole("region", { name: "Once it's done" });
    await waitFor(() => expect(facts.textContent).toContain("Signs in through"));
    expect([...facts.querySelectorAll("dt")].map((d) => d.textContent)).toEqual(["Acts as", "Reaches", "Undo", "Browser goes to", "Signs in through", "Bot checks", "Fonts and assets", "Declared by"]);
    const dd = [...facts.querySelectorAll("dd")].map((d) => d.textContent);
    expect(dd.slice(3)).toEqual([
      "Fixture tickets's own sites: tickets.example.test",
      "id.example.test",
      "www.google.com (only /recaptcha/)",
      "fonts.example.test",
      `Acme · approved by Fixture's Security lead on ${momentDayWords(REACH.declared.approvedAt)}`,
    ]);
    // On a phone each kind's hosts take a row of their own under the label.
    for (const label of ["Signs in through", "Bot checks", "Fonts and assets"]) {
      const dt = [...facts.querySelectorAll("dt")].find((d) => d.textContent === label)!;
      expect([dt.className, (dt.nextElementSibling as HTMLElement).className].every((c) => c.includes("max-sm:col-span-2")), label).toBe(true);
    }
    await expectAccessible(container, "ClickOpPane declared");
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, init]) => String(url).endsWith("/approve") && String(init?.body).includes(REACH.hash))).toBe(true));
    expect(fetch.mock.calls.some(([url]) => String(url).includes(encodeURIComponent(`:${REACH.hash}`)))).toBe(true);
  });

  it("leaves the approving product unnamed where the read cut it (AFK-12454)", async () => {
    stubBoard(true, { status: 200, body: {} }, { on: true, runs: [], reach: { ...REACH, declared: { ...REACH.declared, approverId: null, approvedBy: null } } });
    render(<Pane todo={clickOp(onTickets)} />);
    const facts = screen.getByRole("region", { name: "Once it's done" });
    await waitFor(() => expect(facts.textContent).toContain("Declared by"));
    const dt = [...facts.querySelectorAll("dt")].find((d) => d.textContent === "Declared by")!;
    expect(dt.nextElementSibling!.textContent).toBe(`Acme · approved by the Security lead of a product you can't see on ${momentDayWords(REACH.declared.approvedAt)}`);
  });

  it("reads row P3 where no plan stands: Nowhere yet with why, a line in Approve's place, and Do it myself", async () => {
    const why = "declared platforms are off on this AFK, and an Admin at All clients turns them on in Settings";
    stubBoard(true, { status: 200, body: {} }, { on: true, runs: [], reach: { ...REACH, hosts: [], refused: why } });
    render(<Pane todo={clickOp(onTickets)} />);
    await waitFor(() => expect(screen.getByText(`Nowhere yet: ${why}`)).toBeTruthy());
    expect(screen.getByText(`afk can't start a browser for this click op: ${why}.`)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Do it myself" })).toBeTruthy();
  });

  it("reads row P8's refusal after a colon with its first word small", async () => {
    stubBoard(true, { status: 200, body: {} }, { on: true, runs: [], reach: { ...REACH, hosts: [], refused: "No click-op platform called Fixture tickets reaches Box office: afk's own are GitHub and Vercel." } });
    render(<Pane todo={clickOp(onTickets)} />);
    await waitFor(() => expect(screen.getByText("Nowhere yet: no click-op platform called Fixture tickets reaches Box office: afk's own are GitHub and Vercel")).toBeTruthy());
  });
});

