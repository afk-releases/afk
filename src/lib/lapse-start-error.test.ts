import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import type { RangeReview } from "./domain/chrome-status";
import { log } from "./log";
import { createDoc } from "@/lib/store/bound/docs";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { createPlanVerification, planVerificationsOf, setPlanVerificationSession } from "@/lib/store/bound/plan-verifications";
import { createProduct, getProduct, setTodoOnActivity } from "@/lib/store/bound/products";
import { createRangeReview, getRangeReview, startRangeReviewRow } from "@/lib/store/bound/range-reviews";
import { appendSessionEvent, createSession, setSessionCliId, setSessionStatus } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import "./session-manager"; // hands the launch specs their manager (AFK-5218)
import { lapseLostPlanVerifies } from "./plan-verify";
import { lapseRangeReview, setRangeReviewStarter } from "./range-review";
import { sweepRangeReviews } from "./range-review-sweep";
import { tellLostPeerMessages } from "./session-boot-sweep";
import { sessionTells } from "./session-tells";

/* AFK-12302: a lapsed round's note, a lost message's tell and a release Verify's failed start say the start's error cut and redacted, never what a parser quoted after its first `: `. */

const SECRET = "fixture-start-secret-12302";
const ERROR = `the kubeconfig could not be parsed: apiVersion: v1 token: ${SECRET}`;
const CUT = "the kubeconfig could not be parsed";

let n = 0;
let lines: string[] = [];

beforeEach(() => {
  lines = [];
  for (const level of ["error", "warn", "info"] as const) {
    vi.spyOn(log, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A session whose start failed with ERROR before its first turn. */
async function failedStart(productId: string, title: string, job: "tech_lead" | "verify") {
  const row = await createSession("product", productId, title, job);
  await appendSessionEvent(row.id, "status", { status: "starting" });
  await appendSessionEvent(row.id, "error", { message: ERROR });
  return row;
}

async function aRangeReview(): Promise<RangeReview> {
  const product = await createProduct(`Range start error ${++n}`);
  return await createRangeReview({ productId: product.id, chain: "infra", target: "stg", ranges: [{ repo: "infra", from: "a".repeat(40), to: "b".repeat(40), commits: 1 }], askedBy: null });
}

describe("a peer's message a restart took with a role's failed start", () => {
  it("tells its sender the error's cut words alone", async () => {
    const product = (await getProduct((await createProduct(`A sending product ${++n}`, { clientId: PERSONAL_CLIENT_ID })).id))!;
    const todo = await createTodo(product.id, "Wait on dev", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const parked = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(parked.id, `cli-${parked.id}`);
    await appendSessionEvent(parked.id, "session_ended", { by: "finished" });
    const from = `${product.slug}/do/${todo.ref}`;

    const role = await createSession("product", product.id, "Message for X-9", "tech_lead");
    await appendSessionEvent(role.id, "peer_message_revived", { session: "X-9", from, text: "is X-1 yours?" });
    await appendSessionEvent(role.id, "status", { status: "starting" });
    await appendSessionEvent(role.id, "error", { message: ERROR });

    expect(await tellLostPeerMessages([role.id])).toBe(1);
    const said = (await untoldDoMessagesFor(todo.id)).map((m) => m.message).join("\n");
    expect(said).toContain("Your message to X-9 was not delivered after all");
    expect(said).toContain(CUT);
    expect(said).not.toContain(SECRET);
  });
});

describe("a release Verify whose start throws", () => {
  it("logs and counts the error's cut words alone", async () => {
    const r = await aRangeReview();
    setRangeReviewStarter(async () => {
      throw new Error(ERROR);
    });
    await sweepRangeReviews(Date.now(), async () => false);

    expect(lines.join("\n")).toContain("the release Verify of stg's range didn't start");
    expect(lines.join("\n")).not.toContain(SECRET);
    const after = (await getRangeReview(r.id))!;
    expect(after).toMatchObject({ state: "queued", startFailures: 1 });
    expect(after.startFailedWhy).toBe(CUT);
  });
});

describe("a running release Verify whose session never came up", () => {
  it("lapses with a note holding the error's cut words alone", async () => {
    const r = await aRangeReview();
    const row = await failedStart(r.productId, "Release Verify", "verify");
    await startRangeReviewRow(r.id, row.id);

    expect(await lapseRangeReview({ ...r, state: "running", sessionId: row.id })).toBe(true);
    const after = (await getRangeReview(r.id))!;
    expect(after.state).toBe("lapsed");
    expect(after.note).toContain(CUT);
    expect(after.note).not.toContain(SECRET);
  });
});

describe("a running plan Verify whose session never came up", () => {
  it("lapses with a note, and tells its exploration, the error's cut words alone", async () => {
    const product = await createProduct(`A planned product ${++n}`);
    const exploration = await createSession("product", product.id, "Plan tap to pay");
    const draft = await createDoc({ sessionId: exploration.id }, "Tap to pay", "1. Store a payment token.");
    const v = await createPlanVerification({ productId: product.id, explorationSessionId: exploration.id, docId: draft.id, designId: null, contentKey: "fixture", round: 1, context: "", rulings: [] });
    const row = await failedStart(product.id, "Verify 1", "verify");
    await setPlanVerificationSession(v.id, row.id);
    await setSessionStatus(row.id, "error");
    const told: string[] = [];
    vi.spyOn(sessionTells, "tellAsker").mockImplementation(async (_asker, message) => {
      told.push(String((message as (ref: string) => string)("AFK-1")));
      return "told";
    });

    await lapseLostPlanVerifies();
    const [lapsed] = await planVerificationsOf(exploration.id, { docId: draft.id });
    expect(lapsed.state).toBe("lapsed");
    expect(lapsed.note).toContain(CUT);
    expect(lapsed.note).not.toContain(SECRET);
    expect(told.join("\n")).toContain(CUT);
    expect(told.join("\n")).not.toContain(SECRET);
  });
});
