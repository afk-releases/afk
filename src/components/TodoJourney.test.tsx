// @vitest-environment jsdom
//
// AFK-4708. A todo's journey line says Loading… where its reads haven't
// answered: the Plan step until the chrome's status says whether room holds
// its start, and a landed todo's Released step until `/journey/released`
// answers, never as not reached.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StatusFailureContext } from "./useStatusFailure";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TodoJourney as Journey } from "@/lib/domain/todo-journey";
import type { Todo } from "@/lib/domain/todos";
import { NO_NEEDS, NO_PLACING } from "@/lib/todo-reading";
import { aheadWords } from "@/lib/moment-words";
import { gateMoments, inReaderZone } from "./test-zone";
import { expectAccessible } from "./test-a11y";

/** When afk reads a failed first reading again: a minute from now, as `KEPT_FAILED_MS` sets it. */
const RETRY_AT = new Date(Date.now() + 60_000).toISOString();

let journey: Journey | null = null;
let released: { released: unknown[] | null; retryAt?: string } | null = null;
let status: unknown = null;
let failed: string | null = null;
let journeyFailed: string | null = null;
vi.mock("@/lib/client-data", () => ({
  useDetail: (endpoint: string) => ({
    data: endpoint.endsWith("/journey/released") ? released : journey,
    failure: endpoint.endsWith("/journey/released") ? failed : journeyFailed,
    missing: false,
    setData: () => {},
    refresh: () => {},
  }),
  useDelayed: () => true,
}));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status }));
/** The reader and their own Inbox: nobody signed in and none read, as on a Mac, unless a test sets them (AFK-13961). */
const reader = vi.hoisted(() => ({ you: null as { id: string; name: string; signOut: string } | null, inbox: null as { items: unknown[] } | null }));
vi.mock("./you-context", async (importOriginal) => ({ ...(await importOriginal<typeof import("./you-context")>()), useYou: () => reader.you }));
vi.mock("./InboxProvider", async (importOriginal) => ({ ...(await importOriginal<typeof import("./InboxProvider")>()), useInbox: () => ({ inbox: reader.inbox, refresh: () => {} }) }));
vi.mock("./journey-hold", () => ({ useJourneyHold: () => false }));
vi.mock("next/navigation", () => ({ usePathname: () => "/activity", useSearchParams: () => new URLSearchParams("todo=FIX-9") }));

const { default: TodoJourney, JourneyInPane, NowWords, ThingsList } = await import("./TodoJourney");

afterEach(() => {
  cleanup();
  journey = null;
  released = null;
  status = null;
  failed = null;
  journeyFailed = null;
  reader.you = null;
  reader.inbox = null;
});

const todo = (over: Partial<Todo> = {}) => ({ id: "id-FIX-9", ref: "FIX-9", productId: "p1", state: "open", outcome: null, createdAt: "2026-10-20T08:00:00.000Z", closedAt: null, kind: null, hold: null, ...over }) as Todo;
const base: Journey = { dos: null, landings: [], verify: [], projectedStart: null, releasesHref: "/p/fixture/releases", roadmapHref: "/p/fixture/plan" };
const reading = { filedBy: null, needs: NO_NEEDS, session: null, placing: NO_PLACING };
const line = () => screen.getAllByRole("navigation", { name: "Where FIX-9 is" })[0];

describe("TodoJourney before its reads answer (AFK-4708)", () => {
  it("reads the Plan step as Loading… until the status answers, then the schedule's start", () => {
    journey = { ...base, projectedStart: "2026-10-30T21:00:00.000Z", standing: { kind: "queued" } } as Journey;
    const placed = { ...reading, placing: { ...NO_PLACING, queued: true, row: { key: "e1", name: "Releases", state: "placed" as const, place: 1 } } };
    const held = render(<TodoJourney todo={todo()} reading={placed} />);
    expect(line().textContent).toContain("PlanLoading…");
    expect(line().textContent).not.toContain("starts");
    held.unmount();
    status = { queue: { products: [] } };
    render(<TodoJourney todo={todo()} reading={placed} />);
    expect(line().textContent).toMatch(/Planstarts /);
  });

  it("says the Plan step couldn't be read where the status's first read failed (AFK-8508)", () => {
    journey = { ...base, projectedStart: "2026-10-30T21:00:00.000Z", standing: { kind: "queued" } } as Journey;
    const placed = { ...reading, placing: { ...NO_PLACING, queued: true, row: { key: "e1", name: "Releases", state: "placed" as const, place: 1 } } };
    render(
      <StatusFailureContext.Provider value="afk answered 504: upstream request timeout. It may still go through.">
        <TodoJourney todo={todo()} reading={placed} />
      </StatusFailureContext.Provider>,
    );
    expect(line().textContent).toContain("Plancouldn't be read");
    const title = "afk's status couldn't be read. afk answered 504: upstream request timeout. It may still go through.";
    expect([...line().querySelectorAll("[title]")].some((e) => e.getAttribute("title") === title)).toBe(true);
  });

  it("reads a landed todo's Released step as Loading… until /journey/released answers, never as not reached", () => {
    journey = { ...base, landings: [{ id: "l1", repo: "app", sha: "abc1234", at: "2026-10-20T11:16:00.000Z", sessionId: null }] };
    render(<TodoJourney todo={todo({ state: "closed", outcome: "done", closedAt: "2026-10-20T12:00:00.000Z" })} reading={reading} />);
    expect(line().textContent).toMatch(/ReleasedLoading…,$/);
  });

  it("says a landed todo's Released step couldn't be read where /journey/released failed (AFK-4652's words)", () => {
    journey = { ...base, landings: [{ id: "l1", repo: "app", sha: "abc1234", at: "2026-10-20T11:16:00.000Z", sessionId: null }] };
    failed = "afk answered 504: upstream request timeout. It may still go through.";
    render(<TodoJourney todo={todo({ state: "closed", outcome: "done", closedAt: "2026-10-20T12:00:00.000Z" })} reading={reading} />);
    expect(line().textContent).toMatch(/Releasedcouldn't be read,$/);
    expect(line().querySelector('[title="The release couldn\'t be read. afk answered 504: upstream request timeout. It may still go through."]')).toBeTruthy();
  });

  it("says a landed todo's Released step couldn't be read where Releases' first reading failed, and when afk reads it again (AFK-8806)", () => {
    journey = { ...base, landings: [{ id: "l1", repo: "app", sha: "abc1234", at: "2026-10-20T11:16:00.000Z", sessionId: null }] };
    released = { released: null, retryAt: RETRY_AT };
    render(<TodoJourney todo={todo({ state: "closed", outcome: "done", closedAt: "2026-10-20T12:00:00.000Z" })} reading={reading} />);
    expect(line().textContent).toMatch(/Releasedcouldn't be read,$/);
    expect(line().textContent).not.toContain("Loading…");
    const title = `Releases couldn't be read. afk reads it again at ${aheadWords(RETRY_AT)}, and it shows here once it's in.`;
    expect([...line().querySelectorAll("[title]")].some((e) => e.getAttribute("title") === title)).toBe(true);
  });
});

// AFK-8506: the Path row of a phone's summary says only the step it is at, so
// before the journey answers it would say Filed of a todo running or closed.
describe("TodoJourney's Path row before the journey answers (AFK-8506)", () => {
  it("reads Loading… in place of the step until the journey answers, never Filed", () => {
    render(<TodoJourney todo={todo({ state: "closed", outcome: "done", closedAt: "2026-10-20T12:00:00.000Z" })} reading={reading} filedAtOnly now />);
    expect(document.body.textContent).toBe("Loading…");
    expect(document.body.textContent).not.toContain("Filed");
  });

  it("draws nothing where the journey's first read failed, since the row draws the line (AFK-9161)", () => {
    journeyFailed = "afk couldn't be reached.";
    const { container } = render(<TodoJourney todo={todo()} reading={reading} filedAtOnly now />);
    expect(container.textContent).toBe("");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("reads the step it is at once the journey answers", () => {
    journey = base;
    render(<TodoJourney todo={todo()} reading={reading} filedAtOnly now />);
    expect(document.body.textContent).not.toContain("Loading…");
    expect(document.body.textContent).not.toMatch(/^Filed/);
    expect(document.body.textContent).not.toBe("");
  });
});

// AFK-9161: the journey line, whose steps past Filed are drawn only once the
// journey answers, says why where its first read failed, beside the steps and
// never inside a step's link or button.
describe("TodoJourney's line where the journey's first read failed (AFK-9161)", () => {
  const said = "The path couldn't be read. afk didn't answer in time (HTTP 504).";
  const navs = () => screen.getAllByRole("navigation", { name: "Where FIX-9 is" });

  it("draws the Filed step alone and the shared line beside the steps and under the phone's", () => {
    journeyFailed = "afk didn't answer in time (HTTP 504).";
    render(<TodoJourney todo={todo()} reading={reading} />);
    const [desk, phone] = navs();
    const lines = screen.getAllByRole("status");
    expect(lines).toHaveLength(2);
    for (const l of lines) {
      expect(l.textContent).toBe(said);
      expect(l.className).toContain("text-muted-foreground");
      expect(l.closest("a, button")).toBeNull();
    }
    // At desk the line stands in the nav, beside its list of steps.
    expect(desk.contains(lines[0])).toBe(true);
    expect(desk.querySelector("ol")?.contains(lines[0])).toBe(false);
    expect(desk.querySelector("ol")?.textContent).toMatch(/^Filed/);
    expect(desk.querySelectorAll("ol > li")).toHaveLength(1);
    // On a phone it stands under the nav.
    expect(phone.contains(lines[1])).toBe(false);
    expect(phone.compareDocumentPosition(lines[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(phone.textContent).toMatch(/^Filed/);
    expect(phone.children).toHaveLength(1);
  });

  it("draws the Filed step alone and no line while the journey is held", () => {
    render(<TodoJourney todo={todo()} reading={reading} />);
    const [desk, phone] = navs();
    expect(screen.queryByRole("status")).toBeNull();
    expect(desk.textContent).toMatch(/^Filed/);
    expect(desk.querySelectorAll("ol > li")).toHaveLength(1);
    expect(phone.children).toHaveLength(1);
    expect(document.body.textContent).not.toContain("couldn't be read");
  });
});

describe("TodoJourney's desk line in a narrow pane (AFK-9791)", () => {
  it("lets its list shrink to the line, so a long step's words cut to an ellipsis inside it", () => {
    journey = base;
    render(<TodoJourney todo={todo()} reading={reading} />);
    const list = line().querySelector("ol")!;
    expect(list.className.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "max-w-full"]));
  });
});

// AFK-10697: on Activity the path's steps open what they name in the pane beside, and everywhere else their own pages.
describe("TodoJourney's step links beside a session pane", () => {
  const landed: Journey = {
    ...base,
    dos: { firstId: "do-1", lastId: "do-2", count: 2, startedAt: "2026-10-20T09:00:00.000Z", lastAt: "2026-10-20T11:00:00.000Z" },
    landings: [{ id: "l9", repo: "afk", sha: "c87fb2d".padEnd(40, "0"), at: "2026-10-20T10:30:00.000Z", sessionId: "do-2" }],
    verify: [
      { round: 1, state: "sent_back", sessionId: "v1", findings: 2, at: "2026-10-20T10:00:00.000Z" },
      { round: 2, state: "passed", sessionId: "v2", findings: 0, at: "2026-10-20T10:10:00.000Z" },
    ],
  };
  const hrefs = () => Object.fromEntries([...line().querySelectorAll("a")].map((a) => [a.querySelector("b")?.textContent, a.getAttribute("href")]));

  it("opens the Do and the landing in the pane on Activity, as real links keeping the page's address", () => {
    journey = landed;
    released = { released: [] };
    render(
      <JourneyInPane>
        <TodoJourney todo={todo({ state: "closed", outcome: "done", closedAt: "2026-10-20T11:00:00.000Z" })} reading={reading} />
      </JourneyInPane>,
    );
    const links = hrefs();
    expect(links.Do).toBe("/activity?todo=FIX-9&session=do-2");
    expect(links.Landed).toBe("/activity?todo=FIX-9&session=landing%3Al9");
  });

  it("opens Started with the first Do on an open todo, and a round from Verified's list with its Verify", () => {
    journey = { ...landed, landings: [] };
    render(
      <JourneyInPane>
        <TodoJourney todo={todo()} reading={reading} />
      </JourneyInPane>,
    );
    expect(hrefs().Started).toBe("/activity?todo=FIX-9&session=do-1");
    fireEvent.click(screen.getAllByRole("button", { name: /Verified/ })[0]);
    expect(screen.getByRole("link", { name: /Round 1/ }).getAttribute("href")).toBe("/activity?todo=FIX-9&session=v1");
  });

  it("keeps every step a link to its own page elsewhere, the todo page's included", () => {
    journey = landed;
    released = { released: [] };
    render(<TodoJourney todo={todo({ state: "closed", outcome: "done", closedAt: "2026-10-20T11:00:00.000Z" })} reading={reading} />);
    const links = hrefs();
    expect(links.Do).toBe("/sessions/do-2");
    expect(links.Landed).toBe("/landings/l9");
  });
});

// AFK-10668: each step's mark is hidden, so its state reaches a screen reader
// in hidden words: after its name where the step is plain text, after all it
// shows where it is a link or a button, and nothing where its words say it.
describe("what a screen reader hears of each step (AFK-10668)", () => {
  const started = { firstId: "s1", lastId: "s1", count: 1, startedAt: "2026-10-20T09:00:00.000Z", lastAt: null };
  const session = (status: string, rest: unknown = null) => ({ id: "s1", status, mode: "do", rest, asks: 0 });
  const desk = () => [...line().querySelectorAll("ol > li:not([aria-hidden])")].map((li) => li.textContent);
  const phone = () => [...screen.getAllByRole("navigation", { name: "Where FIX-9 is" })[1].children].map((c) => c.textContent);

  it("reads a step still to come as not yet, and one waiting on you as such, at desk and on a phone", async () => {
    journey = base;
    render(<TodoJourney todo={todo()} reading={reading} />);
    const steps = ["Not placed yet, waits on you,", "Do, not yet,", "Verified, not yet,", "Landed, not yet,", "Released, not yet,"];
    expect(desk().slice(1)).toEqual(steps);
    expect(phone().slice(1)).toEqual(steps);
    // Filed's label says it is done, so it adds only the comma.
    expect(desk()[0]).toMatch(/^Filed.*,$/);
    expect(desk()[0]).not.toContain("done");
    await expectAccessible(document.body, "TodoJourney");
  });

  it("adds nothing to a working step or one under way, whose words say it", () => {
    journey = { ...base, dos: started };
    render(<TodoJourney todo={todo()} reading={{ ...reading, session: session("running") } as never} />);
    expect(desk()[2]).toBe("Doworking,");
    cleanup();
    journey = { ...base, dos: started };
    render(<TodoJourney todo={todo()} reading={{ ...reading, session: session("idle", { state: "waiting", line: "on its build", read: true }) } as never} />);
    expect(desk()[2]).toBe("Dowaiting,");
    expect(phone()[2]).toBe("Do · waiting,");
  });

  it("names a done Do whose words are a span, and a parked one as waiting on you", () => {
    journey = { ...base, dos: { ...started, lastAt: "2026-10-20T13:00:00.000Z" } };
    render(<TodoJourney todo={todo({ state: "closed", outcome: "done", closedAt: "2026-10-20T13:00:00.000Z" })} reading={reading} />);
    expect(desk()).toContain("Do4 h, done,");
    cleanup();
    journey = { ...base, dos: started };
    render(<TodoJourney todo={todo()} reading={reading} />);
    expect(desk()[2]).toBe("Doparked, waits on you,");
  });

  it("reads a plain step's state after its name, and adds nothing where its words say it is being read", () => {
    journey = base;
    render(<TodoJourney todo={todo({ landsCode: false } as Partial<Todo>)} reading={reading} />);
    expect(desk().at(-1)).toBe("Closed, not yet,changes no code,");
    cleanup();
    journey = { ...base, landings: [{ id: "l1", repo: "app", sha: "abc1234", at: "2026-10-20T11:16:00.000Z", sessionId: null }] };
    render(<TodoJourney todo={todo({ state: "closed", outcome: "done", closedAt: "2026-10-20T12:00:00.000Z" })} reading={reading} />);
    expect(desk().at(-1)).toBe("ReleasedLoading…,");
  });
});

/* AFK-13313: the Path row on a phone and the full path's rows never cut inside a ref. */
describe("a ref on a phone's path", () => {
  const placing = { ...NO_PLACING, row: { key: "milestone:m1", name: "FIX-12345 Launch the shop", ref: "FIX-12345", state: "held" as const, place: null } };
  /** Whether a box carries every one of those classes. */
  const has = (el: Element, ...classes: string[]) => classes.every((c) => el.className.split(" ").includes(c));
  /** No box between the ref and the line truncates, or clips it but the one-line box it wraps out of whole. */
  const cutters = (el: Element, top: Element) => {
    const found: string[] = [];
    for (let at = el.parentElement; at && at !== top.parentElement; at = at.parentElement) if (/\btruncate\b|text-ellipsis/.test(at.className)) found.push(at.className);
    return found;
  };

  it("keeps the label whole beside a row's name, its ref whole in a one-line box it wraps out of, and lets the title give way first", () => {
    journey = base;
    const { container } = render(<TodoJourney todo={todo()} reading={{ ...reading, placing }} filedAtOnly now />);
    const row = container.querySelector('[data-now="row"]')!;
    const [label, box] = [...row.children];
    const [first, , title] = [...box.children];
    const ref = box.querySelector("[data-ref-whole]")!;
    expect({
      text: row.textContent,
      label: [label.textContent, has(label, "shrink-0", "whitespace-pre")],
      box: has(box, "h-[1lh]", "flex-wrap", "overflow-hidden"),
      // An empty first item a line tall, so the ref can leave the line whole and its line sits below the box.
      first: [first.textContent, has(first, "h-[1lh]")],
      ref: [ref.textContent, has(ref, "shrink-0"), cutters(ref, row)],
      title: has(title, "truncate", "basis-0", "grow"),
    }).toEqual({
      text: "Not placed yet · FIX-12345 Launch the shop, waits on you,",
      label: ["Not placed yet", true],
      box: true,
      first: ["", true],
      ref: [" · FIX-12345 ", true, []],
      title: true,
    });
  });

  it("keeps the ref whole where it is the label's own object, the words after it giving way first, then those before", () => {
    const { container } = render(<NowWords step={{ key: "waits", tone: "info", label: "With milestone FIX-12345", words: "starts Mon 09:00", title: null, href: null, ref: "FIX-12345" }} />);
    const line = container.querySelector('[data-now="object"]')!;
    const [before, ref, after] = [...line.children];
    expect({
      text: line.textContent,
      before: [before.textContent, has(before, "shrink-[100]")],
      ref: [ref.textContent, has(ref, "shrink-0"), cutters(ref.firstElementChild!, line)],
      after: has(after, "shrink-[100]"),
    }).toEqual({
      text: "With milestone FIX-12345 · starts Mon 09:00,",
      before: ["With milestone ", false],
      ref: ["FIX-12345", true, []],
      after: true,
    });
  });

  it("truncates a line with no ref as before", () => {
    const { container } = render(<NowWords step={{ key: "do", tone: "working", label: "Do", words: "working", title: null, href: null }} />);
    expect(container.firstElementChild!.className.split(" ")).toContain("truncate");
  });

  it("lets a full path's row wrap on a phone, each ref whole in mono with its icon", () => {
    journey = base;
    render(<TodoJourney todo={todo()} reading={{ ...reading, placing }} />);
    const phone = screen.getAllByRole("navigation", { name: "Where FIX-9 is" })[1];
    const step = [...phone.children].find((c) => c.textContent?.startsWith("Not placed yet"))!;
    expect(step.textContent).toBe("Not placed yet · FIX-12345 Launch the shop, waits on you,");
    expect(step.querySelectorAll(".truncate")).toHaveLength(0);
    const ref = [...step.querySelectorAll(".whitespace-nowrap")].find((e) => e.textContent === "FIX-12345");
    expect(ref?.className.split(" ")).toContain("font-mono");
  });
});

/* AFK-13320: a row iced on Plan reads Iced, and a todo's own row keeps its ref whole, the ref carried on the step rather than read out of its words. */
describe("an iced row and a todo's own row on a phone's path", () => {
  const rows = {
    own: { key: "todo:id-FIX-12345", name: "FIX-12345, filed by hand", ref: "FIX-12345" },
    epic: { key: "epic:e1", name: "FIX-12346 Releases", ref: "FIX-12346" },
    milestone: { key: "milestone:id-FIX-12347", name: "FIX-12347 Launch the shop", ref: "FIX-12347" },
  };
  const placed = (row: (typeof rows)[keyof typeof rows], state: "iced" | "held") => ({ ...reading, placing: { ...NO_PLACING, row: { ...row, state, place: null } } });
  /** The Path row: its label, its ref's box and the words after it, and whether anything but that box's one-line wrap can cut the ref. */
  const pathRow = (container: HTMLElement) => {
    const row = container.querySelector('[data-now="row"]')!;
    const [label, box] = [...row.children];
    const [, ref, rest] = [...box.children];
    return { text: row.textContent, label: label.textContent, ref: ref.textContent, rest: rest.textContent, whole: ref.className.split(" ").includes("shrink-0") };
  };
  const phoneStep = (label: string) => [...screen.getAllByRole("navigation", { name: "Where FIX-9 is" })[1].children].find((c) => c.textContent?.startsWith(label))!;

  it.each(Object.entries(rows))("reads Iced with the %s row's name and its ref whole, never Not placed yet", (kind, row) => {
    journey = base;
    const path = render(<TodoJourney todo={todo()} reading={placed(row, "iced")} filedAtOnly now />);
    const after = row.name.slice(row.ref.length);
    expect(pathRow(path.container)).toEqual({
      text: `Iced · ${row.name}, waits on you,`,
      label: "Iced",
      // A todo's own row reads *FIX-n, filed by hand*: no space before the comma.
      ref: kind === "own" ? ` · ${row.ref}` : ` · ${row.ref} `,
      rest: `${after.trimStart()}, waits on you,`,
      whole: true,
    });
    expect(path.container.textContent).not.toContain("Not placed yet");
    path.unmount();
    render(<TodoJourney todo={todo()} reading={placed(row, "iced")} />);
    const step = phoneStep("Iced");
    expect(step.textContent).toBe(`Iced · ${row.name}, waits on you,`);
    expect(step.querySelectorAll(".truncate")).toHaveLength(0);
    expect([...step.querySelectorAll(".font-mono")].map((e) => e.textContent)).toEqual([row.ref]);
    expect(step.getAttribute("title")).toBe("The row is iced in the Plan, so nothing starts it until someone thaws the row");
  });

  it("keeps a todo's own five-digit ref whole beside Not placed yet, as beside Iced", () => {
    journey = base;
    const path = render(<TodoJourney todo={todo()} reading={placed(rows.own, "held")} filedAtOnly now />);
    expect(pathRow(path.container)).toEqual({
      text: "Not placed yet · FIX-12345, filed by hand, waits on you,",
      label: "Not placed yet",
      ref: " · FIX-12345",
      rest: ", filed by hand, waits on you,",
      whole: true,
    });
    path.unmount();
    render(<TodoJourney todo={todo()} reading={placed(rows.own, "held")} />);
    const step = phoneStep("Not placed yet");
    expect(step.textContent).toBe("Not placed yet · FIX-12345, filed by hand, waits on you,");
    expect([...step.querySelectorAll(".font-mono")].map((e) => e.textContent)).toEqual(["FIX-12345"]);
  });

  it("reads no ref out of a row's words the step doesn't carry one for", () => {
    const { container } = render(<NowWords step={{ key: "waits", tone: "you", label: "Not placed yet", words: "FIX-12345 Launch the shop", title: null, href: null }} />);
    expect([container.querySelector("[data-ref-whole]"), container.firstElementChild!.className.split(" ").includes("truncate")]).toEqual([null, true]);
  });
});

describe("a released thing's next place (AFK-12231)", () => {
  it("draws the moment its gate's label names in afk's form in the reader's zone, never as UTC", () => {
    inReaderZone();
    const { ahead, aheadUtc } = gateMoments();
    const places = [
      { label: "stg", reached: true, at: "2026-10-20T08:00:00.000Z", next: null },
      { label: "prd", reached: false, at: null, next: { words: `window: opens ${aheadUtc}`, you: false, underWay: false } },
    ];
    const { container } = render(<ThingsList things={[{ name: "infrastructure", repo: "infra", places }]} href={null} />);
    expect(container.textContent).toContain(`window: opens ${aheadWords(ahead)}`);
    expect(container.textContent).not.toMatch(/UTC/);
  });
});

// AFK-13961: the path says whom it waits on as its reader reads it, from the journey's whom and the reader's own Inbox.
describe("a path read by whom it waits on and by anyone else", () => {
  const bo = { id: "p-bo", name: "Bo Lind" };
  const jo = { id: "p-jo", name: "Jo Park" };
  const ask = todo({ hold: "ask", kind: "proof" });
  const held: Journey = { ...base, standing: { kind: "held", hold: "ask" } };
  const said = () => line().textContent;
  const item = (assigned?: { id: string; name: string }) => ({
    kind: "ask",
    key: "ask:id-FIX-9",
    ref: "FIX-9",
    unblocks: [],
    settled: null,
    to: { kind: "admins", owner: null, group: null, scope: "Fixture", unowned: false, people: [bo.id, jo.id], ...(assigned ? { assigned: { person: assigned, by: null, at: "2026-12-11T10:00:00.000Z" } } : {}) },
  });

  it("says a hold waits on you to a reader its Inbox item is for, and on its group to anyone else", () => {
    journey = { ...held, whom: { group: "the Admins" } };
    reader.you = { ...jo, signOut: "/sign-out" };
    reader.inbox = { items: [item()] };
    render(<TodoJourney todo={ask} reading={reading} />);
    expect(said()).toContain("Waits on you");
    cleanup();
    reader.inbox = { items: [] };
    render(<TodoJourney todo={ask} reading={reading} />);
    expect(said()).toContain("Waits on the Admins");
    expect(said()).toContain("the steps are theirs");
  });

  it("names its assignee to every other reader, its own Inbox holding it or not", () => {
    journey = { ...held, whom: bo };
    reader.you = { ...jo, signOut: "/sign-out" };
    reader.inbox = { items: [item(bo)] };
    render(<TodoJourney todo={ask} reading={reading} />);
    expect(said()).toContain("Waits on Bo Lind");
    cleanup();
    reader.you = { ...bo, signOut: "/sign-out" };
    render(<TodoJourney todo={ask} reading={reading} />);
    expect(said()).toContain("Waits on you");
  });
});
