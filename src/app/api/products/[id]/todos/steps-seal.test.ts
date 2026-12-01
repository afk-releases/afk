import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, listOpenTodosForProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { PERSON_HEADER } from "@/lib/sign-in";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";
import { replayCopyDigest, UNSEALED_TODO_CHARS } from "@/lib/gateway/environment-driver";
import { environmentKey, mintReplayCopySeal } from "@/lib/gateway/environment-token";
import { POST } from "./route";
import { PATCH } from "../../../todos/[id]/route";
import { POST as bulk } from "../../../todos/bulk/route";

/**
 * AFK-10787, the Security standard's *Staging, promotion and rollback*: a
 * Do holding a proof's steps lease on staging's fixture board can't put an
 * afk todo's text there except through `copy_for_replay`'s vetted copy. The
 * board files a todo of theirs past a proof's own size only under the hub's
 * seal over exactly its title and body, and no other route writes a todo's
 * text.
 */
const HOST = "stg.example.test";
const now = Date.now();
const steps = { [PERSON_HEADER]: `driver:steps:${HOST}` };
// An afk todo's body, as copy_for_replay would vet it: longer than a proof's own fixture todo.
const TITLE = "The fixture board takes a vetted copy";
const BODY = "What is open. ".repeat(60);

beforeEach(() => {
  vi.stubEnv("AFK_ENVIRONMENT_DRIVER_KEY", environmentKey());
  vi.stubEnv("AFK_ENVIRONMENT_HOST", HOST);
});
afterEach(() => vi.unstubAllEnvs());

async function file(productId: string, body: object, headers: Record<string, string>) {
  const res = await POST(new Request(`http://x/api/products/${productId}/todos`, { method: "POST", body: JSON.stringify(body), headers }), { params: Promise.resolve({ id: productId }) });
  return { status: res.status, data: await res.json() };
}

async function fixture() {
  return createProduct(`Fixture ${Math.random().toString(36).slice(2)}`);
}

const seal = (title = TITLE, body = BODY, host = HOST, at = now) => mintReplayCopySeal(host, "todo", replayCopyDigest(title, body), at);
/** The hub's seal of a todo's copy over its title, body and criteria (AFK-11905). */
const sealWith = (criteria: string, title = TITLE, body = BODY) => mintReplayCopySeal(HOST, "todo", replayCopyDigest(title, body, criteria), now);

describe("a proof's steps filing a todo on staging's board", () => {
  it("file a todo of a proof's own size with no seal", async () => {
    const p = await fixture();
    const short = { title: "A fixture todo", body: "x".repeat(UNSEALED_TODO_CHARS - "A fixture todo".length) };
    expect((await file(p.id, short, steps)).status).toBe(201);
  });

  it("are refused a longer todo with no seal, and nothing is filed", async () => {
    const p = await fixture();
    const { status, data } = await file(p.id, { title: TITLE, body: BODY }, steps);
    expect(status).toBe(403);
    expect(data.error).toMatch(/no seal/);
    const over = { title: "A fixture todo", body: "x".repeat(UNSEALED_TODO_CHARS - "A fixture todo".length + 1) };
    expect((await file(p.id, over, steps)).status).toBe(403);
    expect(await listOpenTodosForProduct(p.id)).toEqual([]);
  });

  it("file the vetted copy exactly as sealed", async () => {
    const p = await fixture();
    const { status, data } = await file(p.id, { title: TITLE, body: BODY, seal: seal() }, steps);
    expect(status).toBe(201);
    expect([data.todo.title, data.todo.body]).toEqual([TITLE, BODY]);
  });

  it("are refused the copy edited on the way, another todo's text under its seal, another board's seal, an expired one and a forged one", async () => {
    const p = await fixture();
    const iat = Math.floor(now / 1000);
    const forgedBody = `afkcopy1.${HOST}.${iat}.${iat + 3600}.todo.${replayCopyDigest(TITLE, BODY)}`;
    for (const [what, body, words] of [
      ["an edited body", { title: TITLE, body: `${BODY} And one more line.`, seal: seal() }, /other text than this/],
      ["an edited title", { title: `${TITLE}!`, body: BODY, seal: seal() }, /other text than this/],
      ["another board's seal", { title: TITLE, body: BODY, seal: seal(TITLE, BODY, "stg.elsewhere.test") }, /not this board/],
      ["an expired seal", { title: TITLE, body: BODY, seal: seal(TITLE, BODY, HOST, now - 3 * 3600_000) }, /expired/],
      ["a forged seal", { title: TITLE, body: BODY, seal: `${forgedBody}.${"ab".repeat(36)}` }, /not this board's hub's/],
      ["the standard's seal", { title: TITLE, body: BODY, seal: mintReplayCopySeal(HOST, "standard", replayCopyDigest(TITLE, BODY), now) }, /a seal over afk's Verification standard/],
      ["a driver token as a seal", { title: TITLE, body: BODY, seal: "afkenv1.stg.example.test.1.2.steps.ab" }, /no seal/],
    ] as const) {
      const { status, data } = await file(p.id, body, steps);
      expect([what, status]).toEqual([what, 403]);
      expect(data.error).toMatch(words);
    }
    expect(await listOpenTodosForProduct(p.id)).toEqual([]);
  });

  it("are refused a short todo whose seal doesn't hold, rather than the seal being ignored", async () => {
    const p = await fixture();
    expect((await file(p.id, { title: "Short", body: "", seal: seal() }, steps)).status).toBe(403);
  });

  it("are refused alike where they answer as Proof session", async () => {
    const p = await fixture();
    expect((await file(p.id, { title: TITLE, body: BODY }, { ...steps, [PRESSED_BY_HEADER]: "AFK-1" })).status).toBe(403);
  });

  it("leave a person, and the replay driver, filing as before", async () => {
    const p = await fixture();
    expect((await file(p.id, { title: TITLE, body: BODY }, { [PERSON_HEADER]: "loopback" })).status).toBe(201);
    expect((await file(p.id, { title: TITLE, body: BODY }, { [PERSON_HEADER]: `driver:${HOST}` })).status).toBe(201);
  });

  it("write no todo's title or body on PATCH or in a selection, so a filed todo can't be grown past its seal", async () => {
    const p = await fixture();
    const t = await createTodo(p.id, "Short", BY_HUMAN, "");
    const patched = await PATCH(new Request(`http://x/api/todos/${t.ref}`, { method: "PATCH", body: JSON.stringify({ title: TITLE, body: BODY }), headers: steps }), { params: Promise.resolve({ id: t.ref }) });
    expect(patched.status).toBe(200);
    await bulk(new Request("http://x/api/todos/bulk", { method: "POST", body: JSON.stringify({ ids: [t.ref], title: TITLE, body: BODY, iced: false }), headers: steps }));
    expect([(await getTodo(t.id))!.title, (await getTodo(t.id))!.body]).toEqual(["Short", ""]);
  });
});

/**
 * AFK-11905, on AFK-11910's amendment: a todo's criteria reach staging's
 * board from a proof's steps only under the hub's seal of a todo's copy over
 * the title, body and criteria together, and by this route alone.
 */
describe("a proof's steps filing a todo's criteria on staging's board", () => {
  const CRITERIA = "1. It works.\n2. A test shows it.";

  it("file the vetted copy with its criteria exactly as sealed, and the criteria are the todo's", async () => {
    const p = await fixture();
    const { status, data } = await file(p.id, { title: TITLE, body: BODY, acceptance: CRITERIA, seal: sealWith(CRITERIA) }, steps);
    expect(status).toBe(201);
    expect([data.todo.title, data.todo.body, data.todo.acceptance]).toEqual([TITLE, BODY, CRITERIA]);
    expect((await getTodo(data.todo.id))!.acceptance).toBe(CRITERIA);
  });

  it("are refused criteria posted altered, added or dropped under the seal, unsealed, or under the standard's seal, and nothing is filed", async () => {
    const p = await fixture();
    for (const [what, body, words] of [
      ["altered criteria", { title: TITLE, body: BODY, acceptance: `${CRITERIA}\n3. And more.`, seal: sealWith(CRITERIA) }, /other text than this/],
      ["criteria under a seal over none", { title: TITLE, body: BODY, acceptance: CRITERIA, seal: seal() }, /other text than this/],
      ["criteria dropped from a seal over them", { title: TITLE, body: BODY, seal: sealWith(CRITERIA) }, /other text than this/],
      ["criteria moved into the body", { title: TITLE, body: `${BODY}${CRITERIA}`, seal: sealWith(CRITERIA) }, /other text than this/],
      ["short criteria with no seal", { title: "A fixture todo", body: "", acceptance: "1. Short." }, /with criteria and no seal/],
      ["long criteria with no seal", { title: TITLE, body: BODY, acceptance: CRITERIA }, /no seal/],
      ["the standard's seal", { title: TITLE, body: BODY, acceptance: CRITERIA, seal: mintReplayCopySeal(HOST, "standard", replayCopyDigest(TITLE, BODY, CRITERIA), now) }, /a seal over afk's Verification standard/],
    ] as const) {
      const { status, data } = await file(p.id, body, steps);
      expect([what, status]).toEqual([what, 403]);
      expect(data.error).toMatch(words);
    }
    expect(await listOpenTodosForProduct(p.id)).toEqual([]);
  });

  it("count the criteria in a proof's own todo's size, so none rides in under the cap", async () => {
    const p = await fixture();
    const short = { title: "A fixture todo", body: "x".repeat(UNSEALED_TODO_CHARS - "A fixture todo".length) };
    expect((await file(p.id, { ...short, acceptance: "1." }, steps)).status).toBe(403);
  });

  it("are refused alike where they answer as Proof session", async () => {
    const p = await fixture();
    expect((await file(p.id, { title: "Short", body: "", acceptance: "1. Short." }, { ...steps, [PRESSED_BY_HEADER]: "AFK-1" })).status).toBe(403);
  });

  it("leave a person and the replay driver filing criteria nowhere through this route, sealed or not", async () => {
    const p = await fixture();
    for (const headers of [{ [PERSON_HEADER]: "loopback" }, { [PERSON_HEADER]: `driver:${HOST}` }]) {
      expect((await file(p.id, { title: TITLE, body: BODY, acceptance: CRITERIA, seal: sealWith(CRITERIA) }, headers)).status).toBe(403);
    }
    expect(await listOpenTodosForProduct(p.id)).toEqual([]);
  });

  it("write no todo's criteria on PATCH or in a selection, so a filed todo can't gain criteria past its seal", async () => {
    const p = await fixture();
    const t = await createTodo(p.id, "Short", BY_HUMAN, "");
    await PATCH(new Request(`http://x/api/todos/${t.ref}`, { method: "PATCH", body: JSON.stringify({ acceptance: CRITERIA }), headers: steps }), { params: Promise.resolve({ id: t.ref }) });
    await bulk(new Request("http://x/api/todos/bulk", { method: "POST", body: JSON.stringify({ ids: [t.ref], acceptance: CRITERIA, iced: false }), headers: steps }));
    expect((await getTodo(t.id))!.acceptance).toBeNull();
  });
});
