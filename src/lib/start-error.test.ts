import { afterEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, markParkSurfaced, setTodoOnActivity } from "@/lib/store/bound/products";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, getVerification, startVerification } from "@/lib/store/bound/verifications";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { failedStartWords, missedStartWords, missedWords } from "./first-turn";
import { log } from "./log";
import { filerDidNotWake } from "./park-sweep";
import { requeueUnstartedVerify } from "./verify";

/* AFK-12302: a failed start's error is cut and redacted before afk logs or stores it outside the session. */

const SECRET = "fixture-start-secret-12302";
const ERROR = `the kubeconfig could not be parsed: apiVersion: v1 token: ${SECRET}`;
const CUT = "the kubeconfig could not be parsed";
const FAKE_AWS_KEY = ["AKIA", "BOGUSBOGUS234567"].join("");

afterEach(() => {
  vi.restoreAllMocks();
});

/** A session in Acme's product whose start is under way. */
async function aSession() {
  const product = await createProduct(`Start error ${Math.random()}`);
  const s = await createSession("product", product.id, "Verify", "verify");
  await appendSessionEvent(s.id, "status", { status: "starting" });
  return s;
}

describe("startErrorWords", () => {
  it("keeps the first line, cut before its first `: `", async () => {
    const { startErrorWords } = await import("./start-error");
    const said = await startErrorWords(`${ERROR}\nand a second line with ${SECRET}`);
    expect(said).toBe(CUT);
    expect(said).not.toContain(SECRET);
  });

  it("says a conversation Claude Code no longer has in afk's words, which the cut would leave half said", async () => {
    const { startErrorWords } = await import("./start-error");
    expect(await startErrorWords("Claude Code returned an error result: No conversation found with session ID: cli-stale")).toBe(
      "Claude Code no longer has its conversation",
    );
  });

  it("runs afk's redaction rules over the part it keeps", async () => {
    const { startErrorWords } = await import("./start-error");
    const said = await startErrorWords(`could not sign in to globex as ${FAKE_AWS_KEY}: token: ${SECRET}`);
    expect(said).not.toContain(FAKE_AWS_KEY);
    expect(said).not.toContain(SECRET);
    expect(said).toBe("could not sign in to globex as [redacted: AWS access key …4567]");
  });
});

describe("a missed start in words (first-turn.ts)", () => {
  it("missedWords says the cut error, with its waiting line", async () => {
    const said = await missedWords({ why: ERROR, waiting: "waiting for a node in Acme's cell" });
    expect(said).not.toContain(SECRET);
    expect(said).toBe(`${CUT}, while waiting for a node in Acme's cell`);
  });

  it("failedStartWords says the cut error where the session's events hold no failure", async () => {
    const s = await aSession();
    const said = await failedStartWords(s.id, ERROR);
    expect(said).not.toContain(SECRET);
    expect(said).toBe(CUT);
  });

  it("missedStartWords says the cut error a session's error event carries", async () => {
    const s = await aSession();
    await appendSessionEvent(s.id, "error", { message: ERROR });
    const said = await missedStartWords(s.id);
    expect(said).not.toContain(SECRET);
    expect(said).toBe(CUT);
  });
});

describe("a filer the stale park was put to that never came up (park-sweep.ts)", () => {
  it("stores the cut error as why it didn't wake", async () => {
    const product = await createProduct(`Park ${Math.random()}`);
    const todo = await createTodo(product.id, "parked", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await markParkSurfaced(todo.id);
    await filerDidNotWake(todo.id, ERROR, "AFK-9");
    const why = (await getTodo(todo.id))!.startFailedWhy;
    expect(why).not.toContain(SECRET);
    expect(why).toBe(`AFK-9 didn't wake · ${CUT}`);
  });
});

describe("a running Verify whose session never came up (verify.ts)", () => {
  it("stores, tells its Do and logs the cut error, as the park sweep's verifyMissed hands it", async () => {
    const product = await createProduct(`Verify start error ${Math.random()}`);
    const todo = await createTodo(product.id, "parked on its Verify", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const v = await createVerification({
      productId: todo.productId,
      todoId: todo.id,
      doSessionId: "the-do",
      repoName: "app",
      branch: "b",
      headSha: "a".repeat(40),
      patchId: "p".repeat(40),
      messagesId: "m".repeat(64),
      round: 1,
      proof: "ran it",
      disputes: [],
      rulings: [],
    });
    const row = await createSession("product", product.id, "Verify", "verify");
    await startVerification(v.id, row.id);
    await appendSessionEvent(row.id, "status", { status: "starting" });
    await appendSessionEvent(row.id, "error", { message: ERROR });

    const lines: string[] = [];
    vi.spyOn(log, "error").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const running = (await getVerification(v.id))!;
    await requeueUnstartedVerify(running, (await missedStartWords(row.id))!);

    const stored = (await getVerification(v.id))!;
    expect(stored.startFailedWhy).not.toContain(SECRET);
    expect(stored.startFailedWhy).toBe(CUT);
    const told = JSON.stringify(await untoldDoMessagesFor(todo.id));
    expect(told).not.toContain(SECRET);
    expect(told).toContain(CUT);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).toContain(`${todo.ref}'s Verify, round 1, didn't start, so the sweep tries it again after its backoff: ${CUT}`);
  });
});
