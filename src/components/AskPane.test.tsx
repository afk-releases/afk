// @vitest-environment jsdom
//
// AFK-864. An ask's outcomes sit at the bottom of its steps, under *Done
// when*, in one row: Done, Can't do this…, Send as work…, Won't do….
// The three with a reason open it inline under the row; a sent-back ask
// offers no Can't do this…, and says where it went under its byline.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Todo } from "@/lib/domain/todos";
import { AskFindingBanner, AskOutcomes, AskSentBackLine, AskSteps } from "./AskPane";
import { expectAccessible } from "./test-a11y";
import { momentNearWords } from "@/lib/moment-words";
import { SightProvider } from "./SightProvider";
import { YouProvider } from "./you-context";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function ask(o: Partial<Todo> = {}): Todo {
  return {
    id: "id-AFK-1",
    ref: "AFK-1",
    productId: "p1",
    title: "Take a test tap",
    body: "",
    state: "open",
    outcome: null,
    hold: "ask",
    holdAction: null,
    askSteps: [{ text: "Open the till" }, { text: "Tap the test card" }],
    askDue: null,
    holdCheck: null,
    issue: null,
    askWorking: null,
    handedBackAt: null,
    handedBackBy: null,
    sentBackAt: null,
    sentBackReason: null,
    askRaisedAt: null,
    askTicks: null,
    askTicksRewrite: null,
    clickOp: null,
    ...o,
  } as Todo;
}

function Pane({ todo }: { todo: Todo }) {
  return (
    <>
      <AskSentBackLine todo={todo} />
      <AskSteps todo={todo} onFinding={() => {}} />
      <AskFindingBanner finding={{ outcome: "not_yet", message: "The card wasn't read.", at: 0 }} closing={false} onCloseAnyway={() => {}} />
      <AskOutcomes todo={todo} busy={false} onDone={() => {}} />
    </>
  );
}

const labels = () => screen.getByRole("group", { name: "What you can do with this ask" }).querySelectorAll("button");

describe("an ask's outcomes", () => {
  it("read as accessible to axe, sent back and with a reason open (Q8)", async () => {
    const sentBackAt = new Date(Date.now() - 5 * 60_000).toISOString();
    render(<Pane todo={ask({ sentBackAt, sentBackReason: "step 2: no connection" })} />);
    await expectAccessible(document.body, "AskPane");
    fireEvent.click(screen.getByRole("button", { name: "Won't do…" }));
    expect(screen.getByPlaceholderText("Why you won't do it")).toBeTruthy();
    await expectAccessible(document.body, "AskPane");
  });

  it("are one row under Done when, in order, with the banner just above it", () => {
    const { container } = render(<Pane todo={ask()} />);
    expect([...labels()].map((b) => b.textContent)).toEqual(["Done", "Can't do this…", "Send as work…", "Won't do…"]);
    const text = container.textContent!;
    expect(text.indexOf("Done when")).toBeLessThan(text.indexOf("Not there yet"));
    expect(text.indexOf("Not there yet")).toBeLessThan(text.indexOf("Can't do this…"));
  });

  it("leave out Done on a paste ask, whose Save closes it", () => {
    render(<Pane todo={ask({ askSteps: [{ text: "Paste the key", paste: { name: "KEY", scope: "product", jobs: ["do"] } }] })} />);
    expect([...labels()].map((b) => b.textContent)).toEqual(["Can't do this…", "Send as work…", "Won't do…"]);
  });

  it("open a reason inline, and send Can't do this… to the send-back route", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    render(<Pane todo={ask()} />);
    fireEvent.click(screen.getByRole("button", { name: "Can't do this…" }));
    const field = screen.getByLabelText("What happened");
    const send = screen.getByRole("button", { name: "Send back" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: "no connection" } });
    fireEvent.click(send);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledWith("/api/todos/AFK-1/send-back", expect.objectContaining({ method: "POST", body: JSON.stringify({ reason: "no connection", step: 1 }) }));
    await waitFor(() => expect(screen.queryByLabelText("What happened")).toBeNull());
  });

  it("send Won't do… as a close with its reason, and say a refusal under the field", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: "AFK-1 is not an open ask" }), { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    render(<Pane todo={ask()} />);
    fireEvent.click(screen.getByRole("button", { name: "Won't do…" }));
    fireEvent.change(screen.getByPlaceholderText("Why you won't do it"), { target: { value: "moot" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Won't do" }).at(-1)!);
    await screen.findByText("AFK-1 is not an open ask");
    expect(fetch).toHaveBeenCalledWith(
      "/api/todos/AFK-1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ state: "closed", outcome: "wont_do", reason: "moot" }) }),
    );
  });

  it("on a sent-back ask, drop Can't do this… and say where it went", () => {
    const sentBackAt = new Date(Date.now() - 5 * 60_000).toISOString();
    render(<Pane todo={ask({ sentBackAt, sentBackReason: "step 2: no connection" })} />);
    expect([...labels()].map((b) => b.textContent)).toEqual(["Done", "Send as work…", "Won't do…"]);
    expect(screen.getByText(/It comes back to your Inbox once the ops manager rewrites the steps/).textContent).toMatch(
      /^Sent back to the ops manager .+: step 2: no connection\. It comes back/,
    );
  });

  it("say nothing of a send-back once the ask is raised again", () => {
    const sentBackAt = new Date(Date.now() - 60 * 60_000).toISOString();
    render(<Pane todo={ask({ sentBackAt, sentBackReason: "x", askRaisedAt: new Date().toISOString() })} />);
    expect(screen.queryByText(/Sent back to/)).toBeNull();
    expect(screen.getByRole("button", { name: "Can't do this…" })).toBeTruthy();
  });
});

// AFK-2771: a paste step's field is a Member's, as POST /api/todos/[id]/paste's need says: a Viewer reads the step alone.
describe("a paste step by role", () => {
  const paste = ask({ askSteps: [{ text: "Paste the key", paste: { name: "KEY", scope: "product", jobs: ["do"] } }] });
  const as = (role: "viewer" | "member" | "admin") => ({ all: null, clients: {}, products: { p1: role } });
  it.each(["member", "admin"] as const)("draws a %s the field and its Save", (role) => {
    render(
      <SightProvider sight={as(role)}>
        <AskSteps todo={paste} onFinding={() => {}} />
      </SightProvider>,
    );
    expect(screen.getByPlaceholderText("Paste the key")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
  });
  it("draws a Viewer the step with no field", () => {
    render(
      <SightProvider sight={as("viewer")}>
        <AskSteps todo={paste} onFinding={() => {}} />
      </SightProvider>,
    );
    expect(screen.getByText("Paste the key")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Paste the key")).toBeNull();
  });
});

// AFK-10866: each step's number is its tick, a ticked step folds, and the step you're on is marked.
describe("an ask's ticks", () => {
  const you = { id: "person-you", name: "Ada Fixture" };
  const bea = { id: "person-bea", name: "Bea Acme" };
  const four = [{ text: "Save the script" }, { text: "Run it in a terminal" }, { text: "Paste the line it prints" }, { text: "Read the restarts" }];
  const at = new Date().toISOString();
  const halfway = ask({
    askSteps: four,
    askTicks: [
      { step: 1, text: "Save the script", by: you, at },
      { step: 2, text: "Run it in a terminal", by: bea, at },
    ],
  });
  const as = (role: "viewer" | "member") => ({ all: null, clients: {}, products: { p1: role } });
  const draw = (todo: Todo, role: "viewer" | "member" = "member", plain = false) =>
    render(
      <YouProvider you={{ id: you.id, name: you.name } as never}>
        <SightProvider sight={as(role)}>
          <AskSteps todo={todo} onFinding={() => {}} plain={plain} />
        </SightProvider>
      </YouProvider>,
    );

  it("read as accessible to axe, halfway and with a folded step opened (Q8)", async () => {
    draw(halfway);
    await expectAccessible(document.body, "AskPane");
    fireEvent.click(screen.getByRole("button", { name: /^Run it in a terminal/ }));
    await expectAccessible(document.body, "AskPane");
  });

  it("make each number a checkbox named for its step, the ticked ones checked, and count them in the header", () => {
    draw(halfway);
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-checked")])).toEqual([
      ["Step 1 done", "true"],
      ["Step 2 done", "true"],
      ["Step 3 done", "false"],
      ["Step 4 done", "false"],
    ]);
    expect(screen.getByText("Steps · 2 of 4 done")).toBeTruthy();
  });

  it("fold a ticked step to its words and time, naming another person beside theirs, and mark the step you're on", () => {
    const { container } = draw(halfway);
    const mine = screen.getByRole("button", { name: /^Save the script/ });
    expect(mine.getAttribute("aria-expanded")).toBe("false");
    expect(mine.textContent).not.toContain("Ada");
    expect(screen.getByRole("button", { name: /^Run it in a terminal/ }).textContent).toContain("Bea Acme · ");
    const here = container.querySelector('li[aria-current="step"]')!;
    expect(here.textContent).toContain("Paste the line it prints");
  });

  it("open a folded step on a press, where it can be unticked, and send a tick to the tick route", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    draw(halfway);
    fireEvent.click(screen.getByRole("button", { name: /^Run it in a terminal/ }));
    expect(screen.getByRole("button", { name: /fold step 2$/ }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 2 done" }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledWith("/api/todos/id-AFK-1/tick", expect.objectContaining({ method: "POST", body: JSON.stringify({ step: 2, done: false }) }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 3 done" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(fetch).toHaveBeenLastCalledWith("/api/todos/id-AFK-1/tick", expect.objectContaining({ body: JSON.stringify({ step: 3, done: true }) }));
  });

  it("show a Viewer the ticks with nothing to press", () => {
    draw(halfway, "viewer");
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
    expect(screen.getByText("Steps · 2 of 4 done")).toBeTruthy();
    expect(screen.getByText("Step 1, done:")).toBeTruthy();
  });

  it("offer no tick on an ask sent back", () => {
    draw(ask({ ...halfway, sentBackAt: new Date(Date.now() - 60_000).toISOString(), sentBackReason: "step 3" }));
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
  });

  it("draw plain numbers with no ticks where the steps are a click op's beside Approve", () => {
    draw(halfway, "member", true);
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
    expect(screen.getByText("Steps · 4")).toBeTruthy();
    expect(screen.getByText("Save the script")).toBeTruthy();
  });

  it("say which steps kept their ticks after a rewrite that cleared one", () => {
    draw({ ...halfway, askTicksRewrite: { at, from: 3, kept: [1, 2] } });
    expect(screen.getByRole("status").textContent).toBe("The ops manager rewrote the steps from step 3. Steps 1 and 2 are still ticked.");
  });

  it("give Done the primary fill once every step is ticked, and the soft fill before", () => {
    const { unmount } = render(<AskOutcomes todo={halfway} busy={false} onDone={() => {}} />);
    expect(screen.getByRole("button", { name: "Done" }).className).toContain("bg-primary-soft");
    unmount();
    const all = { ...halfway, askTicks: four.map((s, i) => ({ step: i + 1, text: s.text, by: you, at })) };
    render(<AskOutcomes todo={all} busy={false} onDone={() => {}} />);
    expect(screen.getByRole("button", { name: "Done" }).className).not.toContain("bg-primary-soft");
  });
});

// AFK-11179: a press draws at once, a second press is sent after the first, and the steps draw from the tick route's answer.
describe("an ask's tick as it is pressed", () => {
  const you = { id: "person-you", name: "Ada Fixture" };
  const bea = { id: "person-bea", name: "Bea Acme" };
  const four = [{ text: "Save the script" }, { text: "Run it in a terminal" }, { text: "Paste the line it prints" }, { text: "Read the restarts" }];
  const at = new Date().toISOString();
  const tick = (step: number, by = you) => ({ step, text: four[step - 1].text, by, at });
  const fresh = ask({ askSteps: four, askTicks: [tick(1)] });
  const draw = (todo: Todo) =>
    render(
      <YouProvider you={{ id: you.id, name: you.name } as never}>
        <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
          <AskSteps todo={todo} onFinding={() => {}} />
        </SightProvider>
      </YouProvider>,
    );
  /** A fetch whose answers the test gives, one per call, in order. */
  function held() {
    const calls: { body: unknown; answer: (status: number, data: unknown) => void }[] = [];
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve) => {
          calls.push({ body: JSON.parse(String(init.body)), answer: (status, data) => resolve(new Response(JSON.stringify(data), { status })) });
        }),
    );
    vi.stubGlobal("fetch", fetch);
    return calls;
  }
  const box = (n: number) => screen.getByRole("checkbox", { name: `Step ${n} done` });

  it("draws the check and folds the step at once, the circle never greying while the write is out", async () => {
    const calls = held();
    draw(fresh);
    fireEvent.click(box(2));
    expect(box(2).getAttribute("aria-checked")).toBe("true");
    expect((box(2) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("button", { name: /^Run it in a terminal/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Steps · 2 of 4 done")).toBeTruthy();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toEqual({ step: 2, done: true });
  });

  it("draws the number at once on an untick, and opens the step", async () => {
    const calls = held();
    draw(fresh);
    fireEvent.click(box(1));
    expect(box(1).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("button", { name: /^Save the script/ })).toBeNull();
    expect(screen.getByText("Save the script")).toBeTruthy();
    await waitFor(() => expect(calls[0]?.body).toEqual({ step: 1, done: false }));
  });

  it("puts the step back where the write is refused, saying why under the steps", async () => {
    const calls = held();
    draw(fresh);
    fireEvent.click(box(2));
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0].answer(409, { error: "AFK-1 is not an open ask" });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("AFK-1 is not an open ask"));
    expect(box(2).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Steps · 1 of 4 done")).toBeTruthy();
  });

  it("draws from the todo the tick route answers with, before the page's next read", async () => {
    const calls = held();
    draw(fresh);
    fireEvent.click(box(2));
    await waitFor(() => expect(calls).toHaveLength(1));
    // The answer carries Bea's tick of step 4 too, which the page's read hasn't brought yet.
    calls[0].answer(200, { todo: { ...fresh, askTicks: [tick(1), tick(2), tick(4, bea)] } });
    await waitFor(() => expect(screen.getByText("Steps · 3 of 4 done")).toBeTruthy());
    expect(screen.getByRole("button", { name: /^Read the restarts/ }).textContent).toContain("Bea Acme · ");
    fireEvent.click(box(2));
    expect(box(2).getAttribute("aria-checked")).toBe("false");
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body).toEqual({ step: 2, done: false });
  });

  it("draws a second press while the first write is out, and sends it once the first returns, so afk ends holding what the circle shows", async () => {
    const calls = held();
    draw(fresh);
    fireEvent.click(box(3));
    fireEvent.click(box(3));
    expect(box(3).getAttribute("aria-checked")).toBe("false");
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toEqual({ step: 3, done: true });
    calls[0].answer(200, { todo: { ...fresh, askTicks: [tick(1), tick(3)] } });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body).toEqual({ step: 3, done: false });
    // Still the number while the second write is out, though afk's first answer holds the tick.
    expect(box(3).getAttribute("aria-checked")).toBe("false");
    calls[1].answer(200, { todo: { ...fresh, askTicks: [tick(1)] } });
    await waitFor(() => expect(screen.getByText("Steps · 1 of 4 done")).toBeTruthy());
    expect(box(3).getAttribute("aria-checked")).toBe("false");
    expect(calls).toHaveLength(2);
  });

  it("sends nothing more where presses come back to what the first write sends", async () => {
    const calls = held();
    draw(fresh);
    fireEvent.click(box(3));
    fireEvent.click(box(3));
    fireEvent.click(box(3));
    expect(box(3).getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0].answer(200, { todo: { ...fresh, askTicks: [tick(1), tick(3)] } });
    await waitFor(() => expect(screen.getByText("Steps · 2 of 4 done")).toBeTruthy());
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(1);
  });

  it("draws a step's first paragraph with no top margin, over the prose's own", () => {
    const { container } = draw(ask({ askSteps: [{ text: "Run this:\n\n```sh\nafk version\n```\n\nThen come back." }] }));
    const words = container.querySelector(".prose-doc")!.parentElement!;
    // An important utility, since `.prose-doc p`'s margin is unlayered and beats any layered one (AFK-11179).
    expect(words.className).toContain("[&_.prose-doc>:first-child]:mt-0!");
    expect(words.className).not.toContain("[&_p]:my-0");
  });
});

// AFK-10867: a step's fields, drawn under its words, saved by its tick, shown under its folded line, and held for Done.
describe("an ask's answers", () => {
  const you = { id: "person-you", name: "Ada Fixture" };
  const at = new Date().toISOString();
  const version = { kind: "text" as const, name: "VERSION_SHOWN", label: "The line it prints", pattern: "^afk [0-9a-f]{7}$", example: "afk 0000000" };
  const restarts = { kind: "choice" as const, name: "RESTARTS", label: "Restarts since 10:16", options: ["None", "Once", "2 to 5", "6 to 20", "More than 20"] };
  const seen = { kind: "choice" as const, name: "SEEN", label: "What the bar shows", options: ["A version", "Nothing", "An error"] };
  const steps = [
    { text: "Save the script" },
    { text: "Paste the line it prints", fields: [version] },
    { text: "Read the restarts", fields: [restarts] },
    { text: "Read the status bar", fields: [seen] },
  ];
  const fresh = ask({ askSteps: steps });
  const draw = (todo: Todo, drafts?: { current: Record<number, Record<string, string>> }) =>
    render(
      <YouProvider you={{ id: you.id, name: you.name } as never}>
        <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
          <AskSteps todo={todo} onFinding={() => {}} drafts={drafts} />
        </SightProvider>
      </YouProvider>,
    );

  it("read as accessible to axe, with a text field, five choices as radios and three as the segmented control (Q8)", async () => {
    draw(fresh);
    const text = screen.getByLabelText("The line it prints") as HTMLInputElement;
    expect(text.placeholder).toBe("afk 0000000");
    expect(screen.getByRole("radiogroup", { name: "Restarts since 10:16" }).getAttribute("data-slot")).toBe("radio-list");
    expect(screen.getByRole("radiogroup", { name: "What the bar shows" }).getAttribute("data-slot")).toBe("segmented");
    expect(screen.getByText("Done when").parentElement!.textContent).toContain("you press Done with every step answered.");
    await expectAccessible(document.body, "AskPane");
  });

  it("check a step's answers in the pane before its tick, and say a refusal under that field, the step staying open", async () => {
    const error = "That doesn't look like The line it prints: it should look like afk 0000000.";
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    draw(fresh);
    fireEvent.change(screen.getByLabelText("The line it prints"), { target: { value: "c936a87" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 2 done" }));
    // The pattern is checked here, as the server checks it, so no check is drawn and nothing is sent (AFK-11179).
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "Step 2 done" }).getAttribute("aria-checked")).toBe("false");
    const field = screen.getByLabelText("The line it prints");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(field.getAttribute("aria-describedby")!)!.textContent).toBe(error);
    // A refusal of a press afk only records shows where the region shows it, as an alert (the UX standard, AFK-11182).
    expect(screen.getByRole("alert").textContent).toBe(error);
    await expectAccessible(document.body, "AskPane");
  });

  it("send a step's answers with its tick, and put the step back open with the server's refusal under its field", async () => {
    const error = "That looks like a key: paste a key into its own step.";
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error, field: "VERSION_SHOWN" }), { status: 400 }));
    vi.stubGlobal("fetch", fetch);
    draw(fresh);
    fireEvent.change(screen.getByLabelText("The line it prints"), { target: { value: "afk c936a87" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 2 done" }));
    expect(screen.getByRole("checkbox", { name: "Step 2 done" }).getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(screen.getByText(error)).toBeTruthy());
    expect(fetch).toHaveBeenCalledWith(
      "/api/todos/id-AFK-1/tick",
      expect.objectContaining({ body: JSON.stringify({ step: 2, done: true, answers: { VERSION_SHOWN: "afk c936a87" } }) }),
    );
    expect(screen.getByRole("checkbox", { name: "Step 2 done" }).getAttribute("aria-checked")).toBe("false");
    const field = screen.getByLabelText("The line it prints") as HTMLInputElement;
    expect(field.value).toBe("afk c936a87");
    expect(field.getAttribute("aria-invalid")).toBe("true");
  });

  it("say a tick refusal that names no field as an alert under the steps, the step staying unticked", async () => {
    const error = "AFK-1 is sent back — its steps can be ticked once the ops manager rewrites them";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error }), { status: 409 })));
    draw(fresh);
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 1 done" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(error));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("checkbox", { name: "Step 1 done" }).getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector("[aria-invalid]")).toBeNull();
  });

  it("show a folded step's answer under its line", () => {
    draw(ask({ askSteps: steps, askTicks: [{ step: 2, text: steps[1].text, by: you, at, fields: [version], answers: { VERSION_SHOWN: "afk c936a87" } }] }));
    const folded = screen.getByRole("button", { name: /^Paste the line it prints/ });
    expect(folded.textContent).toContain("The line it prints afk c936a87");
  });

  it("hold what the pane has unticked for Done, and drop a step once its tick saves it", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const drafts = { current: {} as Record<number, Record<string, string>> };
    draw(fresh, drafts);
    fireEvent.click(screen.getByRole("radio", { name: "More than 20" }));
    fireEvent.change(screen.getByLabelText("The line it prints"), { target: { value: "afk c936a87" } });
    await waitFor(() => expect(drafts.current).toEqual({ 2: { VERSION_SHOWN: "afk c936a87" }, 3: { RESTARTS: "More than 20" } }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 2 done" }));
    await waitFor(() => expect(drafts.current).toEqual({ 3: { RESTARTS: "More than 20" } }));
  });

  it("read a plain slot filed before fields as one text field, with no Save", () => {
    draw(ask({ askSteps: [{ text: "Copy the ID", paste: { name: "CUSTOMER_ID", plain: true } }] }));
    expect(screen.getByLabelText("CUSTOMER_ID")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });
});

// AFK-11610: an option of a choice can ask for a few words after it, on one line under the choice.
describe("a choice whose option asks for words", () => {
  const you = { id: "person-you", name: "Ada Fixture" };
  const page = { kind: "choice" as const, name: "PAGE", label: "The App's page", options: ["As listed", "Differs"], then: { Differs: { label: "What differs", example: "Webhook is active" } } };
  const steps = [{ text: "Open the page" }, { text: "Compare the page with the list", fields: [page] }];
  const draw = (todo: Todo, o: { drafts?: { current: Record<number, Record<string, string>> }; finding?: Parameters<typeof AskSteps>[0]["finding"] } = {}) =>
    render(
      <YouProvider you={{ id: you.id, name: you.name } as never}>
        <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
          <AskSteps todo={todo} onFinding={() => {}} drafts={o.drafts} finding={o.finding} />
        </SightProvider>
      </YouProvider>,
    );

  it("show one line under the choice once that option is picked, labelled as its then says, and hide and clear it when another is", async () => {
    const drafts = { current: {} as Record<number, Record<string, string>> };
    draw(ask({ askSteps: steps }), { drafts });
    expect(screen.queryByLabelText("What differs")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Differs" }));
    const words = screen.getByLabelText("What differs") as HTMLInputElement;
    expect(words.placeholder).toBe("Webhook is active");
    fireEvent.change(words, { target: { value: "Webhook is active" } });
    await waitFor(() => expect(drafts.current).toEqual({ 2: { PAGE: "Differs", "PAGE:then": "Webhook is active" } }));
    await expectAccessible(document.body, "AskPane");
    fireEvent.click(screen.getByRole("radio", { name: "As listed" }));
    expect(screen.queryByLabelText("What differs")).toBeNull();
    await waitFor(() => expect(drafts.current).toEqual({ 2: { PAGE: "As listed", "PAGE:then": "" } }));
    fireEvent.click(screen.getByRole("radio", { name: "Differs" }));
    expect((screen.getByLabelText("What differs") as HTMLInputElement).value).toBe("");
  });

  it("refuse the step's tick while the words are empty, with the reason under them as an alert, sending nothing", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    draw(ask({ askSteps: steps }));
    fireEvent.click(screen.getByRole("radio", { name: "Differs" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 2 done" }));
    expect(fetch).not.toHaveBeenCalled();
    const words = screen.getByLabelText("What differs");
    expect(words.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("Give What differs.");
    expect(document.getElementById(words.getAttribute("aria-describedby")!)!.textContent).toBe("Give What differs.");
    fireEvent.change(words, { target: { value: "Webhook is active" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 2 done" }));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "/api/todos/id-AFK-1/tick",
        expect.objectContaining({ body: JSON.stringify({ step: 2, done: true, answers: { PAGE: "Differs", "PAGE:then": "Webhook is active" } }) }),
      ),
    );
  });

  it("say Done's refusal of the words under them, naming the step", () => {
    draw(ask({ askSteps: steps }), { finding: { outcome: "not_yet", message: "Step 2: Give What differs.", at: Date.now(), step: 2, field: "PAGE:then" } });
    fireEvent.click(screen.getByRole("radio", { name: "Differs" }));
    const words = screen.getByLabelText("What differs");
    expect(words.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("Step 2: Give What differs.");
  });

  it("show the option and its words on the folded step", () => {
    const at = new Date().toISOString();
    draw(ask({ askSteps: steps, askTicks: [{ step: 2, text: steps[1].text, by: you, at, fields: [page], answers: { PAGE: "Differs", "PAGE:then": "Webhook is active" } }] }));
    expect(screen.getByRole("button", { name: /^Compare the page with the list/ }).textContent).toContain("The App's page Differs: Webhook is active");
  });
});

// AFK-10868: a box for what a command printed, saved by its step's tick with its secrets taken out, and named on its folded line.
describe("what a command printed", () => {
  const you = { id: "person-you", name: "Ada Fixture" };
  const at = new Date().toISOString();
  const log = { kind: "output" as const, name: "LOG", label: "What it printed" };
  const steps = [{ text: "Save the script" }, { text: "Run it, and paste all of what it printed", fields: [log] }];
  const fresh = ask({ askSteps: steps });
  const printed = ["reading · 26 Nov 2026", "env        ANTHROPIC_API_KEY=[redacted: Anthropic key …e09z]", ...Array.from({ length: 39 }, (_, i) => `line ${i + 3}`)].join("\n");
  const ticked = ask({ askSteps: steps, askTicks: [{ step: 2, text: steps[1].text, by: you, at, fields: [log], answers: { LOG: "41 lines" } }] });
  const outputs = [{ step: 2, name: "LOG", text: printed }];
  const draw = (todo: Todo, o: { outputs?: typeof outputs; saveOutputs?: { current: (() => Promise<boolean>) | null } } = {}) =>
    render(
      <YouProvider you={{ id: you.id, name: you.name } as never}>
        <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
          <AskSteps todo={todo} onFinding={() => {}} outputs={o.outputs} saveOutputs={o.saveOutputs} />
        </SightProvider>
      </YouProvider>,
    );

  it("takes a many-line paste in a box that scrolls, with the line count under it, and reads as accessible to axe (criterion 1)", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    draw(fresh);
    const box = screen.getByLabelText("What it printed") as HTMLTextAreaElement;
    expect(box.tagName).toBe("TEXTAREA");
    expect(box.className).toContain("overflow-auto");
    fireEvent.change(box, { target: { value: printed } });
    expect(document.getElementById(box.getAttribute("aria-describedby")!)!.textContent).toBe("41 lines");
    // Nothing unredacted is kept in the browser (criterion 3): the draft lives in the pane alone.
    expect(setItem).not.toHaveBeenCalled();
    await expectAccessible(document.body, "AskPane");
  });

  it("refuses under the box, sending nothing, an output past the tick's 64 KB", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    draw(fresh);
    fireEvent.change(screen.getByLabelText("What it printed"), { target: { value: "x".repeat(70 * 1024) } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 2 done" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That is 71 KB, and afk keeps at most 64 KB of what a command printed. Paste the part the step asks for."));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("words the server's 413 the same way, never as the raw error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "a body here is at most 65536 bytes" }), { status: 413 })));
    draw(fresh);
    fireEvent.change(screen.getByLabelText("What it printed"), { target: { value: "a short log" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 2 done" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/^That is 1 KB, and afk keeps at most 64 KB of what a command printed\./));
  });

  it("reads folded as its line count and what afk took out (criteria 6 and 10)", () => {
    draw(ticked, { outputs });
    const folded = screen.getByRole("button", { name: /^Run it, and paste/ });
    expect(folded.textContent).toContain("What it printed 41 lines · 1 Anthropic key taken out");
  });

  it("shows, opened again, each secret as its typed placeholder with the line naming its type under the box", async () => {
    draw(ticked, { outputs });
    fireEvent.click(screen.getByRole("button", { name: /^Run it, and paste/ }));
    const box = screen.getByRole("textbox", { name: "What it printed" });
    expect(box.getAttribute("aria-readonly")).toBe("true");
    expect(box.querySelector("mark")!.textContent).toBe("[redacted: Anthropic key …e09z]");
    expect(screen.getByText("afk took out 1 secret before saving: an Anthropic key. If it was live, rotate it.")).toBeTruthy();
    await expectAccessible(document.body, "AskPane");
  });

  it("folds a ticked output at once to its line count, never its words, while afk has not answered", async () => {
    // A fetch that never answers: the press is drawn, the saved output not yet read.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    draw(fresh);
    const key = `sk-ant-api03-${"Fixture0".repeat(5)}9z`;
    fireEvent.change(screen.getByLabelText("What it printed"), { target: { value: `first line\nANTHROPIC_API_KEY=${key}\nlast line` } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Step 2 done" }));
    const folded = await screen.findByRole("button", { name: /^Run it, and paste/ });
    expect(folded.textContent).toContain("What it printed 3 lines");
    expect(folded.textContent).not.toContain("first line");
    expect(folded.textContent).not.toContain(key);
  });

  it("ticks a step holding an unsaved output before Done, and stops Done at a refusal", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ todo: {} }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const saveOutputs = { current: null as (() => Promise<boolean>) | null };
    draw(fresh, { saveOutputs });
    fireEvent.change(screen.getByLabelText("What it printed"), { target: { value: "ok\nfine" } });
    await waitFor(() => expect(saveOutputs.current).not.toBeNull());
    expect(await saveOutputs.current!()).toBe(true);
    expect(fetch).toHaveBeenCalledWith("/api/todos/id-AFK-1/tick", expect.objectContaining({ body: JSON.stringify({ step: 2, done: true, answers: { LOG: "ok\nfine" } }) }));
    fetch.mockImplementation(async () => new Response(JSON.stringify({ error: "Give What it printed.", field: "LOG" }), { status: 400 }));
    fireEvent.change(screen.getByLabelText("What it printed"), { target: { value: "again" } });
    expect(await saveOutputs.current!()).toBe(false);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Give What it printed."));
  });
});

describe("Can't do this… at a step (AFK-10869)", () => {
  const you = { id: "person-you", name: "Ada Fixture" };
  const bea = { id: "person-bea", name: "Bea Acme" };
  const four = [{ text: "Save the script" }, { text: "Run it in a terminal" }, { text: "Paste the line it prints" }, { text: "Read the restarts" }];
  const at = new Date().toISOString();
  const halfway = (o: Partial<Todo> = {}) =>
    ask({
      askSteps: four,
      askTicks: [
        { step: 1, text: "Save the script", by: you, at },
        { step: 2, text: "Run it in a terminal", by: bea, at },
      ],
      ...o,
    });
  const draw = (todo: Todo, output?: string) =>
    render(
      <YouProvider you={{ id: you.id, name: you.name } as never}>
        <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
          <AskSentBackLine todo={todo} output={output} />
          <AskSteps todo={todo} onFinding={() => {}} />
          <AskOutcomes todo={todo} busy={false} onDone={() => {}} />
        </SightProvider>
      </YouProvider>,
    );

  it("stays one press whose form holds At step at the step you're on, What happened and What it printed, read as accessible to axe (criterion 1)", async () => {
    draw(halfway());
    expect([...labels()].filter((b) => b.textContent === "Can't do this…")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Can't do this…" }));
    expect(screen.getByRole("combobox", { name: "At step" }).textContent).toContain("3 · Paste the line it prints");
    expect([screen.getByLabelText("What happened"), screen.getByLabelText("What it printed, if anything")].map((f) => f.tagName)).toEqual(["TEXTAREA", "TEXTAREA"]);
    await expectAccessible(document.body, "AskPane");
  });

  it("sends the step and what it printed with the reason", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    draw(halfway());
    fireEvent.click(screen.getByRole("button", { name: "Can't do this…" }));
    fireEvent.change(screen.getByLabelText("What happened"), { target: { value: "It says No such file or directory." } });
    fireEvent.change(screen.getByLabelText("What it printed, if anything"), { target: { value: "cat: version: No such file or directory\n" } });
    expect(screen.getByText("1 line")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send back" }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledWith(
      "/api/todos/AFK-1/send-back",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ reason: "It says No such file or directory.", step: 3, output: "cat: version: No such file or directory\n" }) }),
    );
  });

  it("refuses under the box, sending nothing, what it printed past 64 KB", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    draw(halfway());
    fireEvent.click(screen.getByRole("button", { name: "Can't do this…" }));
    fireEvent.change(screen.getByLabelText("What happened"), { target: { value: "too much" } });
    fireEvent.change(screen.getByLabelText("What it printed, if anything"), { target: { value: "y".repeat(65 * 1024) } });
    expect(screen.getByRole("alert").textContent).toMatch(/^That is 66 KB, and afk keeps at most 64 KB of what a command printed\./);
    expect((screen.getByRole("button", { name: "Send back" }) as HTMLButtonElement).disabled).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("names the step in the sent-back line, and what went with it, naming what afk took out (criterion 2)", () => {
    const sentBackAt = new Date(Date.now() - 4 * 60_000).toISOString();
    draw(halfway({ sentBackAt, sentBackStep: 3, sentBackReason: "It says No such file or directory" }), "cat: no such file\nenv KEY=[redacted: Anthropic key …4f2a]");
    expect(screen.getByText(/It comes back to your Inbox/).textContent).toMatch(
      /^Sent back to the ops manager 4 min(utes)? ago, at step 3: It says No such file or directory\. It comes back to your Inbox once the ops manager rewrites the steps\. What it printed went with it: 2 lines\.$/,
    );
    expect(screen.getByText(/^afk took out 1 secret before sending: an Anthropic key\./)).toBeTruthy();
  });

  it("marks the step it was sent back at, with the reason under its words, in place of the step you're on", () => {
    const sentBackAt = new Date(Date.now() - 4 * 60_000).toISOString();
    const { container } = draw(halfway({ sentBackAt, sentBackStep: 3, sentBackReason: "It says No such file or directory" }));
    expect(screen.getByText("Sent back here").parentElement!.textContent).toBe("Sent back here · It says No such file or directory");
    expect(container.querySelector("[aria-current=step]")).toBeNull();
    expect(screen.getByText("3").className).toContain("border-warning");
  });

  it("says after a rewrite who sent it back and when: you, another person by name, and with no tick standing the first sentence alone (criterion 4)", () => {
    // An hour before now, on the real clock, so the words are the reader's own whenever this runs.
    const sentAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const time = momentNearWords(sentAt);
    const rewritten = (by: typeof you, o: Partial<Todo> = {}) =>
      halfway({ askTicksRewrite: { at, from: 3, kept: [1, 2], sentBack: { at: sentAt, by } }, ...o });
    draw(rewritten(you));
    expect(screen.getByRole("status").textContent).toBe(`The ops manager rewrote the steps from step 3 after you sent it back at ${time}. Steps 1 and 2 are still ticked.`);
    cleanup();
    draw(rewritten(bea));
    expect(screen.getByRole("status").textContent).toContain("after Bea Acme sent it back at");
    cleanup();
    draw(halfway({ askTicks: null, askTicksRewrite: { at, from: 3, kept: [], sentBack: { at: sentAt, by: you }, noTicks: true } }));
    expect(screen.getByRole("status").textContent).toBe(`The ops manager rewrote the steps from step 3 after you sent it back at ${time}.`);
  });
});

// AFK-14716: an untick opens the step with its answers still in its fields, and an output just ticked shows what the tick route answered.
describe("an untick of a step holding answers", () => {
  const you = { id: "person-you", name: "Ada Fixture" };
  const at = new Date().toISOString();
  const version = { kind: "text" as const, name: "VERSION_SHOWN", label: "The line it prints" };
  const page = { kind: "choice" as const, name: "PAGE", label: "The App's page", options: ["As listed", "Differs"], then: { Differs: { label: "What differs", example: "Webhook is active" } } };
  const log = { kind: "output" as const, name: "LOG", label: "What it printed" };
  const trace = { kind: "output" as const, name: "TRACE", label: "What the trace printed" };
  const steps = [
    { text: "Save the script" },
    { text: "Read the version and the page", fields: [version, page] },
    { text: "Run it, and paste all of what it printed", fields: [log] },
    { text: "Run the trace, and paste what it printed", fields: [trace] },
  ];
  const answers2 = { VERSION_SHOWN: "afk c936a87", PAGE: "Differs", "PAGE:then": "Webhook is off" };
  const printed = ["reading · 26 Nov 2026", "env        ANTHROPIC_API_KEY=[redacted: Anthropic key …e09z]", "done"].join("\n");
  const tick2 = { step: 2, text: steps[1].text, by: you, at, fields: [version, page], answers: answers2 };
  const tick3 = { step: 3, text: steps[2].text, by: you, at, fields: [log], answers: { LOG: "3 lines" } };
  const ticked = ask({ askSteps: steps, askTicks: [tick2, tick3] });
  const outputs = [{ step: 3, name: "LOG", text: printed }];
  type Drafts = { current: Record<number, Record<string, string>> };
  const draw = (todo: Todo, o: { drafts?: Drafts; outputs?: typeof outputs } = {}) =>
    render(
      <YouProvider you={{ id: you.id, name: you.name } as never}>
        <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
          <AskSteps todo={todo} onFinding={() => {}} drafts={o.drafts} outputs={o.outputs} />
        </SightProvider>
      </YouProvider>,
    );
  /** A fetch whose answers the test gives, one per call, in order. */
  function held() {
    const calls: { body: { step: number; done: boolean; answers?: Record<string, string> }; answer: (status: number, data: unknown) => void }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((resolve) => {
            calls.push({ body: JSON.parse(String(init.body)), answer: (status, data) => resolve(new Response(JSON.stringify(data), { status })) });
          }),
      ),
    );
    return calls;
  }
  const box = (n: number) => screen.getByRole("checkbox", { name: `Step ${n} done` });
  const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement | HTMLTextAreaElement;
  const linesUnder = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby")!)!.textContent;
  const without = (n: number) => ask({ askSteps: steps, askTicks: [tick2, tick3].filter((t) => t.step !== n) });

  it("opens the step at once with its text, its pick and the option's words in fields that take changes (criteria 1 and 2)", async () => {
    held();
    draw(ticked, { outputs });
    fireEvent.click(box(2));
    const step = () => ({
      checked: box(2).getAttribute("aria-checked"),
      text: field("The line it prints").value,
      picked: screen.getByRole("radio", { name: "Differs" }).getAttribute("aria-checked"),
      words: field("What differs").value,
      disabled: field("The line it prints").disabled,
    });
    expect(step()).toEqual({ checked: "false", text: "afk c936a87", picked: "true", words: "Webhook is off", disabled: false });
    fireEvent.change(field("The line it prints"), { target: { value: "afk 51f8173" } });
    expect(field("The line it prints").value).toBe("afk 51f8173");
  });

  it("puts what a command printed back in its box as afk kept it, placeholders and all, never the tick's line count (criterion 1)", () => {
    held();
    draw(ticked, { outputs });
    fireEvent.click(box(3));
    const out = field("What it printed");
    expect({ tag: out.tagName, value: out.value, disabled: out.disabled, lines: linesUnder(out) }).toEqual({ tag: "TEXTAREA", value: printed, disabled: false, lines: "3 lines" });
  });

  it("sends the answers as the fields hold them when ticked again, changed or not (criterion 3)", async () => {
    const calls = held();
    const drafts: Drafts = { current: {} };
    draw(ticked, { outputs, drafts });
    fireEvent.click(box(2));
    fireEvent.click(box(3));
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[0].answer(200, { todo: without(2), outputs });
    calls[1].answer(200, { todo: ask({ askSteps: steps, askTicks: [] }), outputs: [] });
    await waitFor(() => expect(screen.getByText("Steps · 4")).toBeTruthy());
    fireEvent.change(field("The line it prints"), { target: { value: "afk 51f8173" } });
    fireEvent.click(box(2));
    fireEvent.click(box(3));
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[2].body).toEqual({ step: 2, done: true, answers: { ...answers2, VERSION_SHOWN: "afk 51f8173" } });
    expect(calls[3].body).toEqual({ step: 3, done: true, answers: { LOG: printed } });
  });

  it("holds the step's answers for Done while it is unticked, and drops them where afk refuses the untick (criteria 4 and 5)", async () => {
    const calls = held();
    const drafts: Drafts = { current: {} };
    draw(ticked, { outputs, drafts });
    fireEvent.click(box(2));
    expect(drafts.current).toEqual({ 2: answers2 });
    fireEvent.change(field("What differs"), { target: { value: "Webhook is on" } });
    await waitFor(() => expect(drafts.current).toEqual({ 2: { ...answers2, "PAGE:then": "Webhook is on" } }));
    calls[0].answer(409, { error: "AFK-1 is not an open ask" });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("AFK-1 is not an open ask"));
    const folded = screen.getByRole("button", { name: /^Read the version and the page/ });
    expect([box(2).getAttribute("aria-checked"), folded.getAttribute("aria-expanded")]).toEqual(["true", "false"]);
    expect(folded.textContent).toContain("afk c936a87");
    expect(drafts.current).toEqual({});
  });

  it("keeps the answers an untick put back while the tick before it was still out (criterion 1)", async () => {
    const calls = held();
    const drafts: Drafts = { current: {} };
    draw(ask({ askSteps: steps }), { drafts });
    fireEvent.change(field("What the trace printed"), { target: { value: "one\ntwo" } });
    fireEvent.click(box(4));
    await waitFor(() => expect(calls).toHaveLength(1));
    fireEvent.click(box(4));
    const tick4 = { step: 4, text: steps[3].text, by: you, at, fields: [trace], answers: { TRACE: "2 lines" } };
    calls[0].answer(200, { todo: ask({ askSteps: steps, askTicks: [tick4] }), outputs: [{ step: 4, name: "TRACE", text: "one\ntwo" }] });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body).toEqual({ step: 4, done: false });
    calls[1].answer(200, { todo: ask({ askSteps: steps, askTicks: [] }), outputs: [] });
    await waitFor(() => expect(screen.getByText("Steps · 4")).toBeTruthy());
    expect(field("What the trace printed").value).toBe("one\ntwo");
    expect(drafts.current).toEqual({ 4: { TRACE: "one\ntwo" } });
  });

  it("shows an output just ticked, opened before the page's next read, as the tick route answered it, its line count the folded line's (criterion 6)", async () => {
    const calls = held();
    draw(ticked, { outputs });
    fireEvent.change(field("What the trace printed"), { target: { value: "alpha\nbeta\ngamma" } });
    fireEvent.click(box(4));
    await waitFor(() => expect(calls).toHaveLength(1));
    const tick4 = { step: 4, text: steps[3].text, by: you, at, fields: [trace], answers: { TRACE: "3 lines" } };
    calls[0].answer(200, { todo: ask({ askSteps: steps, askTicks: [tick2, tick3, tick4] }), outputs: [...outputs, { step: 4, name: "TRACE", text: "alpha\nbeta\ngamma" }] });
    const folded = await screen.findByRole("button", { name: /^Run the trace/ });
    await waitFor(() => expect(folded.textContent).toContain("What the trace printed 3 lines"));
    fireEvent.click(folded);
    const out = screen.getByRole("textbox", { name: "What the trace printed" });
    expect(out.textContent).toBe("alpha\nbeta\ngamma");
    expect(linesUnder(out)).toBe("3 lines");
  });

  it("draws no output from the page's read once the tick route answered without it (criterion 6)", async () => {
    const calls = held();
    draw(ticked, { outputs });
    fireEvent.click(box(3));
    await waitFor(() => expect(calls).toHaveLength(1));
    // The untick took the saved output away: the route's outputs no longer hold it, though the page's read still does.
    calls[0].answer(200, { todo: without(3), outputs: [] });
    await waitFor(() => expect(screen.getByText("Steps · 1 of 4 done")).toBeTruthy());
    fireEvent.change(field("What it printed"), { target: { value: "x\ny" } });
    fireEvent.click(box(3));
    const folded = await screen.findByRole("button", { name: /^Run it, and paste/ });
    expect(folded.textContent).toContain("What it printed 2 lines");
    expect(folded.textContent).not.toContain("taken out");
  });

  it("draws the outputs of the page's next read over those the tick route answered with (criterion 6)", async () => {
    const calls = held();
    const view = draw(ticked, { outputs });
    fireEvent.change(field("What the trace printed"), { target: { value: "alpha\nbeta\ngamma" } });
    fireEvent.click(box(4));
    await waitFor(() => expect(calls).toHaveLength(1));
    const tick4 = { step: 4, text: steps[3].text, by: you, at, fields: [trace], answers: { TRACE: "3 lines" } };
    const read = ask({ askSteps: steps, askTicks: [tick2, tick3, tick4] });
    calls[0].answer(200, { todo: read, outputs: [...outputs, { step: 4, name: "TRACE", text: "alpha\nbeta\ngamma" }] });
    await screen.findByRole("button", { name: /^Run the trace/ });
    // The page's next read brings Bea's later paste of the step.
    view.rerender(
      <YouProvider you={{ id: you.id, name: you.name } as never}>
        <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
          <AskSteps todo={{ ...read, askTicks: [tick2, tick3, { ...tick4, at: new Date(Date.now() + 1000).toISOString() }] }} onFinding={() => {}} outputs={[...outputs, { step: 4, name: "TRACE", text: "delta\nepsilon" }]} />
        </SightProvider>
      </YouProvider>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: /^Run the trace/ }).textContent).toContain("What the trace printed 2 lines"));
  });

  it("writes nothing an untick put back to the browser's storage (criterion 7)", () => {
    held();
    localStorage.clear();
    sessionStorage.clear();
    draw(ticked, { outputs });
    fireEvent.click(box(2));
    fireEvent.click(box(3));
    expect(field("What it printed").value).toBe(printed);
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
  });
});
