// @vitest-environment jsdom
//
// AFK-187, AFK-208. A todo card on Activity wears the pill of the epic it is
// in, and a press on the pill opens that epic on its home product, never by
// also selecting the todo card the pill sits in. Who filed it has no say.

import { NO_PLACING } from "@/lib/todo-reading";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityTodoCard } from "@/lib/domain/route-contracts";
import type { LeanInboxItem } from "@/lib/domain/activity";
import type { Todo, TodoEpic, TodoFiledBySession } from "@/lib/domain/todos";
import type { RequestSignal } from "@/lib/domain/requests";
import ActivityCard, { cardWord } from "./ActivityCard";
import { expectAccessible } from "./test-a11y";

// The page's Inbox and its reader (AFK-4708): unanswered and nobody unless a test says so.
let inbox: { items: unknown[] } | null = null;
let you: { id: string; name: string; signOut: string } | null = null;
vi.mock("./InboxProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./InboxProvider")>()),
  useInbox: () => ({ inbox, refresh: () => {} }),
}));
vi.mock("./you-context", async (importOriginal) => ({ ...(await importOriginal<typeof import("./you-context")>()), useYou: () => you }));

afterEach(() => {
  cleanup();
  inbox = null;
  you = null;
});

const filedBy: TodoFiledBySession = {
  ref: "AFK-184",
  sessionId: "s1",
  title: "Exploration pills on todo rows",
  href: "/products/p1?tab=explorations&session=s1",
};

const epic: TodoEpic = {
  ref: "AFK-184",
  title: "Exploration pills on todo rows",
  productId: "p1",
  label: "Pills",
  colour: "blue",
  href: "/products/p1?tab=todos&epic=AFK-184",
  members: 3,
  done: 1,
  acceptance: null,
};

function todo(): Todo {
  return {
    id: "id-AFK-187",
    ref: "AFK-187",
    productId: "p1",
    title: "A todo wears its pill",
    body: "",
    state: "open",
    outcome: null,
    creator: "agent",
    creatorSessionId: "s1",
    filerPart: null,
    kind: "defect",
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: "2026-09-15T00:00:00.000Z",
    updatedAt: "2026-09-15T00:00:00.000Z",
    rankedAt: "2026-09-15T00:00:00.000Z",
    closedAt: null,
    onActivityAt: "2026-09-15T00:00:00.000Z",
    restAt: null,
    restWhy: null,
    restFor: null,
    waitOn: null,
    waitMetAt: null,
    parkSurfacedAt: null,
    surfacesOn: null,
    awaits: null,
    awaitSetAt: null,
    awaitRecheckOn: null,
    awaitLiftedAt: null,
    awaitLifted: null,
    icedAt: null,
    stoppedAt: null,
    stoppedBy: null,
    upkeepPosition: null,
    incident: null,
    incidentAt: null,
    milestoneAt: null,
    epicId: null,
    acceptance: null,
    hold: null,
    holdAction: null,
    holdCheck: null,
    issue: null,
    askWorking: null,
    askSteps: null,
    askDue: null,
    handedBackAt: null,
    handedBackBy: null,
    sentBackAt: null,
    sentBackStep: null,
    sentBackBy: null,
    sentBackReason: null,
    askRaisedAt: null,
    askTicks: null,
    askTicksRewrite: null,
    clickOp: null,
    readinessCheckedAt: null,
    readinessAskedAt: null,
    readinessWokenAt: null,
    startFailedAt: null,
    startFailedWhy: null,
    startFailures: 0,
    filer: null,
    owner: null,
    accountId: null,
  };
}

/** A parked card: nothing live, so nothing but the pill and the band to read. */
function card(over: Partial<ActivityTodoCard> = {}): ActivityTodoCard {
  return {
    kind: "todo",
    todo: todo(),
    product: { id: "p1", name: "afk" },
    column: "needs_you",
    state: "parked",
    session: null,
    enteredAt: "2026-09-15T00:00:00.000Z",
    quietSince: null,
    unpushed: null,
    classifying: false,
    attachments: [],
    filedBy,
    epic,
    needs: { needs: [], neededBy: [] },
    placing: NO_PLACING,
    queued: null,
    chain: null,
    verify: null,
    retryComing: false,
    ...over,
  };
}

const glyphClass = () =>
  screen.getByRole("img", { name: "Defect" }).querySelector("svg")!.getAttribute("class") ?? "";

describe("the pill on an Activity todo card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<ActivityCard card={card()} selected={false} onSelect={() => {}} />);
    await expectAccessible(document.body, "ActivityCard");
  });

  it("sits between the title and the band, beside a grey glyph", () => {
    render(<ActivityCard card={card()} selected={false} onSelect={() => {}} />);

    const pill = screen.getByText("Pills");
    // The epic's stored colour, in its own ink — nothing reads the ref (AFK-617).
    expect(pill.className).toContain("bg-pill-blue");
    expect(pill.className).toContain("text-pill-blue-foreground");
    expect(pill.closest("a")?.getAttribute("href")).toBe(epic.href);
    expect(glyphClass()).toContain("text-muted-foreground");
    expect(glyphClass()).not.toContain("text-kind-defect");
  });

  it("opens the epic by its link, and does not select the card", () => {
    const onSelect = vi.fn();
    render(<ActivityCard card={card()} selected={false} onSelect={onSelect} />);

    fireEvent.click(screen.getByText("Pills"));
    expect(onSelect).not.toHaveBeenCalled();
  });

  /* AFK-190. The cap was a fixed 112px under a type scale that steps 11px to
     13px below `lg`, so a twelve-to-fourteen character label read in full on a
     desktop and lost its tail on a phone. Any width in absolute units brings
     that back, whatever the number: the line is the only cap. */
  it("takes its width from its line, not from a number", () => {
    render(<ActivityCard card={card()} selected={false} onSelect={() => {}} />);

    const cls = screen.getByText("Pills").className;
    expect(cls).toContain("max-w-full");
    expect(cls).toContain("truncate");
    // Its line, grown by its phone border below lg (AFK-2089), never a number.
    expect(cls).not.toMatch(/max-w-(?!full\b|\[calc\(100%\+)/);
  });

  /* AFK-2086, AFK-3211. At desk the pill is a 24px target (WCAG 2.5.8) that
     still looks 18px and takes 18px of its line: a transparent border the fill
     is clipped inside, given back by a negative margin. On all four sides, so
     its ends stay round, with its cap grown by the border and a floor on its
     width for a short label. */
  it("is a 24px box at desk that looks and sits as an 18px pill", () => {
    render(<ActivityCard card={card()} selected={false} onSelect={() => {}} />);

    const cls = screen.getByText("Pills").className.split(" ");
    expect(cls).toEqual(
      expect.arrayContaining([
        "lg:border-[3px]",
        "lg:border-transparent",
        "lg:bg-clip-padding",
        "lg:-m-[3px]",
        "lg:min-w-6",
        "lg:max-w-[calc(100%+6px)]",
      ]),
    );
  });

  it("draws no pill for a todo in no epic, whoever filed it, and keeps the glyph's hue", () => {
    render(
      <ActivityCard
        card={card({ epic: null })}
        selected={false}
        onSelect={() => {}}
      />,
    );

    expect(document.querySelector("[class*='bg-pill-']")).toBeNull();
    expect(glyphClass()).toContain("text-kind-defect");
  });
});

/* AFK-670. The ref is what the eye looks for, so the band leads with the
   glyph and the ref, and the product name — whose length moved the ref — is
   gone from it. The card's hover title still names the product. */
describe("the band on an Activity todo card", () => {
  it("leads with the glyph and the ref, and names the product only in the title", () => {
    const { container } = render(
      <ActivityCard
        card={card({ product: { id: "p2", name: "acme-shop" } })}
        selected={false}
        onSelect={() => {}}
      />,
    );

    expect(screen.queryByText("acme-shop")).toBeNull();
    const root = container.firstElementChild as HTMLElement;
    expect(root.getAttribute("title")).toBe(`acme-shop · ${todo().ref}`);

    const band = screen.getByText(todo().ref).closest("div.flex-wrap")!;
    const first = band.firstElementChild!;
    expect(first.getAttribute("aria-label") ?? first.querySelector("[aria-label]")?.getAttribute("aria-label")).toBe("Defect");
    expect(band.children[1].textContent).toBe(todo().ref);
  });
});

/* AFK-236. When a Done card leaves the column is Activity's business, never a
   label: the card says how long ago it closed. */
describe("the third line of a Done card", () => {
  const closedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const done = (over: Partial<ActivityTodoCard> = {}) =>
    card({
      column: "done",
      state: "done",
      todo: { ...todo(), state: "closed", outcome: "done", closedAt },
      ...over,
    });

  it("says how long ago it closed, and never when it leaves", () => {
    render(
      <ActivityCard
        card={done({ unpushed: { count: 0, repos: [] } })}
        selected={false}
        onSelect={() => {}}
      />,
    );

    expect(screen.getByText("done 2h ago")).toBeTruthy();
    expect(screen.queryByText(/leaves in/)).toBeNull();
  });

  it("says unpushed work instead, while there is any", () => {
    render(
      <ActivityCard
        card={done({ unpushed: { count: 3, repos: ["afk"] } })}
        selected={false}
        onSelect={() => {}}
      />,
    );

    expect(screen.getByText(/3 unpushed/)).toBeTruthy();
    expect(screen.queryByText(/done .* ago/)).toBeNull();
  });
});

/**
 * The three grounds the rest verdict added (AFK-266), and the words that tell
 * two of them apart from the cards they share a colour with.
 *
 * `cardState` decides which state a card is in and is pinned in
 * `activity.test.ts`; this is the other half — that each state has a ground
 * and, where it needs one, a word. The pairing is the point: `waiting` sits
 * on the working mauve and `stalled` on the same peach a question wears, so
 * without the word they would be a session thinking and a session asking.
 */
describe("what the rest verdict paints", () => {
  const ground = (over: Partial<ActivityTodoCard>) => {
    const { container } = render(
      <ActivityCard card={card(over)} selected={false} onSelect={() => {}} />,
    );
    return container.firstElementChild!.className;
  };

  it("keeps the working ground for a session waiting on its own task", () => {
    expect(ground({ state: "waiting" })).toContain("bg-primary-wash");
    expect(screen.getByText("waiting")).toBeTruthy();
  });

  it("paints a stall peach, and names it", () => {
    expect(ground({ state: "stalled" })).toContain("bg-warning-wash");
    expect(screen.getByText("stalled")).toBeTruthy();
  });

  /* The one ground here that is news rather than work — nothing on this card
     is asking for your hand. It takes a word too: a new colour with nothing
     naming it is a colour you have to learn. */
  it("gives an unread delivery a ground of its own", () => {
    const cls = ground({ state: "finished" });
    expect(cls).toContain("bg-success-wash");
    expect(cls).not.toContain("bg-warning-wash");
    expect(cls).not.toContain("bg-primary-wash");
    expect(screen.getByText("finished")).toBeTruthy();
  });

  /* Unchanged by all of it: peach is still the whole word for a session that
     needs you (AFK-186), and nothing here pulses. */
  it("leaves a needs-you card wordless, and nothing pulsing", () => {
    const cls = ground({ state: "needs_you" });
    expect(cls).toContain("bg-warning-wash");
    expect(cls).not.toContain("animate-pulse");
    expect(screen.queryByText("needs you")).toBeNull();
  });
});

/* AFK-407. A Do resting on the clock leaves a parked card that will move
   without you: it says when it resumes and why, and a revive that could not
   happen says so in the warning colour. */
describe("a card whose Do rests on the clock", () => {
  // Pinned to a local noon: `restAtLabel` gives a clock time only for a rest
  // later the same day and a day name otherwise, so "an hour from now" read
  // off the real clock crossed midnight after 23:00 and the test went red
  // for that hour every night.
  afterEach(() => vi.useRealTimers());

  it("reads resting, and when it resumes and why", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 25, 12, 0));
    const restAt = new Date(2026, 8, 25, 13, 5).toISOString();
    render(
      <ActivityCard
        card={card({ column: "blocked", todo: { ...todo(), restAt, restWhy: "the 11:00 assembly" }, quietSince: restAt })}
        selected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText("resting").className).toContain("text-muted-foreground");
    expect(screen.queryByText("parked")).toBeNull();
    expect(screen.getByText("resumes 13:05 · the 11:00 assembly")).toBeTruthy();
    expect(screen.queryByText(/nothing running/)).toBeNull();
  });

  it("still reads when it resumes once put to its filer past a day (AFK-1169)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 25, 12, 0));
    const restAt = new Date(2026, 8, 25, 13, 5).toISOString();
    const quietSince = new Date(2026, 8, 24, 10, 0).toISOString();
    render(
      <ActivityCard
        card={card({
          column: "blocked",
          todo: { ...todo(), restAt, restWhy: "the week's soak", parkSurfacedAt: new Date(2026, 8, 25, 11, 0).toISOString() },
          quietSince,
        })}
        selected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText("resting")).toBeTruthy();
    expect(screen.getByText("resumes 13:05 · the week's soak").className).toContain("text-muted-foreground");
    expect(screen.queryByText(/waiting on nothing it named/)).toBeNull();
  });

  it("reads parked, with the missed line, once a revive could not happen", () => {
    render(
      <ActivityCard
        card={card({ todo: { ...todo(), restWhy: "missed 11:03 · no Do session to resume" } })}
        selected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText("parked")).toBeTruthy();
    expect(screen.getByText("missed 11:03 · no Do session to resume").className).toContain("text-warning");
  });
});

/* AFK-472. A Do waiting on an event it named reads resting and names the
   event; once it has sat a day and been put to its filer it reads parked, in
   the warning colour, saying how long and on what. */
describe("a card whose Do waits on an event", () => {
  it("reads resting, and what it waits on and why", () => {
    render(
      <ActivityCard
        card={card({
          column: "blocked",
          todo: { ...todo(), waitOn: { kind: "todo", todoId: "t9", ref: "SHOP-9" }, restWhy: "its deploy" },
        })}
        selected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText("resting")).toBeTruthy();
    expect(screen.getByText("waiting on SHOP-9 closing · its deploy")).toBeTruthy();
  });

  it("says no why where the wait was cut with it (AFK-1455)", () => {
    render(
      <ActivityCard
        card={card({
          column: "blocked",
          todo: { ...todo(), waitOn: { kind: "todo", todoId: "hidden:x", ref: "work on a product you can't see" }, restWhy: null },
        })}
        selected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText("waiting on work on a product you can't see closing")).toBeTruthy();
  });

  it("reads parked in the warning colour once surfaced, on nothing it named", () => {
    const quietSince = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
    render(
      <ActivityCard
        card={card({ todo: { ...todo(), parkSurfacedAt: new Date().toISOString() }, quietSince })}
        selected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText("parked")).toBeTruthy();
    const line = screen.getByText(/waiting on nothing it named/);
    expect(line.className).toContain("text-warning");
  });
});

/* AFK-480. A compaction is a turn in flight, so the card keeps the working
   ground; the word says why the transcript has gone quiet for minutes. */
describe("a card whose session is compacting", () => {
  it("reads compacting on the working ground", () => {
    const { container } = render(
      <ActivityCard
        card={card({
          state: "working",
          session: { id: "s1", status: "compacting", mode: "do", rest: null, asks: 0 },
        })}
        selected={false}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText("compacting").className).toContain("text-muted-foreground");
    expect(container.firstElementChild!.className).toContain("bg-primary-wash");
  });
});

describe("an Activity card whose answers are queued for a slot (AFK-626)", () => {
  it("says they are saved, and what it waits on, over its old rest line", () => {
    const waiting: Todo = { ...todo(), waitOn: { kind: "card" }, restWhy: "Awaiting your decision on the cap" };
    render(
      <ActivityCard
        card={card({ todo: waiting, column: "blocked", queued: { lead: "Answers saved", reason: "Do sessions are paused" } })}
        selected={false}
        onSelect={() => {}}
      />,
    );
    screen.getByText("Answers saved · resumes when a slot is free — Do sessions are paused");
    expect(screen.queryByText(/Awaiting your decision/)).toBeNull();
  });
});

/* AFK-4028. An incident's card wears the incident badge on the epic pill's
   line, beside the pill where it is in an epic; with no epic the card gains
   that line for the badge alone. In every column, and only while the todo is
   open and marked. */
describe("the incident badge on an Activity todo card", () => {
  const marked = (over: Partial<Todo> = {}): Todo => ({
    ...todo(),
    incident: "stg and prd return 502 since the 14:10 deploy",
    incidentAt: "2026-10-31T00:29:00.000Z",
    ...over,
  });
  const badge = () => screen.queryByText("incident")?.closest("[title]") ?? null;
  const columns = ["needs_you", "blocked", "building", "verifying", "landing", "proving"] as const;

  it.each(columns)("sits beside the epic's pill, ahead of it, in %s", (column) => {
    render(<ActivityCard card={card({ todo: marked(), column })} selected={false} onSelect={() => {}} />);
    const b = badge()!;
    expect(b.getAttribute("title")).toBe("stg and prd return 502 since the 14:10 deploy");
    expect(b.className).toContain("bg-destructive-badge");
    const line = b.parentElement!;
    const pill = screen.getByText("Pills");
    expect(line.contains(pill)).toBe(true);
    expect(b.compareDocumentPosition(pill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The line under the title, ahead of the band with the ref.
    expect(line.compareDocumentPosition(screen.getByText("AFK-187")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("gains the line for the badge alone where it is in no epic", () => {
    render(<ActivityCard card={card({ todo: marked(), epic: null, column: "building", state: "working" })} selected={false} onSelect={() => {}} />);
    const line = badge()!.parentElement!;
    expect(line.children).toHaveLength(1);
    expect(document.querySelector("[class*='bg-pill-']")).toBeNull();
  });

  it("wears none once the mark is cleared, and no empty line where there is no epic", () => {
    const { container } = render(<ActivityCard card={card({ epic: null })} selected={false} onSelect={() => {}} />);
    expect(badge()).toBeNull();
    // The title, then the band: nothing between them.
    const body = container.querySelector(".pointer-events-none")!;
    expect(body.children[1].textContent).toContain("AFK-187");
  });

  it("wears none once the todo has closed, in Done", () => {
    render(
      <ActivityCard
        card={card({ todo: marked({ state: "closed", outcome: "done", closedAt: "2026-10-31T01:00:00.000Z" }), column: "done", state: "done" })}
        selected={false}
        onSelect={() => {}}
      />,
    );
    expect(badge()).toBeNull();
    expect(screen.getByText("Pills")).toBeTruthy();
  });

  it("reads as accessible to axe with the badge (Q8)", async () => {
    render(<ActivityCard card={card({ todo: marked() })} selected={false} onSelect={() => {}} />);
    await expectAccessible(document.body, "ActivityCard incident");
  });
});

describe("a failed start's line on an Activity card (AFK-4313)", () => {
  const failed = () =>
    ({ ...todo(), startFailedAt: new Date(Date.now() - 30_000).toISOString(), startFailedWhy: "didn't start · its runner died", startFailures: 1 });

  it("names the next try where the retry pass will make one", () => {
    render(<ActivityCard card={card({ todo: failed(), retryComing: true })} selected={false} onSelect={() => {}} />);
    expect(screen.getByText(/didn't start · its runner died · next try at/)).toBeTruthy();
  });

  // AFK-5468: a try already due that something holds says the hold, not "any moment".
  it("names what holds a retry already due in place of its next try", () => {
    const due = { ...failed(), startFailedAt: new Date(Date.now() - 120_000).toISOString(), startFailedWhy: "didn't start · the platform restarted before it came up", startFailures: 0 };
    render(<ActivityCard card={card({ todo: due, retryComing: true, retryHeld: "Dev Squad's cell is paused" })} selected={false} onSelect={() => {}} />);
    expect(screen.getByText("didn't start · the platform restarted before it came up · next try held: Dev Squad's cell is paused")).toBeTruthy();
    expect(screen.queryByText(/any moment/)).toBeNull();
  });

  it("names none on a card whose Do has a resume handle and no wait, which the pass never retries", () => {
    render(<ActivityCard card={card({ todo: failed(), retryComing: false })} selected={false} onSelect={() => {}} />);
    expect(screen.getByText("didn't start · its runner died")).toBeTruthy();
    expect(screen.queryByText(/next try/)).toBeNull();
  });
});

/* AFK-4932. A queued card — its wait over, nothing live and nothing holding
   it — sits in the column it resumes into and says `queued`, muted, in place
   of `parked`, `resting`, its round or `landed`. One a need holds says what
   it said before. */
describe("a queued Activity card's word (AFK-4932)", () => {
  const queued = { lead: "the Verify passed", reason: "every Do slot is taken" };
  const verify = { kind: "verify" as const, verificationId: "v1", repo: "afk", branch: "b", round: 2 };
  const landing = { id: "l1", repo: "afk", state: "landed" as const, ahead: 0, train: null, startsInMs: null, doing: null, doingSince: null, landed: "abc1234", restart: null, pull: null };

  it.each(["building", "verifying", "landing", "proving"] as const)("reads queued, muted, in %s", (column) => {
    render(<ActivityCard card={card({ column, queued })} selected={false} onSelect={() => {}} />);
    expect(screen.getByText("queued").className).toContain("text-muted-foreground");
    expect(screen.queryByText("parked")).toBeNull();
    expect(screen.queryByText("resting")).toBeNull();
  });

  it("says queued over its round in Verifying, and over landed in Proving", () => {
    const lapsed: Todo = { ...todo(), waitOn: { ...verify, outcome: "lapsed" }, waitMetAt: "2026-09-15T01:00:00.000Z" };
    expect(cardWord(card({ todo: lapsed, column: "verifying", queued }))).toEqual({ text: "queued", className: "text-muted-foreground" });
    expect(cardWord(card({ column: "proving", queued, landing }))).toEqual({ text: "queued", className: "text-muted-foreground" });
    // Not queued, the same cards say their round and landed as before.
    expect(cardWord(card({ todo: { ...todo(), waitOn: verify }, column: "verifying" }))?.text).not.toBe("queued");
    expect(cardWord(card({ column: "proving", landing }))?.text).toBe("landed");
  });

  it("says what it said before where a need holds it", () => {
    expect(cardWord(card({ column: "blocked", queued: { ...queued, heldBy: ["AFK-2"] } }))?.text).toBe("resting");
    expect(cardWord(card({ column: "building", queued: { ...queued, heldBy: ["AFK-2"] } }))?.text).toBe("parked");
  });
});

// AFK-4708: until the Inbox answers, a Needs-you card names nobody it waits on, even one in the reader's own Inbox.
describe("a Needs-you card before the Inbox answers", () => {
  it("names nobody it waits on until the Inbox is in, then whose it is", () => {
    you = { id: "u1", name: "Laurence", signOut: "/sign-out" };
    const owned = card({ todo: { ...todo(), owner: { id: "u2", name: "Jo" } } });
    const held = render(<ActivityCard card={owned} selected={false} onSelect={() => {}} />);
    expect(held.container.textContent).not.toMatch(/Waiting on|Needs you|Unowned/);
    held.unmount();
    inbox = { items: [] };
    const read = render(<ActivityCard card={owned} selected={false} onSelect={() => {}} />);
    expect(read.container.textContent).toContain("Waiting on Jo");
  });
});

// AFK-13950: a Needs-you card whose stored question names someone names them in its owner's place.
describe("a Needs-you card whose question names someone", () => {
  const owned = (askee?: { id: string; name: string }) =>
    card({ todo: { ...todo(), owner: { id: "u2", name: "Jo" } }, ...(askee ? { askee } : {}) });

  it("reads Waiting on that person to anyone else, the owner included, and names nobody to them", () => {
    inbox = { items: [] };
    you = { id: "u2", name: "Jo", signOut: "/sign-out" };
    const byOwner = render(<ActivityCard card={owned({ id: "u3", name: "Bo Lind" })} selected={false} onSelect={() => {}} />);
    expect(byOwner.container.textContent).toContain("Waiting on Bo Lind");
    byOwner.unmount();
    you = { id: "u3", name: "Bo Lind", signOut: "/sign-out" };
    const byAskee = render(<ActivityCard card={owned({ id: "u3", name: "Bo Lind" })} selected={false} onSelect={() => {}} />);
    expect(byAskee.container.textContent).not.toMatch(/Waiting on|Unowned/);
  });

  it("names its owner as before where its questions name nobody", () => {
    inbox = { items: [] };
    you = { id: "u3", name: "Bo Lind", signOut: "/sign-out" };
    render(<ActivityCard card={owned()} selected={false} onSelect={() => {}} />);
    expect(screen.getByText(/Waiting on Jo/)).toBeTruthy();
  });
});

// AFK-13958: a Do parked on its stored question names whose answer, as the reader sees it, once.
describe("a card whose Do waits on its stored question", () => {
  const parked = (over: Partial<Todo> = {}, askee?: { id: string; name: string }) =>
    card({
      column: "needs_you",
      todo: { ...todo(), owner: { id: "u2", name: "Jo" }, waitOn: { kind: "card" }, restWhy: "your answer to: Which region?", ...over },
      ...(askee ? { askee } : {}),
    });
  const line = (c: ActivityTodoCard) => {
    const r = render(<ActivityCard card={c} selected={false} onSelect={() => {}} />);
    const text = r.container.querySelector("p.line-clamp-2")!.textContent;
    r.unmount();
    return text;
  };

  it("reads your answer to the person it waits on, and their name to anyone else", () => {
    inbox = { items: [] };
    you = { id: "u2", name: "Jo", signOut: "/sign-out" };
    expect(line(parked())).toBe("waiting on your answer in the Inbox · to: Which region?");
    expect(line(parked({}, { id: "u3", name: "Bo Lind" }))).toBe("waiting on Bo Lind's answer in the Inbox · to: Which region?");
    you = { id: "u3", name: "Bo Lind", signOut: "/sign-out" };
    expect(line(parked({}, { id: "u3", name: "Bo Lind" }))).toBe("waiting on your answer in the Inbox · to: Which region?");
    expect(line(parked())).toBe("waiting on Jo's answer in the Inbox · to: Which region?");
  });

  it("reads your answer where the question sits in the reader's own Inbox", () => {
    inbox = { items: [{ kind: "question", ref: "AFK-187", unblocks: [], settled: null }] };
    you = { id: "u3", name: "Bo Lind", signOut: "/sign-out" };
    expect(line(parked())).toBe("waiting on your answer in the Inbox · to: Which region?");
  });

  it("reads your answer on a board with one person, and an answer while nobody owns it", () => {
    inbox = { items: [] };
    you = null;
    expect(line(parked())).toBe("waiting on your answer in the Inbox · to: Which region?");
    you = { id: "u3", name: "Bo Lind", signOut: "/sign-out" };
    expect(line(parked({ owner: null }))).toBe("waiting on an answer in the Inbox · to: Which region?");
  });

  it("keeps a why the Do wrote itself, and names whose on the line past a day", () => {
    inbox = { items: [] };
    you = { id: "u3", name: "Bo Lind", signOut: "/sign-out" };
    expect(line(parked({ restWhy: "the region for the bucket" }))).toBe("waiting on Jo's answer in the Inbox · the region for the bucket");
    const quietSince = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
    const surfaced = { ...parked({ parkSurfacedAt: new Date().toISOString() }), quietSince };
    expect(line(surfaced)).toBe("parked 26h · still waiting on Jo's answer in the Inbox");
  });
});

// AFK-13961: a chain ending at a stored question names whose answer, as the reader sees it; and so does a Security standard amendment's own wait.
describe("a card whose chain ends behind a stored question", () => {
  const chained = (whom: { id: string; name: string } | null) =>
    card({
      column: "needs_you",
      todo: { ...todo(), waitOn: { kind: "todo", todoId: "t-6", ref: "AFK-6" }, restWhy: null },
      chain: { behind: { act: "card", ref: "AFK-7", productId: "p", direct: false, whom }, fixes: [] },
    });
  const line = (c: ActivityTodoCard) => {
    const r = render(<ActivityCard card={c} selected={false} onSelect={() => {}} />);
    const text = r.container.querySelector("p.line-clamp-2")!.textContent;
    r.unmount();
    return text;
  };

  it("reads your answer to its person, their name to anyone else, and an answer where nobody is named", () => {
    inbox = { items: [] };
    you = { id: "u3", name: "Bo Lind", signOut: "/sign-out" };
    expect(line(chained({ id: "u3", name: "Bo Lind" }))).toBe("waiting on AFK-6 closing · behind your answer on AFK-7");
    you = { id: "u2", name: "Jo", signOut: "/sign-out" };
    expect(line(chained({ id: "u3", name: "Bo Lind" }))).toBe("waiting on AFK-6 closing · behind Bo Lind's answer on AFK-7");
    expect(line(chained(null))).toBe("waiting on AFK-6 closing · behind an answer on AFK-7");
  });

  it("names the Policy approvers on a Security standard amendment's wait to a reader it isn't for, and you to one it is", () => {
    const amendment = card({
      column: "needs_you",
      todo: { ...todo(), waitOn: { kind: "guardrail", holdId: "h1", amendment: { ref: "AFK-8", title: "Let a fixture in" } }, restWhy: null },
    });
    you = { id: "u2", name: "Jo", signOut: "/sign-out" };
    inbox = { items: [] };
    expect(line(amendment)).toBe("waiting on the Policy approvers' answer to the Security standard amendment AFK-8: Let a fixture in");
    inbox = { items: [{ kind: "amendment", ref: "AFK-8", unblocks: [], settled: null }] };
    expect(line(amendment)).toBe("waiting on your answer to the Security standard amendment AFK-8: Let a fixture in");
  });
});

// AFK-13843: a Needs-you card whose Inbox item sits in the reader's Others' says on whom it waits, and links it as theirs only from Yours or Unclaimed.
describe("a Needs-you card and the reader's Inbox tabs", () => {
  const question = (place: "yours" | "unclaimed" | "others") =>
    ({ key: "questions:t1", kind: "question", ref: todo().ref, place, tab: place === "yours" ? "you" : "groups", settled: null, unblocks: [] }) as unknown as LeanInboxItem;
  it("links Yours and Unclaimed, and names the owner for Others'", () => {
    you = { id: "u1", name: "Laurence", signOut: "/sign-out" };
    const owned = card({ todo: { ...todo(), owner: { id: "u2", name: "Jo" } } });
    for (const [place, words] of [["yours", "In your Inbox"], ["unclaimed", "Unclaimed in your Inbox"]] as const) {
      inbox = { items: [question(place)] };
      const view = render(<ActivityCard card={owned} selected={false} onSelect={() => {}} />);
      expect(view.getByRole("link", { name: words })).toBeTruthy();
      view.unmount();
    }
    inbox = { items: [question("others")] };
    const theirs = render(<ActivityCard card={owned} selected={false} onSelect={() => {}} />);
    expect(theirs.queryByRole("link", { name: /Inbox/ })).toBeNull();
    expect(theirs.container.textContent).toContain("Waiting on Jo");
  });

  it("reads the Policy approvers' answer on an amendment the reader only reads in Others'", () => {
    const amendment = card({
      column: "needs_you",
      todo: { ...todo(), waitOn: { kind: "guardrail", holdId: "h1", amendment: { ref: "AFK-8", title: "Let a fixture in" } }, restWhy: null },
    });
    you = { id: "u2", name: "Jo", signOut: "/sign-out" };
    inbox = { items: [{ kind: "amendment", ref: "AFK-8", place: "others", unblocks: [], settled: null } as unknown as LeanInboxItem] };
    const view = render(<ActivityCard card={amendment} selected={false} onSelect={() => {}} />);
    expect(view.container.querySelector("p.line-clamp-2")!.textContent).toBe("waiting on the Policy approvers' answer to the Security standard amendment AFK-8: Let a fixture in");
  });
});

// AFK-14299: a card whose chain ends at a request says where it stands with the team, amber past a stall figure.
describe("a card whose chain ends at a request", () => {
  const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const onRequest = (request: Partial<RequestSignal>) =>
    card({
      todo: { ...todo(), owner: { id: "u2", name: "Jo" }, waitOn: { kind: "todo", todoId: "r1", ref: "ACME-160" } },
      chain: {
        behind: { act: "request", ref: "ACME-160", productId: "p1", direct: true, request: { id: "r1", ref: "ACME-160", team: "Payments platform", holder: { id: "u3", name: "Jo Bell" }, place: "raised", filedAt: days(20), firstRaisedAt: days(12), latestRaisedAt: days(12), answeredAt: null, closedAt: null, stalled: true, ...request } },
        fixes: [],
      },
    });

  it("reads Waiting on the team once raised, in amber past the figure, and on the holder before", () => {
    inbox = { items: [] };
    you = { id: "u1", name: "Laurence", signOut: "/sign-out" };
    const raised = render(<ActivityCard card={onRequest({})} selected={false} onSelect={() => {}} />);
    const line = screen.getByText("Waiting on Payments platform · raised 12 days ago, no answer");
    expect(line.className).toContain("text-warning");
    raised.unmount();
    render(<ActivityCard card={onRequest({ place: "not_raised", filedAt: days(2), firstRaisedAt: null, latestRaisedAt: null, stalled: false })} selected={false} onSelect={() => {}} />);
    const before = screen.getByText("Waiting on Jo Bell to raise it with Payments platform · 2 days");
    expect(before.className).toContain("text-muted-foreground");
  });

  it("tells the team's holder it is theirs to raise", () => {
    inbox = { items: [] };
    you = { id: "u3", name: "Jo Bell", signOut: "/sign-out" };
    render(<ActivityCard card={onRequest({ place: "not_raised", filedAt: days(6), firstRaisedAt: null, latestRaisedAt: null })} selected={false} onSelect={() => {}} />);
    expect(screen.getByText("Waiting on you to raise it with Payments platform · 6 days")).toBeTruthy();
  });
});
