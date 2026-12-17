import { describe, expect, it } from "vitest";
import { getSetting, setSetting } from "./store/bound/settings";
import { demoPushText, isApplePush, providerStopPush, restBuzz, teamsMadePush, vapidPublicKey, WAITING_BECAUSE } from "./push";
import type { RestState, SessionRest } from "./domain/sessions";

/**
 * Which rests are worth a buzz, and what it says (AFK-266).
 *
 * The table and nothing else: `broadcast` is a real push service and
 * `notifyAfterGrace` is a twenty-second timer, and neither is what changed.
 * What changed is that this used to buzz for all four situations that end a
 * turn, titled "needs you", because nothing here could tell them apart —
 * `push.ts` said so itself in a comment.
 */
const rest = (state: RestState, line = "a line", read = false): SessionRest => ({
  state,
  line,
  read,
});

describe("what a turn ending is worth telling you", () => {
  it("buzzes for a question, in the verdict's own words", () => {
    expect(restBuzz(rest("needs_you", "asks whether to file the four candidates"))).toEqual({
      verb: "needs you",
      because: "asks whether to file the four candidates",
    });
  });

  /* A session that stopped without finishing and without asking wants a human
     as much as one that asked — five of the nine AFK-260 read by hand were
     raw 529s, the rest dead starts. */
  it("buzzes for a stall, the same way", () => {
    expect(restBuzz(rest("stalled", "hit a 529 and gave up"))).toEqual({
      verb: "needs you",
      because: "hit a 529 and gave up",
    });
  });

  /* The buzz this whole feature exists to stop: AFK-247 read *needs you* for
     eight minutes while its own baseline sweep ran. */
  it("says nothing at all for a session waiting on its own task", () => {
    expect(restBuzz(rest("waiting", "waiting on the baseline sweep"))).toBeNull();
  });

  /* "It's done" is the thing you most want to hear while away, and today it
     buzzes anyway — wrongly titled "needs you". One buzz of its own. */
  it("buzzes once for a delivery nobody has read", () => {
    expect(restBuzz(rest("finished", "pushed AFK-233 to main"))).toEqual({
      verb: "finished",
      because: "pushed AFK-233 to main",
    });
  });

  /* Read is the whole difference: a report you have already seen is not news.
     Unlike the two above, where having read the question and walked away
     leaves the question outstanding. */
  it("says nothing for a delivery that has been read", () => {
    expect(restBuzz(rest("finished", "pushed AFK-233 to main", true))).toBeNull();
    expect(restBuzz(rest("needs_you", "asks whether to file it", true))).not.toBeNull();
    expect(restBuzz(rest("stalled", "hit a 529", true))).not.toBeNull();
  });

  /* Per person (AFK-1132): read by some addressees, it is still news to the
     others, and the push skips only those who read it. */
  it("skips only the people who have read a delivery", () => {
    expect(restBuzz({ ...rest("finished", "pushed AFK-233 to main", true), readBy: ["p-sam"] })).toEqual({
      verb: "finished",
      because: "pushed AFK-233 to main",
      skip: ["p-sam"],
    });
  });

  /* Every way this feature fails — a classifier still out at the twenty-second
     mark, a turn that said nothing to classify, a parse failure, an error —
     arrives here as no verdict at all, and buzzes exactly as the platform
     buzzed yesterday. */
  it("falls back to yesterday's buzz when nothing has been classified", () => {
    expect(restBuzz(null)).toEqual({ verb: "needs you", because: WAITING_BECAUSE });
  });

  /* A verdict whose line came back empty is still a verdict about which state
     it is; it has simply lost its sentence. */
  it("keeps yesterday's sentence for a verdict with no line", () => {
    expect(restBuzz(rest("needs_you", ""))).toEqual({
      verb: "needs you",
      because: WAITING_BECAUSE,
    });
    expect(restBuzz(rest("finished", ""))).toEqual({
      verb: "finished",
      because: "has finished",
    });
  });
});

/* AFK-382: the push at the hour says ready, late or failed — silence never
   again means nothing happened — and nothing while assembling. */
describe("demoPushText", () => {
  // The hour is the board's (London's, which is BST in September), never the process's (AFK-8754).
  it("says the kick-off is ready, how big and for when, and that a tap starts it", () => {
    const text = demoPushText(
      "shop",
      { state: "ready", since: "2026-09-23T11:00:00.000Z" },
      22,
      "2026-09-23T11:00:00.000Z",
    )!;
    expect(text.title).toBe("shop: kick-off ready");
    expect(text.body).toBe("22 slides for 12:00. Tap to start.");
  });
  it("names no hour for a deck prepared by hand", () => {
    const text = demoPushText("shop", { state: "ready", since: "2026-09-23T10:00:00.000Z" }, 1, null)!;
    expect(text.body).toBe("1 slide. Tap to start.");
  });
  it("says it was late, and when it was prepared against the hour", () => {
    const text = demoPushText(
      "shop",
      {
        state: "late",
        since: "2026-09-23T12:24:00.000Z",
        dueAt: "2026-09-23T12:00:00.000Z",
      },
      5,
      "2026-09-23T12:00:00.000Z",
    )!;
    expect(text.title).toBe("shop: kick-off ready, late");
    expect(text.body).toBe("5 slides, prepared 13:24 for 13:00. Tap to start.");
  });
  it("says it couldn't be prepared, and why", () => {
    const text = demoPushText(
      "shop",
      { state: "failed", at: "x", reason: "the product manager finished without adding a slide" },
      0,
      null,
    )!;
    expect(text.title).toBe("shop: kick-off couldn't be prepared");
    expect(text.body).toBe("The product manager finished without adding a slide.");
  });
  it("says nothing while preparing or once held", () => {
    expect(demoPushText("shop", { state: "assembling", dueAt: null }, 0, null)).toBeNull();
    expect(demoPushText("shop", { state: "held", at: "x" }, 3, null)).toBeNull();
  });
});

describe("the VAPID keypair (AFK-654)", () => {
  it("mints one pair however many first asks overlap, kept whole in one setting", async () => {
    const keys = await Promise.all([vapidPublicKey(), vapidPublicKey(), vapidPublicKey()]);
    expect(new Set(keys).size).toBe(1);
    const kept = JSON.parse((await getSetting("push.vapid"))!) as { publicKey: string; privateKey: string };
    expect(kept.publicKey).toBe(keys[0]);
    expect(kept.privateKey).toEqual(expect.any(String));
  });

  it("writes an absent-only setting once, and says which call wrote it", async () => {
    expect(await setSetting("afk654.once", "a", { ifAbsent: true })).toBe(true);
    expect(await setSetting("afk654.once", "b", { ifAbsent: true })).toBe(false);
    expect(await getSetting("afk654.once")).toBe("a");
  });
});

/* AFK-686: a close push shows nothing, and Safari revokes a subscription
   whose pushes show nothing, so Apple's devices are never sent one. */
describe("isApplePush", () => {
  it("knows Apple's push service from Google's and Mozilla's", () => {
    expect(isApplePush("https://web.push.apple.com/QGZ…")).toBe(true);
    expect(isApplePush("https://fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(isApplePush("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(false);
    expect(isApplePush("not a url")).toBe(false);
  });
});

// AFK-11829: a stop's push says when work resumes where the provider's words name a time.
describe("a provider's money stop's push", () => {
  const api = { name: "Fixture API", provider: "anthropic" as const };
  const now = Date.parse("2026-11-29T00:01:00Z");

  it("says work resumes at the time the words name, or sooner on a raise and a Check", () => {
    const message = "You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.";
    expect(providerStopPush(api, { kind: "spend_limit", message }, now)).toEqual({
      title: "Anthropic stopped Fixture API at its spend limit",
      body: expect.stringMatching(/UTC\. Work on Fixture API resumes at \w{3} 1 Dec \d{2}:\d{2}, or sooner once it's raised there and a Check passes\.$/),
    });
  });

  it("keeps its words where none name a time", () => {
    expect(providerStopPush(api, { kind: "spend_limit", message: "You have reached your specified workspace API usage limits." }, now).body).toBe(
      "The limit set with Anthropic is reached. Sessions on Fixture API fail until it's raised there.",
    );
    expect(providerStopPush(api, { kind: "billing", message: "Credit balance is too low." }, now).body).toBe("Credit balance is too low. Sessions on Fixture API fail until it's settled there.");
  });
});

// AFK-14294: the teams afk made for a client's unmanaged products, told once to its Admins.
describe("the push telling a client's Admins of the teams afk made", () => {
  it("names one team, or counts several, and says what is theirs to do", () => {
    expect(teamsMadePush("Acme Ltd", ["payments-api"])).toEqual({
      title: "Acme Ltd has teams",
      body: "afk made a team, payments-api, for the client's unmanaged product, with no holder. Name who holds it on Teams, and rename it as you need.",
    });
    expect(teamsMadePush("Acme Ltd", ["ledger", "payments-api"]).body).toBe("afk made a team for each of the client's 2 unmanaged products, with no holder. Name who holds each on Teams, and rename any as you need.");
  });
});

